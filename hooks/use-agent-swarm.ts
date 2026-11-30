'use client';

import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  WAIT_DECISION,
  buildAgentPrompt,
  buildLocalFindings,
  parseAgentFinding,
  synthesizeDecision,
  type AgentFinding,
  type SwarmAction,
  type SwarmAgentId,
  type SwarmDecision,
  type SwarmSnapshot,
} from '@/lib/agent-swarm';

/** An actionable entry signal must agree for at least this long before execution. */
export const SIGNAL_STABLE_MS = 5_000;
/** Once confirmed, keep it locked long enough for the client to act and settle. */
export const SIGNAL_LOCK_MS = 8_000;
/** Background model refresh cadence while auto is running. */
export const MODEL_REFRESH_MS = 20_000;
/** Ignore model findings older than this (allows a slow sequential fan-out). */
export const MODEL_FRESH_MS = 45_000;
/** One volatility bucket is ~25% of the session baseline. A bucket change invalidates stale AI rate advice. */
const VOL_BUCKET_STEP = 0.25;

export interface SwarmAgentSpec {
  id: SwarmAgentId;
  title: string;
  task: string;
}
export interface SwarmModelSpec {
  provider: string;
  model: string;
  key: string;
}
export interface AgentCallInput {
  agentId: SwarmAgentId;
  task: string;
  context: string;
  json: boolean;
}
export interface AgentCallResult {
  text?: string;
  error?: string;
}

interface UseAgentSwarmParams {
  enabled: boolean;
  snapshot: SwarmSnapshot;
  agents: SwarmAgentSpec[];
  assignments: Record<string, string>;
  models: SwarmModelSpec[];
  callAgent: (input: AgentCallInput) => Promise<AgentCallResult>;
  onReport?: (agentId: SwarmAgentId, text: string) => void;
  onError?: (agentId: SwarmAgentId, error: string) => void;
  refreshMs?: number;
}

interface UseAgentSwarmReturn {
  /** Local + fresh model findings on the shared blackboard. */
  findings: AgentFinding[];
  /** Live, unconfirmed consensus recalculated on every tick. */
  candidate: SwarmDecision;
  /** Stable entry signal, or immediately released CLOSE signal. */
  decision: SwarmDecision;
  /** How long the current candidate action has agreed, capped at SIGNAL_STABLE_MS. */
  stableForMs: number;
  aiBusy: boolean;
  lastAiAt: number | null;
  /** Drop the confirmed signal after an order so a stale signal cannot repeat. */
  releaseDecision: () => void;
}

interface ActionSample {
  action: SwarmAction;
  at: number;
  decision: SwarmDecision;
}

const SUPPORTED_PROVIDERS = ['Groq', 'OpenRouter', 'Google Gemini'];

