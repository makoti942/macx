'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity, ArrowDownRight, ArrowUpRight, BarChart3, Bot, BrainCircuit,
  Check, ChevronDown, ChevronUp, CircleDot, Gauge, LockKeyhole, Play, Settings2,
  ShieldAlert, Signal, Sparkles, Square, Trophy, Waves, X,
} from 'lucide-react';
import { toast } from 'sonner';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import type { ActiveSymbol, DerivWS } from '@deriv/core';
import type { GrowthRate, OpenPosition } from '../lib/types';
import type { AccumulatorProposalInfo } from '../hooks/use-accumulator-proposal';
import { useAgentSwarm, SIGNAL_STABLE_MS } from '../hooks/use-agent-swarm';
import { useVolatilityScout } from '../hooks/use-volatility-scout';
import type { AgentCallInput, SwarmAgentSpec } from '../hooks/use-agent-swarm';
import type { SwarmAgentId, SwarmSnapshot } from '../lib/agent-swarm';
import { getSymbolDisplayName } from '../lib/active-symbols-display-names';

const providers = ['Groq', 'OpenRouter', 'Google Gemini'];
// Keys/settings live in localStorage so they survive tab and browser restarts.
// Older sessionStorage values are migrated on first load.
const MODELS_KEY = 'macx-agent-models-v1';
const ASSIGNMENTS_KEY = 'macx-agent-assignments-v1';
/** Verified current Groq chat model: ~1000 tok/s, JSON mode, low reasoning effort. */
const RECOMMENDED_MODEL = { provider: 'Groq', model: 'openai/gpt-oss-20b' };
const agentSpecs = [
  { id: 'volatility', title: 'Volatility & rate desk', short: 'VOLATILITY', role: 'Regime / rate selector', icon: BarChart3, task: 'Rank the live Deriv growth-rate options from realized volatility versus the session baseline, Bollinger width and spike ratio. Prefer a lower rate when the regime is turbulent; return HOLD/WAIT with one allowed rate.', color: 'text-teal-300' },
  { id: 'spike', title: 'Spike observer', short: 'SPIKE', role: 'Anomaly detection', icon: Activity, task: 'Compare the latest move with its recent mean. Return WAIT/CLOSE on a genuine outlier, HOLD otherwise, and never claim to predict a spike.', color: 'text-orange-300' },
  { id: 'indicators', title: 'Momentum & indicator desk', short: 'MOMENTUM', role: 'Trend / momentum stack', icon: Waves, task: 'Score MACD/signal, RSI(14), stochastic %K/%D, ROC(14), ATR proxy and Bollinger %B together. Return BUY only on strong confluence and note lagging-indicator limits.', color: 'text-violet-300' },
  { id: 'ticks', title: 'Tick statistician', short: 'TICKS', role: 'Tick distribution', icon: Signal, task: 'Summarize sample size and recent direction counts. Treat direction as weak evidence and return WAIT until the sample is large enough.', color: 'text-blue-300' },
  { id: 'barrier', title: 'Barrier monitor', short: 'BARRIER', role: 'Contract geometry', icon: Gauge, task: 'Track spot against quoted barriers. Barrier proximity or a cross is a risk veto: WAIT before entry, CLOSE for an existing contract.', color: 'text-amber-300' },
  { id: 'entry', title: 'Entry / exit reviewer', short: 'ENTRY', role: 'Checklist + risk gate', icon: ShieldAlert, task: 'Apply the shared checklist, respect peer risk flags, and choose one action. Avoid fresh entries when evidence is incomplete.', color: 'text-emerald-300' },
  { id: 'master', title: 'Master agent', short: 'MASTER', role: 'Synthesis · consensus', icon: BrainCircuit, task: 'Synthesize every specialist report on the shared blackboard into one action, confidence, and growth rate. Surface disagreement and uncertainty; do not invent certainty.', color: 'text-fuchsia-300' },
] as const;
const orbitPositions: Record<string, { left: number; top: number }> = {
  volatility: { left: 50, top: 8 },
  spike: { left: 85, top: 25 },
  indicators: { left: 88, top: 65 },
  ticks: { left: 65, top: 91 },
  barrier: { left: 35, top: 91 },
  entry: { left: 12, top: 65 },
};
const EMPTY_PRICES: number[] = [];
/** Hard risk exits for an open accumulator, independent of the swarm vote. */
const MAX_HOLD_MS = 60_000;
const PROFIT_TARGET_PCT = 60;
const STOP_LOSS_PCT = 50;
/** Broker messages that mean the contract already closed, not that we failed. */
const SETTLEMENT_ERROR = /not sellable|expired|already sold|sold|not found|no longer|lost|settled/i;

type SavedModel = { provider: string; model: string; key: string };
type AgentModelMap = Record<string, string>;
type CatalogModel = { id: string; name: string; free?: boolean; recommended?: boolean };
type TradeRecord = {
  id: number;
  contractId: number;
  symbol: string;
  stake: number;
  growthRate: number;
  openedAt: number;
  closedAt: number | null;
  profit: number;
  profitPct: number;
  status: 'OPEN' | 'WON' | 'LOST' | 'CLOSED';
  exit: string;
};

