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

/** Entry confirmation window; CLOSE signals bypass it to avoid delaying risk exits. */
export const SIGNAL_STABLE_MS = 1_500;
export const SIGNAL_LOCK_MS = 8_000;
export const MODEL_REFRESH_MS = 20_000;
export const MODEL_FRESH_MS = 45_000;
const VOL_BUCKET_STEP = 0.25;

export interface SwarmAgentSpec { id: SwarmAgentId; title: string; task: string }
export interface SwarmModelSpec { provider: string; model: string; key: string }
export interface AgentCallInput { agentId: SwarmAgentId; task: string; context: string; json: boolean }
export interface AgentCallResult { text?: string; error?: string }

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
  findings: AgentFinding[];
  candidate: SwarmDecision;
  decision: SwarmDecision;
  stableForMs: number;
  aiBusy: boolean;
  lastAiAt: number | null;
  releaseDecision: () => void;
}

interface ActionSample { action: SwarmAction; at: number; decision: SwarmDecision }
const SUPPORTED_PROVIDERS = ['Groq', 'OpenRouter', 'Google Gemini'];

export function useAgentSwarm({
  enabled, snapshot, agents, assignments, models, callAgent, onReport, onError,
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
  const historyRef = useRef<ActionSample[]>([]);
  const confirmedRef = useRef<SwarmDecision>(WAIT_DECISION);
  const confirmedUntilRef = useRef(0);
  const busyRef = useRef(false);
  const snapshotRef = useRef(snapshot);
  const agentsRef = useRef(agents);
  const assignmentsRef = useRef(assignments);
  const modelsRef = useRef(models);
  const callAgentRef = useRef(callAgent);
  const onReportRef = useRef(onReport);
  const onErrorRef = useRef(onError);
  const localFindingsRef = useRef<AgentFinding[]>([]);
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
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, []);

  const localFindings = useMemo(() => buildLocalFindings(snapshot), [snapshot]);
  localFindingsRef.current = localFindings;
  const findings = useMemo(() => {
    const freshModels = Object.values(modelFindings).filter(finding => now - finding.updatedAt < MODEL_FRESH_MS);
    return [...localFindings, ...freshModels];
  }, [localFindings, modelFindings, now]);
  const rawDecision = useMemo(() => synthesizeDecision(findings, snapshot), [findings, snapshot]);

  // Fast sampling helps the stability gate react promptly. Only entry signals
  // require stability; a confirmed CLOSE exits immediately while the contract
  // is sellable.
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
    if (!last || now - last.at >= 250) history.push({ action: rawDecision.action, at: now, decision: rawDecision });
    while (history.length && now - history[0].at > SIGNAL_STABLE_MS) history.shift();
    const tally = new Map<SwarmAction, number>();
    history.forEach(sample => tally.set(sample.action, (tally.get(sample.action) ?? 0) + 1));
    const [dominant, count] = [...tally.entries()].sort((a, b) => b[1] - a[1])[0] ?? ['WAIT', 0];
    const share = history.length ? count / history.length : 0;
    const firstAt = history.find(sample => sample.action === dominant)?.at ?? now;
    const elapsed = Math.min(now - firstAt, SIGNAL_STABLE_MS);
    setStableForMs(elapsed);
    const stable = history.length >= 4 && share >= 0.75 && elapsed >= SIGNAL_STABLE_MS - 250 && rawDecision.action === dominant;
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
    spec: SwarmAgentSpec, peers: AgentFinding[], focus: string
  ): Promise<AgentFinding | null> => {
    // Capture data at request time so each model sees fresh ticks. The master
    // receives all completed specialist reports after the parallel specialist round.
    const currentSnapshot = snapshotRef.current;
    const context = buildAgentPrompt({
      agent: { id: spec.id, title: spec.title, task: spec.task }, snapshot: currentSnapshot, peers,
    });
    try {
      const result = await callAgentRef.current({ agentId: spec.id, task: focus, context, json: true });
      if (result.error) { onErrorRef.current?.(spec.id, result.error); return null; }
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
    const currentAgents = agentsRef.current;
    const masterSpec = currentAgents.find(agent => agent.id === 'master');
    const specialists = currentAgents.filter(agent => agent.id !== 'master' && resolveModel(agent.id));
    const hasMaster = Boolean(masterSpec && resolveModel('master'));
    if (!specialists.length && !hasMaster) return;

    busyRef.current = true;
    setAiBusy(true);
    const nextFindings: Record<string, AgentFinding> = { ...modelFindingsRef.current };
    try {
      // Parallel specialist requests remove the previous multi-model serial
      // delay. All specialists see the same local/live snapshot and current
      // peer blackboard; the master then synthesizes their new reports.
      const basePeers = [...localFindingsRef.current, ...Object.values(nextFindings)];
      const results = await Promise.all(specialists.map(spec => askModel(
        spec,
        basePeers.filter(finding => finding.agent !== spec.id),
        `Return the structured JSON decision requested in SHARED BLACKBOARD. Specialist focus: ${spec.task}`
      )));
      results.forEach((finding, index) => {
        if (finding) nextFindings[specialists[index].id] = finding;
      });
      modelFindingsRef.current = nextFindings;
      setModelFindings({ ...nextFindings });

      if (masterSpec && hasMaster) {
        const peers = [...localFindingsRef.current, ...Object.values(nextFindings)];
        const masterFinding = await askModel(
          masterSpec,
          peers,
          `Synthesize all specialist reports on the shared blackboard into one structured decision. ${masterSpec.task}`
        );
        if (masterFinding) {
          nextFindings.master = masterFinding;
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