export function useAgentSwarm({
  enabled,
  snapshot,
  agents,
  assignments,
  models,
  callAgent,
  onReport,
  onError,
  refreshMs = MODEL_REFRESH_MS,
}: UseAgentSwarmParams): UseAgentSwarmReturn {
  const [now, setNow] = useState(() => Date.now());
  const [modelFindings, setModelFindings] = useState<Record<string, AgentFinding>>({});
  const [candidate, setCandidate] = useState<SwarmDecision>(WAIT_DECISION);
  const [decision, setDecision] = useState<SwarmDecision>(WAIT_DECISION);
  const [stableForMs, setStableForMs] = useState(0);
  const [aiBusy, setAiBusy] = useState(false);
  const [lastAiAt, setLastAiAt] = useState<number | null>(null);
  const [modelEpoch, setModelEpoch] = useState(0);

  /** Recent actions with timestamps. Entry signals must dominate this window. */
  const historyRef = useRef<ActionSample[]>([]);
  const confirmedRef = useRef<SwarmDecision>(WAIT_DECISION);
  const confirmedUntilRef = useRef(0);
  const busyRef = useRef(false);

  // Refs keep the orchestration loop stable while live tick data changes.
  const snapshotRef = useRef(snapshot);
  const agentsRef = useRef(agents);
  const assignmentsRef = useRef(assignments);
  const modelsRef = useRef(models);
  const callAgentRef = useRef(callAgent);
  const onReportRef = useRef(onReport);
  const onErrorRef = useRef(onError);
  const localFindingsRef = useRef<AgentFinding[]>([]);
  const peerFindingsRef = useRef<AgentFinding[]>([]);
  const modelFindingsRef = useRef(modelFindings);
  const volBucketRef = useRef('');
  snapshotRef.current = snapshot;
  agentsRef.current = agents;
  assignmentsRef.current = assignments;
  modelsRef.current = models;
  callAgentRef.current = callAgent;
  onReportRef.current = onReport;
  onErrorRef.current = onError;
  modelFindingsRef.current = modelFindings;

  // A volatility regime change makes prior rate advice stale. Drop it and
  // restart the model round immediately so the live volatility agent leads.
  useEffect(() => {
    const bucket = `${Math.round(snapshot.volatilityRatio / VOL_BUCKET_STEP)}:${snapshot.growthRateOptions.join(',')}`;
    if (bucket === volBucketRef.current) return;
    const hadBucket = Boolean(volBucketRef.current);
    volBucketRef.current = bucket;
    if (!hadBucket) return;
    modelFindingsRef.current = {};
    setModelFindings({});
    setModelEpoch(epoch => epoch + 1);
  }, [snapshot.volatilityRatio, snapshot.growthRateOptions]);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, []);

  const localFindings = useMemo(() => buildLocalFindings(snapshot), [snapshot]);
  localFindingsRef.current = localFindings;

  const findings = useMemo(() => {
    const freshModels = Object.values(modelFindings).filter(finding => now - finding.updatedAt < MODEL_FRESH_MS);
    return [...localFindings, ...freshModels];
  }, [localFindings, modelFindings, now]);
  peerFindingsRef.current = findings;

  const rawDecision = useMemo(() => synthesizeDecision(findings, snapshot), [findings, snapshot]);

  // Entry decisions need the anti-noise confirmation window. Exits do not:
  // waiting five seconds can give a fast accumulator spike time to reach its
  // barrier. A CLOSE produced by the shared consensus is therefore published
  // immediately while a position is open; the execution layer still waits for
  // Deriv's `is_valid_to_sell` flag before sending the broker sell request.
  useEffect(() => {
    if (!enabled) {
      historyRef.current = [];
      confirmedRef.current = WAIT_DECISION;
      confirmedUntilRef.current = 0;
      setCandidate(WAIT_DECISION);
      setDecision(WAIT_DECISION);
      setStableForMs(0);
      return;
    }

    setCandidate(rawDecision);
    if (snapshot.hasPosition && rawDecision.action === 'CLOSE') {
      historyRef.current = [];
      confirmedRef.current = rawDecision;
      confirmedUntilRef.current = now + SIGNAL_LOCK_MS;
      setDecision(rawDecision);
      setStableForMs(SIGNAL_STABLE_MS);
      return;
    }

    const history = historyRef.current;
    const last = history[history.length - 1];
    // Throttle samples so a burst of tick renders cannot skew the majority.
    if (!last || now - last.at >= 250) {
      history.push({ action: rawDecision.action, at: now, decision: rawDecision });
    }
    while (history.length && now - history[0].at > SIGNAL_STABLE_MS) history.shift();

    const tally = new Map<SwarmAction, number>();
    history.forEach(sample => tally.set(sample.action, (tally.get(sample.action) ?? 0) + 1));
    const [dominant, count] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['WAIT', 0];
    const share = history.length ? count / history.length : 0;
    const firstAt = history.find(sample => sample.action === dominant)?.at ?? now;
    const elapsed = Math.min(now - firstAt, SIGNAL_STABLE_MS);

    setStableForMs(elapsed);

    const stable = history.length >= 8 && share >= 0.75 && elapsed >= SIGNAL_STABLE_MS - 500 && rawDecision.action === dominant;
    if (stable && confirmedUntilRef.current <= now && confirmedRef.current.action !== dominant) {
      confirmedRef.current = rawDecision;
      confirmedUntilRef.current = now + SIGNAL_LOCK_MS;
      setDecision(rawDecision);
    }
  }, [enabled, rawDecision, now, snapshot.hasPosition]);

  const releaseDecision = useCallback(() => {
    confirmedRef.current = WAIT_DECISION;
    confirmedUntilRef.current = Date.now() + SIGNAL_LOCK_MS;
    historyRef.current = [];
    setDecision(WAIT_DECISION);
    setCandidate(WAIT_DECISION);
    setStableForMs(0);
  }, []);

  const resolveModel = useCallback((agentId: SwarmAgentId): SwarmModelSpec | null => {
    const key = assignmentsRef.current[agentId];
    if (!key) return null;
    return modelsRef.current.find(model =>
      `${model.provider} / ${model.model}` === key && SUPPORTED_PROVIDERS.includes(model.provider)
    ) ?? null;
  }, []);

  const askModel = useCallback(async (
    spec: SwarmAgentSpec,
    peers: AgentFinding[],
    focus: string
  ): Promise<AgentFinding | null> => {
    // Read the newest ticks at the moment this agent is called. A sequential
    // fan-out can take a minute; capturing one snapshot at the start left the
    // Master analysing prices that were already stale.
    const currentSnapshot = snapshotRef.current;
    const context = buildAgentPrompt({
      agent: { id: spec.id, title: spec.title, task: spec.task },
      snapshot: currentSnapshot,
      peers,
    });
    try {
      const result = await callAgentRef.current({ agentId: spec.id, task: focus, context, json: true });
      if (result.error) {
        onErrorRef.current?.(spec.id, result.error);
        return null;
      }
      if (!result.text) return null;
      onReportRef.current?.(spec.id, result.text);
      return parseAgentFinding(result.text, currentSnapshot.growthRateOptions, spec.id, Date.now());
    } catch (error) {
      onErrorRef.current?.(spec.id, error instanceof Error ? error.message : 'Model call failed.');
      return null;
    }
  }, []);

  const runModels = useCallback(async () => {
    if (busyRef.current) return;
    const masterSpec = agentsRef.current.find(agent => agent.id === 'master');
    const specialists = agentsRef.current.filter(agent => agent.id !== 'master' && resolveModel(agent.id));
    const hasMaster = Boolean(masterSpec && resolveModel('master'));
    if (!specialists.length && !hasMaster) return;

    busyRef.current = true;
    setAiBusy(true);
    const nextFindings: Record<string, AgentFinding> = { ...modelFindingsRef.current };

    try {
      // Sequential fan-out: every later agent sees earlier agents' reports on
      // the shared blackboard. The Master sees all of them before deciding.
      for (const spec of specialists) {
        const peers = [...localFindingsRef.current, ...Object.values(nextFindings)]
          .filter(finding => finding.agent !== spec.id);
        const parsed = await askModel(spec, peers, `Return the structured JSON decision requested in SHARED BLACKBOARD. Specialist focus: ${spec.task}`);
        if (parsed) {
          nextFindings[spec.id] = parsed;
          modelFindingsRef.current = nextFindings;
          setModelFindings({ ...nextFindings });
        }
      }

      if (masterSpec && hasMaster) {
        const peers = [...localFindingsRef.current, ...Object.values(nextFindings)];
        const parsed = await askModel(masterSpec, peers, `Synthesize the shared blackboard into one structured JSON decision. ${masterSpec.task}`);
        if (parsed) {
          nextFindings.master = parsed;
          modelFindingsRef.current = nextFindings;
          setModelFindings({ ...nextFindings });
        }
      }
      setLastAiAt(Date.now());
    } finally {
      busyRef.current = false;
      setAiBusy(false);
    }
  }, [askModel, resolveModel]);

  useEffect(() => {
    if (!enabled) return;
    void runModels();
    const timer = window.setInterval(() => { void runModels(); }, refreshMs);
    return () => window.clearInterval(timer);
  }, [enabled, runModels, refreshMs, modelEpoch]);

  return { findings, candidate, decision, stableForMs, aiBusy, lastAiAt, releaseDecision };
}