function ema(values: number[], period: number) {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}
function fmt(value: number | null, digits = 4) {
  return value === null || !Number.isFinite(value) ? '—' : value.toFixed(digits);
}
export function AgentWorkstation({
  chart, prices = EMPTY_PRICES, pipSize = 2, symbol, symbols, onSymbolChange, ws = null, connected, loading, error,
  stake, onStakeChange, growthRate, setGrowthRate, growthRateOptions, proposal, activePosition, onBuy, onClose,
  buying, closing, authenticated, buyError, sellError, clearTradingError,
}: {
  chart: ReactNode;
  prices?: number[];
  pipSize?: number;
  symbol?: ActiveSymbol | null;
  symbols: ActiveSymbol[];
  onSymbolChange: (symbol: string) => void;
  ws?: DerivWS | null;
  connected: boolean;
  loading: boolean;
  error?: string | null;
  stake: string;
  onStakeChange: (value: string) => void;
  growthRate: GrowthRate;
  setGrowthRate: (rate: GrowthRate) => void;
  growthRateOptions: { value: number }[];
  proposal: AccumulatorProposalInfo | null;
  activePosition: OpenPosition | null;
  onBuy: () => void;
  onClose: (contractId: number, bidPrice: string) => void;
  buying: boolean;
  closing: boolean;
  authenticated: boolean;
  buyError?: string | null;
  sellError?: string | null;
  clearTradingError?: () => void;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [provider, setProvider] = useState(providers[0]);
  const [apiKey, setApiKey] = useState('');
  const [catalog, setCatalog] = useState<CatalogModel[]>([]);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const [catalogError, setCatalogError] = useState('');
  const [selectedCatalogId, setSelectedCatalogId] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [models, setModels] = useState<SavedModel[]>([]);
  const [assignments, setAssignments] = useState<AgentModelMap>({});
  const [events, setEvents] = useState<{ id: number; agent: string; message: string; time: string }[]>([]);
  const [analysisResults, setAnalysisResults] = useState<Record<string, string>>({});
  const [analysisBusy, setAnalysisBusy] = useState<Record<string, boolean>>({});
  const [analysisErrors, setAnalysisErrors] = useState<Record<string, string>>({});
  const [transferPackets, setTransferPackets] = useState<{ id: number; from: string }[]>([]);
  const [dataBus, setDataBus] = useState<{ id: number; agent: string; status: string; message: string }[]>([]);
  const [aiCooldown, setAiCooldown] = useState(false);
  const [selectedAgentId, setSelectedAgentId] = useState('master');
  const [resultsOpen, setResultsOpen] = useState(false);

  // ── Agent-controlled auto mode ─────────────────────────────────────────────
  // RUN starts the swarm. The swarm waits for a stable, shared decision, then
  // the client state machine buys, waits for a CLOSE decision, and sells.
  const [autoRunning, setAutoRunning] = useState(false);
  // Layout is user-controlled: pressing RUN never hides or resizes panels.
  const [panelsOpen, setPanelsOpen] = useState(false);
  const [autoStake, setAutoStake] = useState(() => parseFloat(stake) || 1);
  const [autoMaxTrades, setAutoMaxTrades] = useState(10);
  const [autoTrades, setAutoTrades] = useState(0);
  const [autoStopReason, setAutoStopReason] = useState('');
  const [autoLog, setAutoLog] = useState<string[]>([]);
  const [autoPhase, setAutoPhase] = useState<'IDLE' | 'WAITING_FOR_ENTRY' | 'IN_POSITION' | 'WAITING_FOR_EXIT'>('IDLE');
  // Every contract bought by RUN, with its outcome — the results window.
  const [tradeRecords, setTradeRecords] = useState<TradeRecord[]>([]);
  // Last successful structured model verdict per agent, for the health badge.
  const [modelHealth, setModelHealth] = useState<Record<string, { at: number; action: string; latencyMs: number }>>({});
  const lastRateChangeRef = useRef(0);
  const pendingRef = useRef(false);
  const pendingSinceRef = useRef(0);
  const failureRef = useRef(0);
  const retryAtRef = useRef(0);
  const volHistoryRef = useRef<number[]>([]);
  const activeSymbolRef = useRef(symbol);
  activeSymbolRef.current = symbol;
  // Last-seen snapshot of the running contract, so the results window still
  // knows the final P/L after the broker removes it from the open list.
  const lastOpenRef = useRef<OpenPosition | null>(null);

  // ── Results window: record every contract RUN buys ─────────────────────────
  useEffect(() => {
    if (activePosition) {
      lastOpenRef.current = activePosition;
      const contractId = activePosition.contract_id;
      const profit = Number(activePosition.profit);
      const profitPct = Number(activePosition.profit_percentage);
      setTradeRecords(prev => {
        const existing = prev.find(record => record.contractId === contractId);
        if (!existing) {
          return [{
            id: contractId, contractId,
            symbol: activePosition.underlying_symbol || symbol?.underlying_symbol || '—',
            stake: Number(activePosition.buy_price) || autoStake,
            growthRate,
            openedAt: activePosition.date_start ? activePosition.date_start * 1000 : Date.now(),
            closedAt: null,
            profit: Number.isFinite(profit) ? profit : 0,
            profitPct: Number.isFinite(profitPct) ? profitPct : 0,
            status: 'OPEN' as const, exit: 'RUNNING',
          }, ...prev].slice(0, 40);
        }
        return prev.map(record => record.contractId === contractId && record.status === 'OPEN'
          ? { ...record, profit: Number.isFinite(profit) ? profit : record.profit, profitPct: Number.isFinite(profitPct) ? profitPct : record.profitPct }
          : record);
      });
      return;
    }

    const last = lastOpenRef.current;
    if (!last) return;
    lastOpenRef.current = null;
    const contractId = last.contract_id;
    const profit = Number(last.profit);
    const profitPct = Number(last.profit_percentage);
    setTradeRecords(prev => prev.map(record => record.contractId === contractId && record.status === 'OPEN'
      ? {
        ...record,
        closedAt: Date.now(),
        profit: Number.isFinite(profit) ? profit : record.profit,
        profitPct: Number.isFinite(profitPct) ? profitPct : record.profitPct,
        status: profit > 0 ? 'WON' : profit < 0 ? 'LOST' : 'CLOSED',
        exit: profit > 0 ? `WON +${profit.toFixed(2)}` : profit < 0 ? `LOST ${profit.toFixed(2)}` : 'CLOSED',
      }
      : record));
  }, [activePosition, symbol?.underlying_symbol, autoStake, growthRate]);

  useEffect(() => {
    try {
      // Migrate the previous tab-only storage into persistent browser storage.
      const readStored = (key: string) => localStorage.getItem(key) ?? sessionStorage.getItem(key);
      const saved = readStored(MODELS_KEY);
      const assigned = readStored(ASSIGNMENTS_KEY);
      const loadedModels: SavedModel[] = saved ? JSON.parse(saved) : [];
      if (loadedModels.length) {
        setModels(loadedModels);
        localStorage.setItem(MODELS_KEY, JSON.stringify(loadedModels));
        // Prefill the key field so the model is ready after reopening the app.
        const firstSupported = loadedModels.find(model => providers.includes(model.provider));
        if (firstSupported) {
          setProvider(firstSupported.provider);
          setApiKey(firstSupported.key);
        }
      }
      if (assigned) {
        setAssignments(JSON.parse(assigned));
        localStorage.setItem(ASSIGNMENTS_KEY, assigned);
      }
    } catch { /* Private browsing or storage restrictions: keep settings in memory. */ }
  }, []);

  const analytics = useMemo(() => {
    const data = prices.filter(Number.isFinite).slice(-240);
    const fast = ema(data, 12), slow = ema(data, 26);
    const macd = data.length >= 26 ? fast[fast.length - 1] - slow[slow.length - 1] : null;
    const macdLine = data.length >= 35 ? fast.map((v, i) => v - slow[i]) : [];
    const signalLine = ema(macdLine, 9);
    const macdSignal = signalLine.length ? signalLine[signalLine.length - 1] : null;
    const deltas = data.slice(1).map((price, i) => price - data[i]);
    const rsiMoves = deltas.slice(-14);
    const gains = rsiMoves.filter(move => move > 0).reduce((sum, move) => sum + move, 0) / Math.max(rsiMoves.length, 1);
    const losses = rsiMoves.filter(move => move < 0).reduce((sum, move) => sum - move, 0) / Math.max(rsiMoves.length, 1);
    const rsi14 = rsiMoves.length < 14 ? null : losses === 0 ? (gains === 0 ? 50 : 100) : 100 - 100 / (1 + gains / losses);
    const stochasticHistory: number[] = [];
    for (let i = 13; i < data.length; i++) {
      const window = data.slice(i - 13, i + 1);
      const rangeHigh = Math.max(...window), rangeLow = Math.min(...window);
      stochasticHistory.push(rangeHigh === rangeLow ? 50 : ((data[i] - rangeLow) / (rangeHigh - rangeLow)) * 100);
    }
    const stochasticK = stochasticHistory.at(-1) ?? null;
    const recentStoch = stochasticHistory.slice(-3);
    const stochasticD = recentStoch.length === 3 ? recentStoch.reduce((sum, value) => sum + value, 0) / 3 : null;
    const roc14 = data.length >= 15 ? ((data.at(-1)! / Math.max(Math.abs(data.at(-15)!), 1e-12)) - 1) * 100 : null;
    const atrProxy14 = deltas.length >= 14 ? deltas.slice(-14).reduce((sum, move) => sum + Math.abs(move), 0) / 14 : null;
    const bollingerWindow = data.slice(-20);
    const bollingerMean = bollingerWindow.length === 20 ? bollingerWindow.reduce((sum, value) => sum + value, 0) / 20 : null;
    const bollingerDeviation = bollingerMean === null ? null : Math.sqrt(bollingerWindow.reduce((sum, value) => sum + (value - bollingerMean) ** 2, 0) / 20);
    const bollingerPctB = bollingerMean === null || bollingerDeviation === null ? null : bollingerDeviation === 0 ? 0.5 : (data.at(-1)! - (bollingerMean - 2 * bollingerDeviation)) / (4 * bollingerDeviation);
    const bollingerWidth = bollingerMean === null || bollingerDeviation === null ? null : (4 * bollingerDeviation / Math.max(Math.abs(bollingerMean), 1e-12)) * 100;
    const returns = data.slice(1).map((p, i) => (p - data[i]) / Math.max(Math.abs(data[i]), 1e-12));
    const priorMoves = returns.slice(-21, -1).map(Math.abs);
    const avgAbs = priorMoves.length ? priorMoves.reduce((a, b) => a + b, 0) / priorMoves.length : 0;
    const lastReturn = returns.at(-1) ?? null;
    const spikeRatio = lastReturn !== null && avgAbs > 0 ? Math.abs(lastReturn) / avgAbs : null;
    const digits = data.slice(-100).map(p => Math.abs(Math.round(p * 10 ** pipSize)) % 10);
    const freq = Array.from({ length: 10 }, (_, d) => digits.filter(x => x === d).length);
    const ups = returns.slice(-50).filter(x => x > 0).length;
    const downs = returns.slice(-50).filter(x => x < 0).length;
    const mean = returns.length ? returns.slice(-50).reduce((a, b) => a + b, 0) / Math.min(50, returns.length) : 0;
    const vol = returns.length > 1 ? Math.sqrt(returns.slice(-50).reduce((a, b) => a + (b - mean) ** 2, 0) / Math.min(50, returns.length - 1)) * 100 : null;
    return { data, macd, macdSignal, rsi14, stochasticK, stochasticD, roc14, atrProxy14, bollingerPctB, bollingerWidth, spikeRatio, digits: digits.length, freq, ups, downs, vol };
  }, [prices, pipSize]);

  const spot = analytics.data.at(-1) ?? null;
  const high = Number(proposal?.highBarrier), low = Number(proposal?.lowBarrier);
  const highGap = spot !== null && Number.isFinite(high) ? high - spot : null;
  const lowGap = spot !== null && Number.isFinite(low) ? spot - low : null;
  const minGap = highGap !== null && lowGap !== null ? Math.min(highGap, lowGap) : null;
  const quotedBarrierDistance = Number(proposal?.barrierSpotDistance);
  // "Near" must be relative to the quoted barrier width. A fixed pip count
  // marked every contract as near-barrier on low-priced accumulator markets.
  const barrierNear = minGap !== null && Number.isFinite(quotedBarrierDistance) && quotedBarrierDistance > 0
    ? minGap <= quotedBarrierDistance * 0.25
    : minGap !== null && minGap <= 10 * 10 ** (-pipSize);
  const spikeFlag = analytics.spikeRatio !== null && analytics.spikeRatio >= 3;
  const trend = analytics.macd === null || analytics.macdSignal === null ? 'Warming up' : analytics.macd > analytics.macdSignal ? 'MACD above signal' : 'MACD below signal';
  const indicatorReady = analytics.macd !== null && analytics.macdSignal !== null && analytics.rsi14 !== null && analytics.stochasticK !== null && analytics.stochasticD !== null && analytics.roc14 !== null && analytics.atrProxy14 !== null && analytics.bollingerPctB !== null;
  const momentumAligned = indicatorReady && analytics.macd! > analytics.macdSignal! && analytics.rsi14! >= 50 && analytics.rsi14! < 75 && analytics.stochasticK! > analytics.stochasticD! && analytics.roc14! > 0;
  const marketName = symbol?.underlying_symbol ? getSymbolDisplayName(symbol.underlying_symbol) : 'Market';
  const anyAnalysisBusy = Object.values(analysisBusy).some(Boolean);
  const selectedAgent = agentSpecs.find(a => a.id === selectedAgentId) || agentSpecs[agentSpecs.length - 1];
  const selectedModel = models.find(m => `${m.provider} / ${m.model}` === assignments[selectedAgent.id]);
  const selectedModelSupported = Boolean(selectedModel && providers.includes(selectedModel.provider));

  const pushEvent = (agent: string, message: string) => {
    setEvents(prev => [{ id: Date.now(), agent, message, time: new Date().toLocaleTimeString() }, ...prev].slice(0, 6));
  };
  useEffect(() => {
    if (!connected) return;
    pushEvent('Market', `${marketName} · ${analytics.data.length} observed ticks · ${fmt(analytics.vol, 4)}% realized variability.`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, symbol?.underlying_symbol, analytics.data.length]);

  // ── Shared swarm snapshot ──────────────────────────────────────────────────
  const growthRateOptionsNum = useMemo(
    () => growthRateOptions.map(option => option.value).filter(Number.isFinite).sort((a, b) => a - b),
    [growthRateOptions]
  );
  const volBaseline = useMemo(() => {
    const sorted = [...volHistoryRef.current].filter(Number.isFinite).sort((a, b) => a - b);
    return sorted.length >= 8 ? sorted[Math.floor(sorted.length / 2)] : analytics.vol ?? 0;
    // volHistoryRef is appended as new volatility samples arrive with analytics.vol.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [analytics.vol]);
  const volatilityRatio = analytics.vol !== null && volBaseline > 0 ? analytics.vol / volBaseline : 1;
  const swarmSnapshot: SwarmSnapshot = useMemo(() => ({
    symbol: symbol?.underlying_symbol ?? '',
    market: marketName,
    pipSize,
    sampleTicks: analytics.data.length,
    latestPrices: analytics.data.slice(-50),
    spot,
    highBarrier: Number.isFinite(high) ? high : null,
    lowBarrier: Number.isFinite(low) ? low : null,
    minGap,
    barrierNear,
    barrierCrossed: Boolean(proposal?.hasCrossedBarrier),
    realizedVolatilityPercent: analytics.vol,
    volatilityRatio,
    spikeRatio: analytics.spikeRatio,
    macd: analytics.macd,
    macdSignal: analytics.macdSignal,
    rsi14: analytics.rsi14,
    stochasticK: analytics.stochasticK,
    stochasticD: analytics.stochasticD,
    roc14: analytics.roc14,
    atrProxy14: analytics.atrProxy14,
    bollingerPctB: analytics.bollingerPctB,
    bollingerWidth: analytics.bollingerWidth,
    ups: analytics.ups,
    downs: analytics.downs,
    hasPosition: Boolean(activePosition),
    growthRateOptions: growthRateOptionsNum,
    currentGrowthRate: growthRate,
    stake: parseFloat(stake) || 0,
  }), [symbol, marketName, pipSize, analytics, spot, high, low, minGap, barrierNear, proposal, volatilityRatio, activePosition, growthRateOptionsNum, growthRate, stake]);

  // One proxy call for any agent. Structured JSON is validated by useAgentSwarm.
  const callAgent = useCallback(async ({ agentId, task, context, json }: AgentCallInput) => {
    const model = models.find(item => `${item.provider} / ${item.model}` === assignments[agentId]);
    if (!model || !providers.includes(model.provider)) {
      return { error: `No supported model is assigned to ${agentId}. Assign one in Models, or rely on local agents.` };
    }
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 12_000);
    try {
      const response = await fetch('/api/agent-analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
        body: JSON.stringify({
          provider: model.provider,
          model: model.model,
          apiKey: model.key,
          task,
          context,
          json,
        }),
      });
      const payload = await response.json().catch(() => ({})) as { text?: string; error?: string };
      if (!response.ok || !payload.text) return { error: payload.error || `Analysis failed (${response.status}).` };
      return { text: payload.text };
    } catch (error) {
      return { error: error instanceof Error && error.name === 'AbortError' ? 'Model request timed out.' : error instanceof Error ? error.message : 'Model request failed.' };
    } finally {
      window.clearTimeout(timeout);
    }
  }, [assignments, models]);

  const handleSwarmReport = useCallback((agentId: SwarmAgentId, text: string) => {
    setAnalysisResults(prev => ({ ...prev, [agentId]: text }));
    // Health badge: this agent's model returned a valid structured verdict.
    // Reports are JSON like {"action":"BUY",...}; fall back to a leading word.
    const jsonAction = /"action"\s*:\s*"(BUY|CLOSE|HOLD|WAIT)"/i.exec(text)?.[1]
      ?? /^\s*(BUY|CLOSE|HOLD|WAIT)\b/i.exec(text)?.[1];
    const action = jsonAction?.toUpperCase();
    if (action) {
      setModelHealth(prev => ({ ...prev, [agentId]: { at: Date.now(), action, latencyMs: 0 } }));
    }
    setAnalysisErrors(prev => {
      const next = { ...prev };
      delete next[agentId];
      return next;
    });
    if (agentId !== 'master') {
      const id = Date.now();
      setTransferPackets([{ id, from: agentId }]);
      setDataBus(prev => [{ id, agent: agentId.toUpperCase(), status: 'AI DECISION', message: text.slice(0, 120) }, ...prev].slice(0, 5));
    }
    setEvents(prev => [{ id: Date.now(), agent: 'Swarm', message: `${agentId} shared a structured decision.`, time: new Date().toLocaleTimeString() }, ...prev].slice(0, 6));
  }, []);

  const handleSwarmError = useCallback((agentId: SwarmAgentId, message: string) => {
    setAnalysisErrors(prev => ({ ...prev, [agentId]: message }));
    setEvents(prev => [{ id: Date.now(), agent: 'Swarm', message: `${agentId} model unavailable: ${message.slice(0, 90)}`, time: new Date().toLocaleTimeString() }, ...prev].slice(0, 6));
  }, []);

  const swarmAgents: SwarmAgentSpec[] = agentSpecs.map(agent => ({ id: agent.id, title: agent.title, task: agent.task }));
  const swarm = useAgentSwarm({
    enabled: autoRunning,
    snapshot: swarmSnapshot,
    agents: swarmAgents,
    assignments,
    models,
    callAgent,
    onReport: handleSwarmReport,
    onError: handleSwarmError,
  });

  // The local checklist is shown for transparency, but execution follows the
  // confirmed shared-agent decision, not this single-source heuristic.
  const localSignal = activePosition
    ? (proposal?.hasCrossedBarrier || barrierNear || spikeFlag ? 'CLOSE REVIEW' : 'HOLD / MONITOR')
    : !connected || !proposal || analytics.data.length < 30 || !indicatorReady || spikeFlag || barrierNear || proposal?.hasCrossedBarrier || !momentumAligned
      ? 'WAIT'
      : 'BUY CANDIDATE';
  const localReason = !connected || !proposal ? 'Waiting for a live connection and valid quote.'
    : analytics.data.length < 30 || !indicatorReady ? 'Collecting enough tick history to warm up the indicator stack.'
      : 'Single-source checklist only — the swarm uses shared peer evidence.';
  const tradeSignal = swarm.decision.action;
  const displayedSignal = swarm.stableForMs >= SIGNAL_STABLE_MS ? swarm.decision.action : swarm.candidate.action;
  const signalReason = swarm.candidate.reason;
  const signalTone = displayedSignal === 'BUY' ? 'text-emerald-300' : displayedSignal === 'CLOSE' ? 'text-rose-300' : displayedSignal === 'HOLD' ? 'text-cyan-200' : 'text-amber-200';
  const stabilityPct = Math.round((swarm.stableForMs / SIGNAL_STABLE_MS) * 100);
  const modelFindingCount = swarm.findings.filter(finding => finding.source === 'model').length;
  const assignedModelCount = agentSpecs.filter(agent => Boolean(assignments[agent.id])).length;
  // Models that returned a valid verdict within the last minute — the AI badge.
  const modelLiveCount = Object.values(modelHealth).filter(entry => Date.now() - entry.at < 60_000).length;
  const swarmStatus = swarm.aiBusy
    ? `AI CALLING ${assignedModelCount}`
    : modelFindingCount
      ? `AI ${modelFindingCount}/${assignedModelCount} VOTING`
      : swarm.lastAiAt
        ? 'AI STALE'
        : 'LOCAL AGENTS';
  const voteSummary = Object.entries(swarm.candidate.votes).map(([agent, vote]) => `${agent}:${vote}`).join(' · ');

  const readings = {
    volatility: { status: growthRateOptionsNum.length ? `${((swarm.candidate.growthRate ?? growthRate) * 100).toFixed(0)}% RATE` : 'NO QUOTE', finding: swarm.candidate.rateReason || `Realized volatility ${fmt(analytics.vol, 4)}% · ${volatilityRatio.toFixed(2)}× session baseline.` },
    spike: { status: spikeFlag ? 'OUTLIER' : analytics.data.length >= 30 ? 'CLEAR' : 'WARM-UP', finding: analytics.spikeRatio === null ? 'Collecting prior moves.' : `${fmt(analytics.spikeRatio, 1)}× the recent mean move; retrospective, not a forecast.` },
    indicators: { status: !indicatorReady ? 'WARM-UP' : momentumAligned ? 'STACK ALIGNED' : 'MIXED', finding: `${trend} · RSI14 ${fmt(analytics.rsi14, 1)} · Stoch ${fmt(analytics.stochasticK, 1)}/${fmt(analytics.stochasticD, 1)} · ROC14 ${fmt(analytics.roc14, 3)}% · ATR proxy ${fmt(analytics.atrProxy14, 5)} · BB %B ${fmt(analytics.bollingerPctB, 2)} / width ${fmt(analytics.bollingerWidth, 2)}%.` },
    ticks: { status: analytics.digits >= 30 ? 'READY' : 'WARM-UP', finding: `${analytics.data.length} prices · ${analytics.ups} up / ${analytics.downs} down · ${analytics.digits} digit samples.` },
    barrier: { status: !proposal ? 'NO QUOTE' : proposal.hasCrossedBarrier ? 'CROSSED' : barrierNear ? 'NEAR' : 'IN RANGE', finding: proposal ? `High gap ${fmt(highGap, 5)} · low gap ${fmt(lowGap, 5)}. Barrier touch/cross can end the contract.` : 'Waiting for quote/barriers.' },
    entry: { status: spikeFlag || barrierNear || proposal?.hasCrossedBarrier ? 'REVIEW' : 'HUMAN', finding: spikeFlag ? 'Recent outlier: pause for human review.' : proposal?.hasCrossedBarrier ? 'Barrier crossed: inspect position manually.' : barrierNear ? 'Spot within 10 pip increments of a barrier.' : 'Checklist only; human decision required.' },
    master: { status: autoRunning ? `${swarm.decision.action} · ${swarm.decision.confidence}%` : activePosition ? 'POSITION OPEN' : proposal ? 'REVIEW' : 'WAITING', finding: autoRunning ? `Shared decision from ${swarm.candidate.agentCount} agents · ${swarmStatus} · ${voteSummary || 'no votes yet'}.` : activePosition ? `Contract #${activePosition.contract_id} · manual exit available.` : proposal ? `Quoted max payout ${fmt(proposal.maxPayout, 2)} USD.` : 'Waiting for a valid quote.' },
  } as const;

  useEffect(() => {
    if (!connected || spot === null) return;
    const specialists = agentSpecs.filter(agent => agent.id !== 'master');
    const snapshots = specialists.map((agent, index) => {
      const reading = readings[agent.id as keyof typeof readings];
      const id = Date.now() + index;
      return { id, agent: agent.short, status: reading.status, message: reading.finding, packet: { id, from: agent.id } };
    });
    setDataBus(snapshots.map(({ id, agent, status, message }) => ({ id, agent, status, message })));
    setTransferPackets(snapshots.map(snapshot => snapshot.packet));
  // analytics.data is a bounded market-tick snapshot and refreshes with live Deriv updates.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, analytics.data, spot, symbol?.underlying_symbol]);

  // ── Swarm-driven execution ─────────────────────────────────────────────────
  const pushAutoLog = (message: string) => {
    setAutoLog(prev => [`${new Date().toLocaleTimeString()} · ${message}`, ...prev].slice(0, 8));
    pushEvent('Auto', message);
  };

  // ── Volatility auto-switch ────────────────────────────────────────────────
  // The scout samples other accumulator markets and reports the strongest one.
  // Switching is allowed only between trades, never while a contract is open.
  const scout = useVolatilityScout({
    ws,
    isConnected: connected,
    enabled: autoRunning,
    activeSymbol: symbol ?? null,
    symbols,
    canSwitch: () => autoRunning && !activePosition && !pendingRef.current,
    onSwitch: nextSymbol => {
      if (!autoRunning || activeSymbolRef.current?.underlying_symbol === nextSymbol) return;
      pushAutoLog(`Volatility scout switched market to ${nextSymbol} — stronger live movement than ${activeSymbolRef.current?.underlying_symbol ?? 'current'}.`);
      onSymbolChange(nextSymbol);
    },
  });

  // Rolling volatility baseline feeds the shared growth-rate decision.
  useEffect(() => {
    if (!autoRunning || analytics.vol === null || !Number.isFinite(analytics.vol)) return;
    const history = volHistoryRef.current;
    if (history[history.length - 1] === analytics.vol) return;
    history.push(analytics.vol);
    if (history.length > 120) history.shift();
  }, [autoRunning, analytics.vol]);

  // Apply the configured auto stake without requiring a manual field edit.
  useEffect(() => {
    if (!autoRunning) return;
    const current = parseFloat(stake);
    if (!Number.isFinite(current) || Math.abs(current - autoStake) > 0.001) onStakeChange(String(autoStake));
  }, [autoRunning, autoStake, stake, onStakeChange]);

  // Growth rate follows the stable swarm choice. It can update during a run,
  // including while a contract is open (the new rate applies to the next quote).
  useEffect(() => {
    if (!autoRunning) return;
    // Candidate analysis keeps updating even while an order is pending or the
    // confirmed action is locked, so a better volatility choice applies at once.
    const rate = swarm.candidate.growthRate;
    if (rate === null || !growthRateOptionsNum.includes(rate) || rate === growthRate) return;
    const now = Date.now();
    if (now - lastRateChangeRef.current < 5_000) return;
    lastRateChangeRef.current = now;
    setGrowthRate(rate as GrowthRate);
    pushAutoLog(`Swarm changed growth rate to ${(rate * 100).toFixed(0)}% · ${swarm.candidate.rateReason || 'live volatility decision'}.`);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunning, swarm.candidate.growthRate, swarm.candidate.rateReason, growthRate, growthRateOptionsNum, setGrowthRate]);

  // Trade errors are visible, but a single broker rejection does not end the run.
  useEffect(() => {
    const message = buyError || sellError;
    if (!message) return;
    if (sellError && SETTLEMENT_ERROR.test(sellError)) {
      toast.info('Contract settled by broker', { description: message });
    } else {
      toast.error('Trade failed', { description: message });
    }
  }, [buyError, sellError]);

  useEffect(() => {
    if (!autoRunning) return;
    const message = buyError || sellError;
    if (!message) return;
    // A sell rejected because the contract already expired/lost/settled is a
    // normal broker outcome, not a failed order — do not count it as a failure.
    if (sellError && SETTLEMENT_ERROR.test(sellError)) {
      pendingRef.current = false;
      swarm.releaseDecision();
      pushAutoLog(`Contract settled at the broker (${message}). Watching for the next signal.`);
      clearTradingError?.();
      return;
    }
    pendingRef.current = false;
    swarm.releaseDecision();
    failureRef.current += 1;
    const delay = Math.min(5_000 * failureRef.current, 20_000);
    retryAtRef.current = Date.now() + delay;
    pushAutoLog(`Broker rejected the order (${message}). Retry ${failureRef.current}/5 in ${delay / 1000}s.`);
    if (failureRef.current >= 5) {
      setAutoRunning(false);
      setAutoStopReason(`Stopped after 5 rejected orders: ${message}`);
    }
    clearTradingError?.();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunning, buyError, sellError, clearTradingError, swarm.releaseDecision]);

  // Never keep trading after the socket or Deriv session disappears.
  useEffect(() => {
    if (!autoRunning || (connected && authenticated)) return;
    setAutoRunning(false);
    setAutoStopReason(!authenticated ? 'Deriv session ended — log in again to run auto.' : 'Deriv connection lost — auto stopped.');
  }, [autoRunning, connected, authenticated]);

  // Explicit buy → wait → sell → wait state machine driven only by confirmed decisions.
  useEffect(() => {
    if (!autoRunning) return;
    const step = () => {
      const now = Date.now();
      if (!connected || !authenticated || buying || closing || now < retryAtRef.current) return;

      if (pendingRef.current) {
        if (now - pendingSinceRef.current < 8_000) return;
        pendingRef.current = false;
        pushAutoLog('Order echo timed out — resuming shared-agent monitoring.');
      }

      if (autoTrades >= autoMaxTrades) {
        setAutoRunning(false);
        setAutoStopReason(`Session limit reached (${autoMaxTrades} trades).`);
        pushAutoLog('Session trade limit reached — auto stopped.');
        return;
      }

      const action = swarm.decision.action;
      const confidence = swarm.decision.confidence;

      if (activePosition) {
        // An exit was requested. If Deriv rejected it or the echo timed out,
        // go back to watching for a fresh CLOSE decision instead of stalling.
        if (autoPhase === 'WAITING_FOR_EXIT') {
          if (pendingRef.current) return;
          setAutoPhase('IN_POSITION');
          pushAutoLog('Exit not confirmed — watching for another CLOSE decision.');
          swarm.releaseDecision();
          return;
        }
        if (autoPhase !== 'IN_POSITION') {
          setAutoPhase('IN_POSITION');
          pushAutoLog(autoPhase === 'WAITING_FOR_ENTRY'
            ? `Entry confirmed · contract #${activePosition.contract_id}. Waiting for a CLOSE decision.`
            : `Detected open contract #${activePosition.contract_id}. Waiting for a CLOSE decision.`);
          return;
        }
        // Hard risk exits fire regardless of the swarm vote: cap how long a
        // contract can run, bank a strong gain, and cut a deep loss before the
        // barrier takes the whole stake.
        const heldMs = Math.max(0, (Date.now() / 1000 - activePosition.date_start) * 1000);
        const profitPct = Number(activePosition.profit_percentage);
        const bid = Number(activePosition.bid_price);
        const buy = Number(activePosition.buy_price);
        const timedOut = heldMs >= MAX_HOLD_MS;
        const takeProfit = Number.isFinite(profitPct) && profitPct >= PROFIT_TARGET_PCT;
        const stopLoss = buy > 0 && bid > 0 && bid <= buy * (1 - STOP_LOSS_PCT / 100);
        const riskExit = Boolean(activePosition.is_valid_to_sell) && (timedOut || takeProfit || stopLoss);

        // Deriv rejects sells before is_valid_to_sell; wait for the server flag.
        if (!riskExit && (!activePosition.is_valid_to_sell || action !== 'CLOSE')) return;
        pendingRef.current = true;
        pendingSinceRef.current = now;
        setAutoPhase('WAITING_FOR_EXIT');
        failureRef.current = 0;
        pushAutoLog(riskExit
          ? `${timedOut ? 'Max hold reached' : takeProfit ? 'Profit target reached' : 'Stop-loss hit'} (${Number.isFinite(profitPct) ? `${profitPct.toFixed(1)}%` : 'n/a'}) → selling contract #${activePosition.contract_id}.`
          : `Stable CLOSE signal (${confidence}%) → selling contract #${activePosition.contract_id}.`);
        onClose(activePosition.contract_id, activePosition.bid_price);
        swarm.releaseDecision();
        return;
      }

      if (autoPhase === 'WAITING_FOR_ENTRY' || autoPhase === 'WAITING_FOR_EXIT') {
        const wasExit = autoPhase === 'WAITING_FOR_EXIT';
        setAutoPhase('IDLE');
        retryAtRef.current = now + 6_000;
        pushAutoLog(wasExit ? 'Exit confirmed. Waiting before the next entry.' : 'Entry did not confirm. Cooling down before retry.');
        return;
      }

      // The contract disappeared while we were watching it: the broker closed
      // it (win, loss, or barrier). Log it and cool down instead of stalling.
      if (autoPhase === 'IN_POSITION') {
        setAutoPhase('IDLE');
        retryAtRef.current = now + 6_000;
        pushAutoLog('Contract closed at the broker. Cooling down before the next entry.');
        return;
      }

      if (action !== 'BUY' || confidence < 55 || !proposal) return;
      pendingRef.current = true;
      pendingSinceRef.current = now;
      setAutoPhase('WAITING_FOR_ENTRY');
      setAutoTrades(count => count + 1);
      failureRef.current = 0;
      pushAutoLog(`Stable BUY signal (${confidence}%) → buying ${symbol?.underlying_symbol ?? 'market'} at $${autoStake}.`);
      onBuy();
      swarm.releaseDecision();
    };
    step();
    const timer = window.setInterval(step, 1_000);
    return () => window.clearInterval(timer);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoRunning, connected, authenticated, buying, closing, activePosition, proposal, swarm.decision, autoMaxTrades, autoTrades, autoStake, autoPhase, symbol?.underlying_symbol, onBuy, onClose, swarm.releaseDecision]);

  const startAuto = () => {
    if (!connected || !authenticated) return;
    clearTradingError?.();
    swarm.releaseDecision();
    setAutoStopReason('');
    setAutoLog([]);
    setAutoTrades(0);
    setAutoPhase(activePosition ? 'IN_POSITION' : 'IDLE');
    failureRef.current = 0;
    retryAtRef.current = 0;
    pendingRef.current = false;
    pendingSinceRef.current = 0;
    lastRateChangeRef.current = 0;
    setAutoRunning(true);
    pushAutoLog(`Swarm started · $${autoStake} · max ${autoMaxTrades} trades · vol ${fmt(analytics.vol, 4)}% (${volatilityRatio.toFixed(2)}× baseline) · live rates ${growthRateOptionsNum.map(rate => `${(rate * 100).toFixed(0)}%`).join('/') || 'none'}.`);
  };
  const stopAuto = () => {
    setAutoRunning(false);
    setAutoPhase('IDLE');
    swarm.releaseDecision();
    pushAutoLog('Auto stopped by user. Any open contract is untouched.');
  };

  const saveModels = (next: SavedModel[]) => {
    setModels(next);
    try { localStorage.setItem(MODELS_KEY, JSON.stringify(next)); }
    catch { toast.error('Browser storage is unavailable — the key will last only until this tab closes.'); }
  };
  const saveAssignments = (next: AgentModelMap) => {
    setAssignments(next);
    try { localStorage.setItem(ASSIGNMENTS_KEY, JSON.stringify(next)); }
    catch { toast.error('Browser storage is unavailable — assignments will last only until this tab closes.'); }
  };
  const assign = (agentId: string, modelKey: string) => saveAssignments({ ...assignments, [agentId]: modelKey });
  const clearStoredModels = () => {
    saveModels([]);
    saveAssignments({});
    setApiKey('');
    try {
      localStorage.removeItem(MODELS_KEY);
      localStorage.removeItem(ASSIGNMENTS_KEY);
      sessionStorage.removeItem(MODELS_KEY);
      sessionStorage.removeItem(ASSIGNMENTS_KEY);
    } catch { /* Memory-only fallback already applied. */ }
    toast.success('Saved keys and model assignments removed from this browser.');
  };
  /** One-click setup with a current, verified fast Groq model assigned to every agent. */
  const useRecommendedModel = () => {
    const key = apiKey.trim() || models.find(model => model.provider === RECOMMENDED_MODEL.provider)?.key || '';
    if (!key) {
      setProvider(RECOMMENDED_MODEL.provider);
      setSelectedCatalogId('__custom');
      setCustomModelId(RECOMMENDED_MODEL.model);
      toast.message('Paste your Groq API key in the key field, then click USE RECOMMENDED again.');
      return;
    }
    const keyForModel = `${RECOMMENDED_MODEL.provider} / ${RECOMMENDED_MODEL.model}`;
    saveModels([
      ...models.filter(model => `${model.provider} / ${model.model}` !== keyForModel),
      { provider: RECOMMENDED_MODEL.provider, model: RECOMMENDED_MODEL.model, key },
    ]);
    saveAssignments(Object.fromEntries(agentSpecs.map(agent => [agent.id, keyForModel])));
    setProvider(RECOMMENDED_MODEL.provider);
    setApiKey(key);
    setSelectedCatalogId(RECOMMENDED_MODEL.model);
    setCustomModelId('');
    setCatalog([]);
    setCatalogError('');
    pushEvent('Quick setup', `${keyForModel} saved and assigned to all agents.`);
    toast.success('Recommended model saved and assigned to all agents.');
  };
  const loadCatalog = async () => {
    if (!apiKey.trim() || catalogBusy) return;
    setCatalogBusy(true); setCatalogError(''); setCatalog([]); setSelectedCatalogId('');
    try {
      const response = await fetch('/api/agent-models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ provider, apiKey: apiKey.trim() }),
      });
      const payload = await response.json().catch(() => ({})) as { models?: CatalogModel[]; recommendedId?: string; error?: string };
      if (!response.ok || !payload.models) throw new Error(payload.error || `Model catalog request failed (${response.status}).`);
      setCatalog(payload.models);
      const preferred = payload.models.find(model => model.recommended)?.id
        || (payload.recommendedId && payload.models.find(model => model.id === payload.recommendedId)?.id)
        || payload.models[0]?.id;
      if (preferred) setSelectedCatalogId(preferred);
      if (!payload.models.length) setCatalogError('No matching chat models were returned. Try a custom model ID.');
      else pushEvent('Model catalog', `${payload.models.length} ${provider} model choices loaded.`);
    } catch (err) {
      setCatalogError(err instanceof Error ? err.message : 'Could not load the model catalog.');
    } finally { setCatalogBusy(false); }
  };
  const modelToSave = selectedCatalogId === '__custom' ? customModelId.trim() : selectedCatalogId;
  const addModel = () => {
    if (!modelToSave || !apiKey.trim()) return;
    saveModels([...models, { provider, model: modelToSave, key: apiKey.trim() }]);
    pushEvent('Settings', `${provider} / ${modelToSave} saved on this browser.`);
    // A newly added model is immediately usable by the selected agent unless
    // that agent already has an explicit assignment.
    if (!assignments[selectedAgentId]) assign(selectedAgentId, `${provider} / ${modelToSave}`);
    setSelectedAgentId('master'); setSelectedCatalogId(''); setCustomModelId('');
    toast.success(`${provider} / ${modelToSave} saved and assigned to ${selectedAgent.title}.`);
  };
  const runAgentAnalysis = async () => {
    if (!selectedModel || !providers.includes(selectedModel.provider) || anyAnalysisBusy || aiCooldown) return;
    setAnalysisBusy(prev => ({ ...prev, [selectedAgent.id]: true }));
    setAiCooldown(true); window.setTimeout(() => setAiCooldown(false), 5_000);
    setAnalysisErrors(prev => ({ ...prev, [selectedAgent.id]: '' }));
    pushEvent(selectedAgent.title, `Explicit ${selectedModel.provider} analysis requested.`);
    const specialistReports = selectedAgent.id === 'master'
      ? Object.fromEntries(agentSpecs.filter(a => a.id !== 'master').map(a => [a.title, analysisResults[a.id]?.slice(0, 700) || 'No external report received yet.']))
      : undefined;
    const context = JSON.stringify({
      selectedVolatility: marketName, market: marketName, symbol: symbol?.underlying_symbol, observedFinding: readings[selectedAgent.id as keyof typeof readings].finding,
      tickWindowNote: 'Last 50 live ticks of the selected volatility, oldest to newest; refreshes on every Deriv tick.',
      localMetrics: {
        sampleTicks: analytics.data.length, latestPrices: analytics.data.slice(-50), realizedVolatilityPercent: analytics.vol,
        volatilityRatioVsSessionBaseline: volatilityRatio,
        allowedGrowthRates: growthRateOptionsNum, currentGrowthRate: growthRate,
        macd: analytics.macd, macdSignal: analytics.macdSignal, rsi14: analytics.rsi14,
        stochasticK: analytics.stochasticK, stochasticD: analytics.stochasticD, roc14Percent: analytics.roc14,
        atrProxy14: analytics.atrProxy14, bollingerPercentB: analytics.bollingerPctB, bollingerWidthPercent: analytics.bollingerWidth,
        spikeRatioVsRecentMean: analytics.spikeRatio,
        spot, upperBarrier: proposal?.highBarrier ?? null, lowerBarrier: proposal?.lowBarrier ?? null,
        barrierCrossed: proposal?.hasCrossedBarrier ?? false,
      }, specialistReports,
    });
    try {
      const response = await fetch('/api/agent-analysis', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store',
        body: JSON.stringify({ provider: selectedModel.provider, model: selectedModel.model, apiKey: selectedModel.key, task: selectedAgent.task, context }),
      });
      const payload = await response.json().catch(() => ({})) as { text?: string; error?: string };
      if (!response.ok || !payload.text) throw new Error(payload.error || `Analysis failed (${response.status}).`);
      setAnalysisResults(prev => ({ ...prev, [selectedAgent.id]: payload.text || '' }));
      if (selectedAgent.id !== 'master') {
        const id = Date.now();
        setTransferPackets([{ id, from: selectedAgent.id }]);
        setDataBus(prev => [{ id, agent: selectedAgent.short, status: 'AI REPORT', message: payload.text || '' }, ...prev].slice(0, agentSpecs.length - 1));
      }
      pushEvent(selectedAgent.title, `${selectedModel.provider} response delivered to the Master agent.`);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Could not complete provider analysis.';
      setAnalysisErrors(prev => ({ ...prev, [selectedAgent.id]: message }));
      pushEvent(selectedAgent.title, `Analysis failed: ${message}`);
    } finally { setAnalysisBusy(prev => ({ ...prev, [selectedAgent.id]: false })); }
  };
  const closePosition = () => { if (activePosition) onClose(activePosition.contract_id, activePosition.bid_price); };
  const latestEvent = events[0];
  const barrierWarning = proposal?.hasCrossedBarrier || barrierNear;
  // Layout is independent of RUN: pressing Run never hides or resizes panels.
  const showPanels = panelsOpen;
  const runDisabled = !connected || !authenticated || buying || closing;

  return (
    <div className={`agent-station flex min-h-0 flex-1 overflow-hidden px-2 py-1.5 sm:px-3 ${showPanels ? '' : 'is-compact'}`}>
      <div className="agent-shell mx-auto flex h-full min-h-0 w-full max-w-[1800px] flex-col gap-1.5">
        <header className="station-header flex shrink-0 items-center justify-between gap-2 rounded-lg border border-cyan-400/15 bg-[#08111b] px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-2"><div className="relative grid h-7 w-7 shrink-0 place-items-center rounded-md border border-cyan-300/20 bg-cyan-300/5"><Bot className="h-4 w-4 text-cyan-300"/><span className="agent-pulse absolute -right-1 -top-1 h-2 w-2 rounded-full bg-emerald-400"/></div><div className="min-w-0"><div className="truncate font-mono text-[11px] font-bold tracking-[.16em] text-slate-100">MACX // AGENT STATION</div><div className="hidden font-mono text-[8px] tracking-wider text-slate-500 sm:block">{autoRunning ? 'AUTO EXECUTION · AGENT SWARM' : showPanels ? 'LIVE OBSERVATION · MANUAL EXECUTION' : 'CHART FOCUS · MANUAL EXECUTION'}</div></div></div>
          <div className="flex shrink-0 items-center gap-1.5">
            <span className={`flex items-center gap-1 rounded-full border px-2 py-1 font-mono text-[8px] ${connected ? 'border-emerald-400/20 bg-emerald-400/5 text-emerald-300' : 'border-rose-400/20 bg-rose-400/5 text-rose-300'}`}><span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'}`}/>{connected ? 'LIVE' : 'OFFLINE'}</span>
            <Button variant="ghost" size="sm" onClick={() => setPanelsOpen(value => !value)} title={panelsOpen ? 'Focus chart (hide control panels)' : 'Show control panels'} className="h-7 border border-slate-700 bg-slate-900 px-1.5 text-slate-300 hover:bg-slate-800">{panelsOpen ? <ChevronUp className="h-3.5 w-3.5"/> : <ChevronDown className="h-3.5 w-3.5"/>}</Button>
            {autoRunning ? (
              <Button size="sm" onClick={stopAuto} className="h-7 border border-rose-300/30 bg-rose-500/15 px-2 font-mono text-[9px] font-bold text-rose-100 hover:bg-rose-500/25"><Square className="mr-1 h-3 w-3"/>STOP</Button>
            ) : (
              <Button size="sm" disabled={runDisabled} onClick={startAuto} title={!authenticated ? 'Log in with Deriv to enable auto trading' : !connected ? 'Waiting for Deriv connection' : undefined} className="h-7 border border-emerald-300/30 bg-emerald-500/15 px-2 font-mono text-[9px] font-bold text-emerald-100 hover:bg-emerald-500/25 disabled:opacity-40"><Play className="mr-1 h-3 w-3"/>RUN AUTO</Button>
            )}
            <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)} className="h-7 border-slate-700 bg-slate-900 px-2 text-[10px] text-slate-200 hover:bg-slate-800"><Settings2 className="mr-1 h-3.5 w-3.5"/>Models <span className="ml-1 rounded bg-slate-800 px-1 text-[8px]">{models.length}</span></Button>
            <Button variant="outline" size="sm" onClick={() => setResultsOpen(value => !value)} title="Every contract RUN bought, with its outcome" className="h-7 border-slate-700 bg-slate-900 px-2 text-[10px] text-slate-200 hover:bg-slate-800"><Trophy className="mr-1 h-3.5 w-3.5 text-amber-300"/>Results <span className="ml-1 rounded bg-slate-800 px-1 text-[8px]">{tradeRecords.length}</span></Button>
            <span
              title={modelLiveCount ? `Models answering: ${Object.entries(modelHealth).map(([id, h]) => `${id}=${h.action}`).join(', ')}` : 'No model verdicts yet — assign a model in Models, or the agents run on local rules only.'}
              className={`hidden items-center gap-1 rounded-full border px-2 py-1 font-mono text-[8px] sm:flex ${modelLiveCount ? 'border-emerald-400/25 bg-emerald-400/5 text-emerald-300' : 'border-slate-700 bg-slate-900 text-slate-500'}`}
            >
              <span className={`h-1.5 w-1.5 rounded-full ${modelLiveCount ? 'bg-emerald-400 animate-pulse' : 'bg-slate-600'}`}/>
              AI {modelLiveCount}/{assignedModelCount}
            </span>
          </div>
        </header>

        {showPanels ? (<>

        <div className="station-metrics grid shrink-0 grid-cols-4 gap-1 sm:grid-cols-4 lg:grid-cols-8">
          <Metric label="MARKET" value={marketName} suffix={symbol?.underlying_symbol || ''} tone="cyan"/>
          <Metric label="SPOT" value={fmt(spot, 5)} suffix="LIVE" tone="white"/>
          <Metric label="TICKS" value={`${analytics.data.length}`} suffix="OBSERVED" tone="white"/>
          <Metric label="BARRIER GAP" value={fmt(minGap, 5)} suffix={proposal ? (barrierWarning ? 'REVIEW' : 'PRICE UNITS') : 'NO QUOTE'} tone={barrierWarning ? 'red' : 'amber'}/>
          <Metric className="metric-extra" label="REALIZED VOL" value={fmt(analytics.vol, 4)} suffix="% / TICK" tone="violet"/>
          <Metric className="metric-extra" label="MOMENTUM STACK" value={`RSI ${fmt(analytics.rsi14, 1)}`} suffix={`ROC ${fmt(analytics.roc14, 2)}%`} tone="blue"/>
          <Metric className="metric-extra" label="VOL RATIO" value={`${volatilityRatio.toFixed(2)}×`} suffix="SESSION BASE" tone="violet"/>
          <Metric className="metric-extra" label="SPIKE WATCH" value={spikeFlag ? 'OUTLIER' : 'CLEAR'} suffix={analytics.spikeRatio === null ? 'WARM-UP' : `${fmt(analytics.spikeRatio, 1)}× BASE`} tone={spikeFlag ? 'red' : 'green'}/>
        </div>

        <section className="station-data-bus shrink-0" aria-label="Live specialist data transmissions to Master">
          <div className="station-bus-heading"><span className={`bus-live-dot ${connected ? 'is-live' : ''}`}/><span>LIVE BUS</span><span className="text-slate-600">→ MASTER</span></div>
          {dataBus.length ? dataBus.map(item => <div key={item.id} className="station-bus-item" title={`${item.agent} → Master · ${item.status}: ${item.message}`}><div className="station-bus-route"><span>{item.agent}</span><span className="text-cyan-500">→M</span><span className="text-slate-500">{item.status}</span></div><div className="station-bus-message">{item.message}</div></div>) : <div className="station-bus-empty">Waiting for live Deriv ticks…</div>}
        </section>

        <div className="station-main grid min-h-0 flex-1 grid-cols-[minmax(150px,.72fr)_minmax(0,1.8fr)] gap-1.5 lg:grid-cols-[minmax(270px,.72fr)_minmax(0,1.8fr)]">
          <section className="agent-arena relative flex min-h-0 items-center justify-center overflow-hidden rounded-xl border border-cyan-400/15 bg-[radial-gradient(circle,rgba(15,52,69,.34),rgba(4,9,16,.98)_69%)]" aria-label="Specialist agents orbiting the master agent">
            <div className="orbit-grid absolute inset-0"/>
            <div className="agent-orbit relative shrink-0">
              <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 100" aria-hidden="true">
                {Object.values(orbitPositions).map((pos, i) => <line key={i} x1="50" y1="50" x2={pos.left} y2={pos.top} className="orbit-spoke"/>)}
                <circle cx="50" cy="50" r="40" className="orbit-ring"/>
              </svg>
              {agentSpecs.filter(a => a.id !== 'master').map(agent => {
                const Icon = agent.icon; const pos = orbitPositions[agent.id]; const reading = readings[agent.id as keyof typeof readings];
                const isAlert = reading.status === 'OUTLIER' || reading.status === 'NEAR' || reading.status === 'CROSSED' || (agent.id === 'entry' && (spikeFlag || barrierNear || proposal?.hasCrossedBarrier));
                return <button key={agent.id} type="button" onClick={() => setSelectedAgentId(agent.id)} title={`${agent.title}: ${reading.finding}`} aria-label={`${agent.title}, ${reading.status}`} aria-pressed={selectedAgentId === agent.id} className={`agent-robot absolute flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center rounded-full border bg-[#0a1420]/95 shadow-[0_0_18px_rgba(34,211,238,.08)] transition-all hover:scale-105 ${selectedAgentId === agent.id ? 'border-cyan-300/80 ring-2 ring-cyan-300/25' : isAlert ? 'border-rose-400/55' : 'border-slate-700 hover:border-cyan-300/50'}`} style={{ left: `${pos.left}%`, top: `${pos.top}%` }}><Icon className={`mb-0.5 h-4 w-4 ${agent.color}`}/><span className="font-mono text-[8px] font-bold tracking-wide text-slate-200">{agent.short}</span><span className={`mt-0.5 max-w-[62px] truncate font-mono text-[6px] ${isAlert ? 'text-rose-300' : 'text-slate-500'}`}>{reading.status}</span></button>;
              })}
              <button type="button" onClick={() => setSelectedAgentId('master')} aria-label="Master agent center" aria-pressed={selectedAgentId === 'master'} className={`master-core absolute left-1/2 top-1/2 z-10 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center rounded-full border bg-[#101323]/95 shadow-[0_0_26px_rgba(217,70,239,.18)] transition-all ${selectedAgentId === 'master' ? 'border-fuchsia-300/80 ring-2 ring-fuchsia-300/20' : 'border-fuchsia-400/35'}`}><BrainCircuit className="h-5 w-5 text-fuchsia-300"/><span className="mt-0.5 font-mono text-[8px] font-bold tracking-widest text-fuchsia-100">MASTER</span><span className="font-mono text-[6px] text-slate-500">CONSENSUS</span></button>
              {transferPackets.map((packet, index) => <span key={`${packet.id}-${packet.from}`} className="orbit-packet absolute z-20 h-1.5 w-1.5 rounded-full bg-cyan-200 shadow-[0_0_10px_#67e8f9]" style={{ left: `${orbitPositions[packet.from]?.left ?? 50}%`, top: `${orbitPositions[packet.from]?.top ?? 10}%`, animationDelay: `${index * 80}ms` } as CSSProperties} title={`${packet.from} live data sent to Master`}/>)}
            </div>
            <span className="absolute bottom-1 left-2 max-w-[calc(100%-16px)] truncate font-mono text-[7px] text-slate-600">{latestEvent ? `${latestEvent.time} · ${latestEvent.agent}: ${latestEvent.message}` : 'Select a robot to inspect its live finding.'}</span>
          </section>

          <div className="station-side grid min-h-0 grid-rows-[auto_minmax(0,1fr)_minmax(66px,.35fr)] gap-1.5">
            <section className="signal-panel grid grid-cols-[minmax(0,1fr)_minmax(112px,.85fr)] gap-1.5 rounded-xl border border-slate-800 bg-[#0a111a] p-1.5">
              <div className="flex min-w-0 items-center gap-2 rounded-lg border border-slate-800 bg-[#080e15] px-2 py-1" title={`Local checklist: ${localSignal} — ${localReason}`}><div className={`grid h-8 w-8 shrink-0 place-items-center rounded-full border ${displayedSignal === 'BUY' ? 'border-emerald-400/40 bg-emerald-400/10' : displayedSignal === 'CLOSE' ? 'border-rose-400/40 bg-rose-400/10' : 'border-amber-400/30 bg-amber-400/5'}`}><span className={`h-2.5 w-2.5 rounded-full ${displayedSignal === 'BUY' ? 'bg-emerald-300' : displayedSignal === 'CLOSE' ? 'bg-rose-300' : 'bg-amber-300'} animate-pulse`}/></div><div className="min-w-0"><div className="font-mono text-[7px] uppercase tracking-[.14em] text-slate-500">SWARM SIGNAL · {stabilityPct >= 100 ? 'CONFIRMED' : 'FORMING'} {stabilityPct}%</div><div className={`truncate font-mono text-[12px] font-black tracking-wide sm:text-sm ${signalTone}`}>{displayedSignal} <span className="text-[8px] font-bold text-slate-400">{swarm.candidate.confidence}%</span></div><div className="line-clamp-1 font-mono text-[7px] leading-tight text-slate-400" title={signalReason}>{signalReason}</div><div className="mt-0.5 h-0.5 w-full overflow-hidden rounded bg-slate-800"><div className="h-full bg-cyan-300/70 transition-[width] duration-500" style={{ width: `${stabilityPct}%` }}/></div><div className="mt-0.5 truncate font-mono text-[6px] text-slate-600" title={voteSummary}>{swarmStatus} · {swarm.candidate.agentCount} agents · {swarm.candidate.risk} RISK</div></div></div>
              <div className="grid min-w-0 grid-cols-2 gap-1"><label className="min-w-0 rounded-lg border border-slate-800 bg-[#080e15] px-1.5 py-1"><span className="block truncate font-mono text-[7px] uppercase tracking-wider text-slate-500">Growth rate · quote</span><select aria-label="Growth rate" value={growthRate} onChange={e => setGrowthRate(Number(e.target.value))} className="mt-0.5 h-6 w-full bg-transparent font-mono text-[10px] font-bold text-cyan-100 outline-none">{growthRateOptions.map(option => <option key={option.value} value={option.value} className="bg-slate-900">{(option.value * 100).toFixed(0)}%</option>)}</select></label><label className="min-w-0 rounded-lg border border-slate-800 bg-[#080e15] px-1.5 py-1"><span className="block truncate font-mono text-[7px] uppercase tracking-wider text-slate-500">Stake · USD</span><Input aria-label="Stake USD" type="number" min="0.35" step="0.01" value={stake} onChange={e => onStakeChange(e.target.value)} onKeyDown={e => { if (['e', 'E', '+', '-'].includes(e.key)) e.preventDefault(); }} className="h-6 border-0 bg-transparent p-0 font-mono text-[10px] font-bold text-slate-100 focus-visible:ring-0"/></label><div className="col-span-2 flex items-center justify-between gap-1 px-1 font-mono text-[7px] text-slate-500"><span>MAX PAYOUT</span><span className="text-slate-200">{proposal ? `${fmt(proposal.maxPayout, 2)} USD` : '—'}</span></div></div>
              <Button disabled={activePosition ? (!connected || closing || !activePosition.is_valid_to_sell) : (!connected || !proposal || buying || !authenticated)} onClick={activePosition ? closePosition : onBuy} className={`col-span-2 h-8 border px-2 font-mono text-[9px] font-bold tracking-wider ${activePosition ? 'border-rose-300/35 bg-rose-500/10 text-rose-100 hover:bg-rose-500/20' : 'border-emerald-300/25 bg-emerald-500/15 text-emerald-100 hover:bg-emerald-500/25'}`}>{activePosition ? closing ? 'SELLING…' : 'SELL / CLOSE CONTRACT' : buying ? 'BUYING…' : 'REVIEW & BUY'}</Button>
            </section>

            <section className="market-panel min-h-0 overflow-hidden rounded-xl border border-slate-800 bg-[#0a111a]">
              <div className="flex h-6 items-center justify-between gap-1 border-b border-slate-800 px-2"><div className="flex min-w-0 items-center gap-1"><CircleDot className="h-3 w-3 shrink-0 text-cyan-300"/><span className="truncate font-mono text-[8px] font-bold tracking-widest text-slate-200">LIVE DERIV CHART</span><span className="hidden rounded border border-slate-700 px-1 font-mono text-[6px] text-slate-500 sm:inline">ACCUMULATOR</span></div><label className="relative flex items-center"><select aria-label="Active market" value={symbol?.underlying_symbol || ''} onChange={e => onSymbolChange(e.target.value)} className="h-5 max-w-[124px] appearance-none rounded border border-slate-700 bg-[#0d1823] pl-1.5 pr-5 font-mono text-[8px] text-slate-200 outline-none focus:border-cyan-400/50">{symbols.map(s => <option key={s.underlying_symbol} value={s.underlying_symbol}>{getSymbolDisplayName(s.underlying_symbol)}</option>)}</select><ChevronDown className="pointer-events-none absolute right-1 h-3 w-3 text-slate-400"/></label></div>
              <div className="station-chart h-[calc(100%-48px)] min-h-[72px] bg-[#080e15]">{chart}</div>
              <div className="grid h-[24px] grid-cols-6 divide-x divide-slate-800 border-t border-slate-800"><MiniStat label="MACD" value={analytics.macd === null ? '—' : analytics.macd > (analytics.macdSignal ?? 0) ? 'ABOVE' : 'BELOW'} icon={<Waves className="h-2.5 w-2.5 text-violet-300"/>}/><MiniStat label="RSI14" value={fmt(analytics.rsi14, 1)} icon={<Activity className="h-2.5 w-2.5 text-blue-300"/>}/><MiniStat label="STOCH" value={`${fmt(analytics.stochasticK, 0)}/${fmt(analytics.stochasticD, 0)}`} icon={<Gauge className="h-2.5 w-2.5 text-amber-300"/>}/><MiniStat label="ROC14" value={`${fmt(analytics.roc14, 2)}%`} icon={<ArrowUpRight className="h-2.5 w-2.5 text-emerald-400"/>}/><MiniStat label="ATR14*" value={fmt(analytics.atrProxy14, 5)} icon={<ArrowDownRight className="h-2.5 w-2.5 text-rose-400"/>}/><MiniStat label="BB %B" value={fmt(analytics.bollingerPctB, 2)} icon={<CircleDot className="h-2.5 w-2.5 text-cyan-300"/>}/></div>
            </section>

            <section className="agent-detail min-h-0 overflow-hidden rounded-xl border border-cyan-400/15 bg-[#08111b] p-1.5">
              <div className="flex h-5 items-center justify-between gap-1"><div className="flex min-w-0 items-center gap-1"><Sparkles className="h-3 w-3 shrink-0 text-cyan-300"/><span className="truncate font-mono text-[8px] font-bold tracking-widest text-slate-100">{selectedAgent.title.toUpperCase()}</span><span className="font-mono text-[7px] text-slate-500">{readings[selectedAgent.id as keyof typeof readings].status}</span></div><span className="max-w-[36%] truncate font-mono text-[7px] text-slate-600">{selectedModel ? `${selectedModel.provider} / ${selectedModel.model}` : 'LOCAL CHECKS'}</span></div>
              <p className="line-clamp-1 font-mono text-[7px] text-slate-500" title={selectedAgent.task}>{selectedAgent.task}</p>
              <div className="flex min-h-0 items-start justify-between gap-2"><div className="min-w-0 flex-1"><p className="line-clamp-2 font-mono text-[8px] leading-tight text-slate-300">{analysisResults[selectedAgent.id] || readings[selectedAgent.id as keyof typeof readings].finding}</p>{analysisErrors[selectedAgent.id] ? <p className="line-clamp-1 font-mono text-[7px] text-rose-300" title={analysisErrors[selectedAgent.id]}>{analysisErrors[selectedAgent.id]}</p> : null}</div><div className="flex shrink-0 items-center gap-1"><select aria-label={`${selectedAgent.title} model assignment`} value={assignments[selectedAgent.id] || ''} onChange={e => assign(selectedAgent.id, e.target.value)} className="h-6 max-w-[92px] truncate rounded border border-slate-700 bg-[#0d1823] px-1 font-mono text-[7px] text-slate-300"><option value="">Local</option>{models.map((m, i) => <option key={`${m.provider}-${m.model}-${i}`} value={`${m.provider} / ${m.model}`}>{m.provider} · {m.model}</option>)}</select><Button size="sm" disabled={!selectedModelSupported || anyAnalysisBusy || aiCooldown} onClick={runAgentAnalysis} className="h-6 px-1.5 font-mono text-[7px] text-cyan-100">{analysisBusy[selectedAgent.id] ? '…' : aiCooldown || anyAnalysisBusy ? 'WAIT' : 'RUN AI'}</Button></div></div>
            </section>
          </div>
        </div>

        <footer className="flex h-4 shrink-0 items-center justify-between gap-2 px-1 font-mono text-[7px] uppercase tracking-wider text-slate-600"><span className="truncate">{error ? `DERIV: ${error}` : loading ? 'Connecting to Deriv…' : `${marketName} · ${analytics.data.length} ticks`}</span><span className="shrink-0">Shared agent analysis · no outcome guaranteed</span></footer>
        </>) : (
          <>
            <section className="auto-status shrink-0 rounded-lg border border-cyan-400/20 bg-[#08111b] px-2 py-1.5">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[9px]">
                <span className={`font-bold tracking-wider ${signalTone}`}>{autoRunning ? 'SWARM' : 'MANUAL'} · {displayedSignal} <span className="text-slate-500">{stabilityPct}%/5s</span></span>
                <span className="text-slate-500">PHASE <span className="text-cyan-200">{autoPhase}</span></span>
                <span className="text-slate-500">VOL <span className="text-violet-200">{fmt(analytics.vol, 4)}% / {volatilityRatio.toFixed(2)}×</span></span>
                <span className="text-slate-500">RATE <span className="text-cyan-200">{(growthRate * 100).toFixed(0)}%</span></span>
                <span className="text-slate-500">STAKE <span className="text-slate-100">${autoRunning ? autoStake : stake}</span></span>
                <span className="text-slate-500">TRADES <span className="text-slate-100">{autoTrades}/{autoMaxTrades}</span></span>
                <span className="text-slate-500">{swarmStatus} <span className="text-slate-100">{swarm.candidate.agentCount}A</span></span>
                <span className="min-w-0 truncate text-slate-500" title={swarm.candidate.gate}>GATE <span className="text-cyan-200">{swarm.candidate.gate}</span></span>
                <span className="text-slate-500">SCOUT <span className="text-violet-200">{scout.best ? `${scout.best.symbol} ${scout.best.volPercent.toFixed(3)}%` : '—'}</span></span>
                <span className="text-slate-500">GAP <span className={barrierWarning ? 'text-rose-300' : 'text-slate-100'}>{fmt(minGap, 5)}</span></span>
                <span className="text-slate-500">SPOT <span className="text-slate-100">{fmt(spot, 5)}</span></span>
                {activePosition ? <span className="text-rose-200">OPEN #{activePosition.contract_id} · {activePosition.is_valid_to_sell ? 'SELLABLE' : 'WAITING'}</span> : null}
              </div>
              {autoStopReason || autoLog[0] ? <p className={`mt-1 truncate font-mono text-[8px] ${autoStopReason ? 'text-rose-300' : 'text-slate-500'}`}>{autoStopReason || autoLog[0]}</p> : null}
            </section>

            <section className="market-panel flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0a111a]">
              <div className="flex h-7 shrink-0 items-center justify-between gap-1 border-b border-slate-800 px-2">
                <div className="flex min-w-0 items-center gap-1"><CircleDot className="h-3 w-3 shrink-0 text-cyan-300"/><span className="truncate font-mono text-[8px] font-bold tracking-widest text-slate-200">LIVE DERIV CHART</span></div>
                <div className="flex shrink-0 items-center gap-1">
                  <label className="relative flex items-center"><select aria-label="Active market" value={symbol?.underlying_symbol || ''} onChange={e => onSymbolChange(e.target.value)} className="h-5 max-w-[120px] appearance-none rounded border border-slate-700 bg-[#0d1823] pl-1.5 pr-5 font-mono text-[8px] text-slate-200 outline-none focus:border-cyan-400/50">{symbols.map(s => <option key={s.underlying_symbol} value={s.underlying_symbol}>{getSymbolDisplayName(s.underlying_symbol)}</option>)}</select><ChevronDown className="pointer-events-none absolute right-1 h-3 w-3 text-slate-400"/></label>
                  {!autoRunning ? <Button size="sm" disabled={activePosition ? (!connected || closing || !activePosition.is_valid_to_sell) : (!connected || !proposal || buying || !authenticated)} onClick={activePosition ? closePosition : onBuy} className="h-5 px-1.5 font-mono text-[8px] text-cyan-100">{activePosition ? closing ? 'SELLING' : 'SELL' : buying ? 'BUYING' : 'BUY'}</Button> : null}
                </div>
              </div>
              <div className="station-chart min-h-0 flex-1 bg-[#080e15]">{chart}</div>
              <div className="grid h-5 shrink-0 grid-cols-3 divide-x divide-slate-800 border-t border-slate-800">
                <MiniStat label="MACD" value={analytics.macd === null ? '—' : analytics.macd > (analytics.macdSignal ?? 0) ? 'ABOVE' : 'BELOW'} icon={<Waves className="h-2.5 w-2.5 text-violet-300"/>}/>
                <MiniStat label="RSI14" value={fmt(analytics.rsi14, 1)} icon={<Activity className="h-2.5 w-2.5 text-blue-300"/>}/>
                <MiniStat label="BARRIER" value={barrierWarning ? 'REVIEW' : fmt(minGap, 4)} icon={<Gauge className="h-2.5 w-2.5 text-amber-300"/>}/>
              </div>
            </section>
            <footer className="flex h-4 shrink-0 items-center justify-between gap-2 px-1 font-mono text-[7px] uppercase tracking-wider text-slate-600"><span className="truncate">{error ? `DERIV: ${error}` : loading ? 'Connecting to Deriv…' : `${marketName} · ${analytics.data.length} ticks`}</span><span className="shrink-0">{autoRunning ? 'Agent swarm executing · keep this tab open' : 'Chart focus · panels hidden'}</span></footer>
          </>
        )}
      </div>

      {resultsOpen && <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm" onMouseDown={e => { if (e.target === e.currentTarget) setResultsOpen(false); }}>
        <section role="dialog" aria-modal="true" aria-labelledby="trade-results-title" className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-amber-300/20 bg-[#0a111a] p-4 shadow-[0_0_70px_rgba(245,158,11,.08)]">
          <div className="flex items-start justify-between"><div><div className="flex items-center gap-2"><Trophy className="h-4 w-4 text-amber-300"/><h2 id="trade-results-title" className="font-mono text-sm font-bold tracking-widest text-slate-100">TRADE RESULTS</h2></div><p className="mt-1 font-mono text-[9px] text-slate-500">Every contract this RUN bought, updated live until it settles.</p></div><Button size="icon" variant="ghost" onClick={() => setResultsOpen(false)} aria-label="Close results" className="text-slate-400 hover:bg-slate-800"><X className="h-4 w-4"/></Button></div>

          <div className="mt-3 grid grid-cols-4 gap-1.5">
            {[
              { label: 'TRADES', value: String(tradeRecords.length), tone: 'text-slate-100' },
              { label: 'WON', value: String(tradeRecords.filter(r => r.status === 'WON').length), tone: 'text-emerald-300' },
              { label: 'LOST', value: String(tradeRecords.filter(r => r.status === 'LOST').length), tone: 'text-rose-300' },
              { label: 'NET P/L', value: `${tradeRecords.reduce((sum, r) => sum + (r.status === 'OPEN' ? 0 : r.profit), 0) >= 0 ? '+' : ''}${tradeRecords.reduce((sum, r) => sum + (r.status === 'OPEN' ? 0 : r.profit), 0).toFixed(2)}`, tone: 'text-amber-200' },
            ].map(tile => <div key={tile.label} className="rounded-lg border border-slate-800 bg-[#080e15] px-2 py-1.5"><div className="font-mono text-[7px] uppercase tracking-widest text-slate-500">{tile.label}</div><div className={`font-mono text-sm font-bold ${tile.tone}`}>{tile.value}</div></div>)}
          </div>

          {tradeRecords.length === 0 ? (
            <p className="mt-4 rounded-lg border border-slate-800 bg-[#080e15] p-3 text-center font-mono text-[10px] text-slate-500">No contracts yet. Click RUN AUTO — each buy appears here with its live P/L and final outcome.</p>
          ) : (
            <div className="mt-3 overflow-hidden rounded-lg border border-slate-800">
              <table className="w-full border-collapse font-mono text-[9px]">
                <thead className="sticky top-0 bg-[#0d1823] text-slate-500"><tr><th className="px-2 py-1.5 text-left font-normal">CONTRACT</th><th className="px-2 py-1.5 text-left font-normal">MARKET</th><th className="px-2 py-1.5 text-right font-normal">STAKE</th><th className="px-2 py-1.5 text-right font-normal">RATE</th><th className="px-2 py-1.5 text-right font-normal">P/L</th><th className="px-2 py-1.5 text-right font-normal">RESULT</th></tr></thead>
                <tbody>
                  {tradeRecords.map(record => (
                    <tr key={record.id} className="border-t border-slate-800/70 odd:bg-[#080e15] even:bg-[#0a111a]">
                      <td className="px-2 py-1.5 text-slate-300">#{record.contractId}</td>
                      <td className="max-w-[92px] truncate px-2 py-1.5 text-slate-400" title={record.symbol}>{record.symbol}</td>
                      <td className="px-2 py-1.5 text-right text-slate-300">${record.stake.toFixed(2)}</td>
                      <td className="px-2 py-1.5 text-right text-cyan-200">{(record.growthRate * 100).toFixed(0)}%</td>
                      <td className={`px-2 py-1.5 text-right ${record.status === 'OPEN' ? (record.profit > 0 ? 'text-emerald-300' : record.profit < 0 ? 'text-rose-300' : 'text-slate-400') : record.profit > 0 ? 'text-emerald-300' : record.profit < 0 ? 'text-rose-300' : 'text-slate-400'}`}>
                        {record.status === 'OPEN' ? `${record.profit >= 0 ? '+' : ''}${record.profit.toFixed(2)} (${record.profitPct.toFixed(1)}%)` : `${record.profit >= 0 ? '+' : ''}${record.profit.toFixed(2)}`}
                      </td>
                      <td className={`px-2 py-1.5 text-right font-bold ${record.status === 'WON' ? 'text-emerald-300' : record.status === 'LOST' ? 'text-rose-300' : record.status === 'OPEN' ? 'text-amber-200' : 'text-slate-400'}`}>
                        {record.status === 'OPEN' ? <span className="animate-pulse">RUNNING</span> : record.status}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="mt-3 font-mono text-[8px] text-slate-600">Outcome is settled by Deriv. The swarm decides entry and exit; this window only records what happened.</p>
        </section>
      </div>}

      {settingsOpen && <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-3 backdrop-blur-sm" onMouseDown={e => { if (e.target === e.currentTarget) setSettingsOpen(false); }}>
        <section role="dialog" aria-modal="true" aria-labelledby="model-settings-title" className="max-h-[94dvh] w-full max-w-xl overflow-y-auto rounded-2xl border border-cyan-300/20 bg-[#0a111a] p-4 shadow-[0_0_70px_rgba(34,211,238,.08)]">
          <div className="flex items-start justify-between"><div><div className="flex items-center gap-2"><Sparkles className="h-4 w-4 text-cyan-300"/><h2 id="model-settings-title" className="font-mono text-sm font-bold tracking-widest text-slate-100">MODEL CATALOG / ROUTING</h2></div><p className="mt-1 font-mono text-[9px] text-slate-500">Models supply knowledge and votes; the client still places every order.</p></div><Button size="icon" variant="ghost" onClick={() => setSettingsOpen(false)} aria-label="Close settings" className="text-slate-400 hover:bg-slate-800"><X className="h-4 w-4"/></Button></div>
          <div className="mt-3 grid gap-2 rounded-lg border border-emerald-400/20 bg-emerald-400/[.04] p-2.5 sm:grid-cols-2">
            <label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-emerald-200/70">Auto stake · USD</span><Input type="number" min="0.35" step="0.01" value={autoStake} onChange={e => setAutoStake(Math.max(0.35, Number(e.target.value) || 0.35))} className="h-8 border-emerald-400/20 bg-[#080e15] font-mono text-[10px] text-slate-100"/></label>
            <label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-emerald-200/70">Max trades per run</span><Input type="number" min="1" max="100" step="1" value={autoMaxTrades} onChange={e => setAutoMaxTrades(Math.max(1, Math.min(100, Math.round(Number(e.target.value) || 1))))} className="h-8 border-emerald-400/20 bg-[#080e15] font-mono text-[10px] text-slate-100"/></label>
            <p className="font-mono text-[9px] leading-relaxed text-emerald-100/75 sm:col-span-2">RUN AUTO starts the shared agent swarm. Every agent receives the selected volatility's last 50 live ticks plus the updating snapshot. Ticks and entry agents use a fast scalp trigger; the Master and risk agents still veto unsafe entries. A signal must agree for 5 seconds before the client buys or sells. The volatility agent ranks the live quote options and updates the growth rate as the regime changes. Broker errors are retried; STOP leaves any open contract untouched. Real funds — use a demo account first.</p>
          </div>
          <div className="mt-3 rounded-lg border border-cyan-400/20 bg-cyan-400/[.04] p-2.5 font-mono text-[9px] leading-relaxed text-cyan-100/80">
            <p className="mb-1 font-bold tracking-wide text-cyan-200">HOW MODELS ARE USED</p>
            <p>1 · KNOWLEDGE — each assigned model receives the selected volatility, its last 50 live ticks, indicators, barriers and other agents&apos; findings on the shared blackboard.</p>
            <p>2 · DECISION — it returns a structured BUY/CLOSE/HOLD/WAIT verdict. That verdict is a weighted vote in the consensus; risk verdicts can veto a buy or force an exit review. The Master synthesizes everything.</p>
            <p>3 · EXECUTION — the model never places orders. The client buys or sells only after the same signal stays stable for 5 seconds. Manual RUN AI is a one-off report for one agent.</p>
            <p>4 · NO MODEL? The local specialists keep the swarm running.</p>
          </div>
          <div className="mt-3 rounded-lg border border-emerald-400/25 bg-emerald-400/[.05] p-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2"><div className="min-w-0"><p className="font-mono text-[9px] font-bold text-emerald-200">RECOMMENDED · GROQ / {RECOMMENDED_MODEL.model}</p><p className="font-mono text-[8px] leading-relaxed text-emerald-100/70">Fast current chat model with JSON mode. One click saves the key and assigns it to Volatility, Spike, Momentum, Ticks, Barrier, Entry and Master.</p></div><Button onClick={useRecommendedModel} className="h-7 shrink-0 border border-emerald-300/30 bg-emerald-500/15 px-2 font-mono text-[9px] text-emerald-100 hover:bg-emerald-500/25">USE RECOMMENDED</Button></div>
          </div>
          <div className="mt-3 rounded-lg border border-amber-400/20 bg-amber-400/[.04] p-2.5 font-mono text-[9px] leading-relaxed text-amber-100/75"><LockKeyhole className="mr-1 inline h-3 w-3"/>Keys are saved in this browser&apos;s localStorage so they survive tab and browser restarts on this device. They are sent only to this app&apos;s server proxy when loading a catalog or running analysis — never directly to a provider from the browser. Anyone with access to this browser profile can read them, so use a restricted key and remove keys on shared devices. OpenRouter free models have low daily limits and are not recommended for 20-second auto rounds; availability and pricing change. Provider inference may use quota or incur charges.</div>
          <div className="mt-3 grid gap-2 sm:grid-cols-[.8fr_1.2fr]"><label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-slate-500">Provider</span><select value={provider} onChange={e => { setProvider(e.target.value); setCatalog([]); setSelectedCatalogId(''); setCustomModelId(''); setApiKey(''); setCatalogError(''); }} className="h-8 w-full rounded border border-slate-700 bg-[#080e15] px-2 font-mono text-[10px] text-slate-200">{providers.map(p => <option key={p}>{p}</option>)}</select></label><label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-slate-500">Provider API key</span><Input type="password" autoComplete="new-password" value={apiKey} onChange={e => setApiKey(e.target.value)} placeholder="Paste restricted API key" className="h-8 border-slate-700 bg-[#080e15] font-mono text-[10px] text-slate-100"/></label></div>
          <div className="mt-2 flex flex-wrap items-center gap-2"><Button disabled={!apiKey.trim() || catalogBusy} onClick={loadCatalog} variant="outline" className="h-7 border-slate-700 px-2 font-mono text-[9px] text-slate-200">{catalogBusy ? 'LOADING…' : 'LOAD MODEL CATALOG'}</Button><span className="font-mono text-[8px] text-slate-500">Groq: try {RECOMMENDED_MODEL.model} · OpenRouter/Gemini: choose a small, fast chat model</span></div>
          {catalogError ? <p className="mt-2 font-mono text-[9px] text-rose-300">{catalogError}</p> : null}
          <div className="mt-2 grid gap-2 sm:grid-cols-[1fr_1fr_auto]"><label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-slate-500">Model list · {catalog.length}</span><select value={selectedCatalogId} onChange={e => setSelectedCatalogId(e.target.value)} className="h-8 w-full rounded border border-slate-700 bg-[#080e15] px-2 font-mono text-[9px] text-slate-200"><option value="">Choose model…</option>{catalog.map(model => <option key={model.id} value={model.id}>{model.recommended ? '★ RECOMMENDED · ' : ''}{model.name} · {model.id}{model.free ? ' · FREE*' : ''}</option>)}<option value="__custom">Enter a custom model ID…</option></select></label><label><span className="mb-1 block font-mono text-[8px] uppercase tracking-widest text-slate-500">Custom ID</span><Input disabled={selectedCatalogId !== '__custom'} value={customModelId} onChange={e => setCustomModelId(e.target.value)} placeholder="Optional custom model slug" className="h-8 border-slate-700 bg-[#080e15] font-mono text-[9px] text-slate-100 disabled:opacity-40"/></label><div className="flex items-end"><Button disabled={!modelToSave || !apiKey.trim()} onClick={addModel} className="h-8 bg-cyan-500/20 px-2 text-[9px] text-cyan-100 hover:bg-cyan-500/30"><Check className="mr-1 h-3.5 w-3.5"/>ADD</Button></div></div>
          {models.length ? <div className="mt-3 max-h-24 overflow-y-auto border-t border-slate-800 pt-2"><div className="mb-1 font-mono text-[8px] uppercase tracking-widest text-slate-500">Saved on this browser</div>{models.map((m, i) => <div key={`${m.provider}-${m.model}-${i}`} className="flex items-center justify-between gap-2 border-b border-slate-900 py-1"><span className="truncate font-mono text-[9px] text-slate-300">{m.provider} · {m.model}</span><Button variant="ghost" size="sm" onClick={() => saveModels(models.filter((_, j) => j !== i))} className="h-5 px-1 text-[8px] text-rose-300">Remove</Button></div>)}</div> : null}
          <div className="mt-3 flex items-center justify-between gap-2"><Button variant="ghost" onClick={clearStoredModels} disabled={!models.length && !Object.keys(assignments).length} className="h-7 px-2 font-mono text-[9px] text-rose-300 disabled:opacity-40">CLEAR SAVED KEYS</Button><Button variant="outline" onClick={() => setSettingsOpen(false)} className="h-7 border-slate-700 px-3 text-[9px] text-slate-300">DONE</Button></div>
        </section>
      </div>}
    </div>
  );
}

function Metric({ label, value, suffix, tone, className = '' }: { label: string; value: string; suffix: string; tone: string; className?: string }) {
  const colors: Record<string, string> = { cyan: 'text-cyan-200', white: 'text-slate-100', violet: 'text-violet-200', blue: 'text-blue-200', red: 'text-rose-300', amber: 'text-amber-200', green: 'text-emerald-200' };
  return <div className={`min-w-0 rounded-md border border-slate-800 bg-[#0a111a] px-1.5 py-1 ${className}`}><div className="truncate font-mono text-[6px] tracking-wider text-slate-500">{label}</div><div className={`truncate font-mono text-[10px] font-bold leading-tight ${colors[tone] || colors.white}`}>{value}</div><div className="truncate font-mono text-[6px] text-slate-600">{suffix}</div></div>;
}
function MiniStat({ label, value, icon }: { label: string; value: string | number; icon: ReactNode }) {
  return <div className="flex min-w-0 items-center justify-center gap-0.5 px-1"><span className="flex items-center gap-0.5 font-mono text-[6px] text-slate-500">{icon}{label}</span><span className="truncate font-mono text-[7px] text-slate-200">{value}</span></div>;
}
