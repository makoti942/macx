'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, Bot, BrainCircuit,
  Check, ChevronDown, CircleDot, Cpu, Gauge, LockKeyhole, Radar, Settings2,
  ShieldAlert, Signal, Sparkles, Waves, X,
} from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import type { ActiveSymbol } from '@deriv/core';
import type { GrowthRate, OpenPosition } from '../lib/types';
import type { AccumulatorProposalInfo } from '../hooks/use-accumulator-proposal';
import { getSymbolDisplayName } from '../lib/active-symbols-display-names';

const providers = ['Groq', 'Google Gemini'];
const agentSpecs = [
  { id: 'vol', title: 'Volatility scout', role: 'Market selection', icon: Radar, task: 'Rank the connected symbol universe by realized tick variability and available history. Do not label a market safe; favor longer observed samples and flag unstable conditions.', color: 'text-cyan-300' },
  { id: 'spike', title: 'Spike observer', role: 'Anomaly detection', icon: Activity, task: 'Compare the latest absolute tick move with the recent mean absolute move. Flag outliers and uncertainty; never claim to predict a spike.', color: 'text-orange-300' },
  { id: 'indicators', title: 'Indicator desk', role: 'Trend / momentum', icon: Waves, task: 'Calculate MACD from the observed price series and report its direction and warm-up/data limitations. Indicators describe history, not a guaranteed signal.', color: 'text-violet-300' },
  { id: 'ticks', title: 'Tick statistician', role: 'Tick distribution', icon: Signal, task: 'Summarize sample size, last-digit frequencies and recent direction counts for the active symbol. Keep sample window and missing-data caveats visible.', color: 'text-blue-300' },
  { id: 'barrier', title: 'Barrier monitor', role: 'Contract geometry', icon: Gauge, task: 'Track live spot against the quoted upper/lower barriers and state distance in price units. A barrier touch/cross can end an Accumulator with the stake lost.', color: 'text-amber-300' },
  { id: 'entry', title: 'Entry / exit reviewer', role: 'Rule checklist', icon: ShieldAlert, task: 'Summarize observable entry conditions and exit risk for a human decision. Never submit, sell, or close a contract.', color: 'text-emerald-300' },
  { id: 'master', title: 'Master desk', role: 'Decision synthesis', icon: BrainCircuit, task: 'Combine specialist observations, surface disagreement and uncertainty, and present a review. Execution remains manual; no agent is permitted to place or close trades.', color: 'text-fuchsia-300' },
];

type SavedModel = { provider: string; model: string; key: string };
type AgentModelMap = Record<string, string>;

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
function idLabel(symbol?: string) { return symbol?.replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase() || '------'; }

export function AgentWorkstation({
  chart, prices = [], pipSize = 2, symbol, symbols, onSymbolChange, connected, loading, error,
  stake, onStakeChange, growthRate, proposal, activePosition, onBuy, onClose,
  buying, closing, authenticated,
}: {
  chart: ReactNode;
  prices?: number[];
  pipSize?: number;
  symbol?: ActiveSymbol | null;
  symbols: ActiveSymbol[];
  onSymbolChange: (symbol: string) => void;
  connected: boolean;
  loading: boolean;
  error?: string | null;
  stake: string;
  onStakeChange: (value: string) => void;
  growthRate: GrowthRate;
  proposal: AccumulatorProposalInfo | null;
  activePosition: OpenPosition | null;
  onBuy: () => void;
  onClose: (contractId: number, bidPrice: string) => void;
  buying: boolean;
  closing: boolean;
  authenticated: boolean;
}) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [provider, setProvider] = useState(providers[0]);
  const [modelName, setModelName] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [models, setModels] = useState<SavedModel[]>([]);
  const [assignments, setAssignments] = useState<AgentModelMap>({});
  const [events, setEvents] = useState<{ id: number; agent: string; message: string; time: string }[]>([]);
  const [analysisResults, setAnalysisResults] = useState<Record<string, string>>({});
  const [analysisBusy, setAnalysisBusy] = useState<Record<string, boolean>>({});
  const [analysisErrors, setAnalysisErrors] = useState<Record<string, string>>({});
  const [transferPacket, setTransferPacket] = useState<{ id: number; from: string } | null>(null);
  const [aiCooldown, setAiCooldown] = useState(false);

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem('macx-agent-models-v1');
      if (saved) setModels(JSON.parse(saved));
      const assigned = sessionStorage.getItem('macx-agent-assignments-v1');
      if (assigned) setAssignments(JSON.parse(assigned));
    } catch { /* Private browsing or storage restrictions: keep settings in memory. */ }
  }, []);

  const analytics = useMemo(() => {
    const data = prices.filter(Number.isFinite).slice(-240);
    const fast = ema(data, 12), slow = ema(data, 26);
    const macd = data.length >= 26 ? fast[fast.length - 1] - slow[slow.length - 1] : null;
    const macdLine = data.length >= 35 ? fast.map((v, i) => v - slow[i]) : [];
    const signalLine = ema(macdLine, 9);
    const macdSignal = signalLine.length ? signalLine[signalLine.length - 1] : null;
    const returns = data.slice(1).map((p, i) => (p - data[i]) / Math.max(Math.abs(data[i]), 1e-12));
    const priorMoves = returns.slice(-21, -1).map(Math.abs);
    const recentAbs = priorMoves;
    const avgAbs = recentAbs.length ? recentAbs.reduce((a, b) => a + b, 0) / recentAbs.length : 0;
    const lastReturn = returns.at(-1) ?? null;
    const spikeRatio = lastReturn !== null && avgAbs > 0 ? Math.abs(lastReturn) / avgAbs : null;
    const digits = data.slice(-100).map(p => Math.abs(Math.round(p * 10 ** pipSize)) % 10);
    const freq = Array.from({ length: 10 }, (_, d) => digits.filter(x => x === d).length);
    const ups = returns.slice(-50).filter(x => x > 0).length;
    const downs = returns.slice(-50).filter(x => x < 0).length;
    const mean = returns.length ? returns.slice(-50).reduce((a,b)=>a+b,0) / Math.min(50, returns.length) : 0;
    const vol = returns.length > 1 ? Math.sqrt(returns.slice(-50).reduce((a,b)=>a+(b-mean)**2,0) / Math.min(50, returns.length-1)) * 100 : null;
    return { data, macd, macdSignal, lastReturn, spikeRatio, avgAbs, digits: digits.length, freq, ups, downs, vol };
  }, [prices, pipSize]);

  const spot = analytics.data.at(-1) ?? null;
  const high = Number(proposal?.highBarrier), low = Number(proposal?.lowBarrier);
  const highGap = spot !== null && Number.isFinite(high) ? high - spot : null;
  const lowGap = spot !== null && Number.isFinite(low) ? spot - low : null;
  const minGap = highGap !== null && lowGap !== null ? Math.min(highGap, lowGap) : null;
  const barrierNear = minGap !== null && minGap <= 10 * 10 ** (-pipSize);
  const spikeFlag = analytics.spikeRatio !== null && analytics.spikeRatio >= 3;
  const trend = analytics.macd === null || analytics.macdSignal === null ? 'Warming up' : analytics.macd > analytics.macdSignal ? 'MACD above signal' : 'MACD below signal';
  const marketName = symbol?.underlying_symbol ? getSymbolDisplayName(symbol.underlying_symbol) : 'Market';
  const receivedSpecialistCount = agentSpecs.filter(a => a.id !== 'master' && Boolean(analysisResults[a.id])).length;
  const anyAnalysisBusy = Object.values(analysisBusy).some(Boolean);

  const pushEvent = (agent: string, message: string) => {
    setEvents(prev => [{ id: Date.now(), agent, message, time: new Date().toLocaleTimeString() }, ...prev].slice(0, 8));
  };
  useEffect(() => {
    if (!connected) return;
    pushEvent('Volatility scout', analytics.data.length < 30 ? `Collecting sample on ${marketName}; ${analytics.data.length}/30 ticks.` : `Active-symbol sample ${analytics.data.length} ticks; realized variability ${fmt(analytics.vol, 4)}%.`);
    // The app currently streams only the selected market; don't pretend to rank an unobserved universe.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, symbol?.underlying_symbol, analytics.data.length]);
  useEffect(() => {
    if (!connected || analytics.data.length === 0) return;
    const timer = window.setInterval(() => {
      if (spikeFlag) pushEvent('Spike observer', `Outlier flag: latest move is ${fmt(analytics.spikeRatio, 1)}× its recent mean absolute move. This is retrospective, not a forecast.`);
      else pushEvent('Indicator desk', `${trend}; ${analytics.data.length} observed ticks in the current window.`);
    }, 4500);
    return () => window.clearInterval(timer);
  }, [connected, analytics.data.length, spikeFlag, analytics.spikeRatio, trend]);

  const saveModels = (next: SavedModel[]) => {
    setModels(next);
    try { sessionStorage.setItem('macx-agent-models-v1', JSON.stringify(next)); } catch { /* Memory-only fallback. */ }
  };
  const assign = (agentId: string, modelKey: string) => {
    const next = { ...assignments, [agentId]: modelKey };
    setAssignments(next);
    try { sessionStorage.setItem('macx-agent-assignments-v1', JSON.stringify(next)); } catch { /* Memory-only fallback. */ }
  };
  const addModel = () => {
    if (!modelName.trim() || !apiKey.trim()) return;
    const next = [...models, { provider, model: modelName.trim(), key: apiKey.trim() }];
    saveModels(next); setModelName(''); setApiKey('');
    pushEvent('Settings', `${provider} / ${modelName.trim()} saved for this tab session and available for explicit analysis.`);
  };
  const runAgentAnalysis = async (agent: (typeof agentSpecs)[number], finding: string) => {
    const selected = models.find(m => `${m.provider} / ${m.model}` === assignments[agent.id]);
    if (!selected || !['Groq', 'Google Gemini'].includes(selected.provider) || anyAnalysisBusy || aiCooldown) return;
    setAnalysisBusy(prev => ({ ...prev, [agent.id]: true }));
    setAiCooldown(true);
    window.setTimeout(() => setAiCooldown(false), 5_000);
    setAnalysisErrors(prev => ({ ...prev, [agent.id]: '' }));
    pushEvent(agent.title, `Explicit ${selected.provider} analysis requested for ${marketName}.`);
    const specialistReports = agent.id === 'master'
      ? Object.fromEntries(agentSpecs.filter(a => a.id !== 'master').map(a => [a.title, analysisResults[a.id]?.slice(0, 700) || 'No external report received yet.']))
      : undefined;
    const context = JSON.stringify({
      market: marketName,
      symbol: symbol?.underlying_symbol,
      observedFinding: finding,
      localMetrics: {
        sampleTicks: analytics.data.length,
        latestPrices: analytics.data.slice(-40),
        realizedVolatilityPercent: analytics.vol,
        macd: analytics.macd,
        macdSignal: analytics.macdSignal,
        spikeRatioVsRecentMean: analytics.spikeRatio,
        spot,
        upperBarrier: proposal?.highBarrier ?? null,
        lowerBarrier: proposal?.lowBarrier ?? null,
        barrierCrossed: proposal?.hasCrossedBarrier ?? false,
      },
      specialistReports,
    });
    try {
      const response = await fetch('/api/agent-analysis', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify({ provider: selected.provider, model: selected.model, apiKey: selected.key, task: agent.task, context }),
      });
      const payload = await response.json().catch(() => ({})) as { text?: string; error?: string };
      if (!response.ok || !payload.text) throw new Error(payload.error || `Analysis failed (${response.status}).`);
      setAnalysisResults(prev => ({ ...prev, [agent.id]: payload.text || '' }));
      if (agent.id !== 'master') setTransferPacket({ id: Date.now(), from: agent.id });
      pushEvent(agent.title, `${selected.provider} report received and routed to Master desk.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not complete provider analysis.';
      setAnalysisErrors(prev => ({ ...prev, [agent.id]: message }));
      pushEvent(agent.title, `Provider analysis failed: ${message}`);
    } finally {
      setAnalysisBusy(prev => ({ ...prev, [agent.id]: false }));
    }
  };
  const closePosition = () => { if (activePosition) onClose(activePosition.contract_id, activePosition.bid_price); };

  return (
    <div className="agent-station min-h-0 flex-1 overflow-y-auto px-3 pb-5 pt-3 sm:px-5 lg:px-7">
      <div className="mx-auto max-w-[1800px] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-cyan-400/15 bg-[#08111b] px-4 py-3 shadow-[0_0_35px_rgba(0,220,255,.04)]">
          <div className="flex items-center gap-3">
            <div className="relative grid h-10 w-10 place-items-center rounded-xl border border-cyan-300/20 bg-cyan-300/5"><Bot className="h-5 w-5 text-cyan-300"/><span className="agent-pulse absolute -right-1 -top-1 h-2.5 w-2.5 rounded-full bg-emerald-400"/></div>
            <div><div className="font-mono text-sm font-bold tracking-[.18em] text-slate-100">MACX // AGENT STATION</div><div className="font-mono text-[10px] tracking-wider text-slate-500">DERIV ACCUMULATOR · LIVE OBSERVATION · HUMAN-CONTROLLED EXECUTION</div></div>
          </div>
          <div className="flex items-center gap-2">
            <span className={`flex items-center gap-2 rounded-full border px-3 py-1.5 font-mono text-[10px] ${connected ? 'border-emerald-400/20 bg-emerald-400/5 text-emerald-300' : 'border-rose-400/20 bg-rose-400/5 text-rose-300'}`}><span className={`h-1.5 w-1.5 rounded-full ${connected ? 'bg-emerald-400 animate-pulse' : 'bg-rose-400'}`}/>{connected ? 'MARKET LINK UP' : 'LINK OFFLINE'}</span>
            <Button variant="outline" size="sm" onClick={() => setSettingsOpen(true)} className="border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800"><Settings2 className="mr-2 h-4 w-4"/>Models <span className="ml-1 rounded bg-slate-800 px-1.5 py-0.5 text-[10px]">{models.length}</span></Button>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2 md:grid-cols-4 xl:grid-cols-8">
          <Metric label="ACTIVE SYMBOL" value={marketName} suffix={symbol?.underlying_symbol || ''} tone="cyan"/>
          <Metric label="LAST SPOT" value={fmt(spot, 5)} suffix="LIVE" tone="white"/>
          <Metric label="TICK SAMPLE" value={`${analytics.data.length}`} suffix="RECENT" tone="white"/>
          <Metric label="REALIZED VOL" value={fmt(analytics.vol, 4)} suffix="% / TICK" tone="violet"/>
          <Metric label="MACD / SIGNAL" value={fmt(analytics.macd, 5)} suffix={analytics.macdSignal === null ? 'WARM-UP' : fmt(analytics.macdSignal, 5)} tone="blue"/>
          <Metric label="LAST DIGITS" value={`${analytics.digits}/100`} suffix="SAMPLE" tone="white"/>
          <Metric label="BARRIER GAP" value={fmt(minGap, 5)} suffix={proposal ? (barrierNear ? 'NEAR · HUMAN REVIEW' : 'PRICE UNITS') : 'NO QUOTE'} tone={proposal?.hasCrossedBarrier || barrierNear ? 'red' : 'amber'}/>
          <Metric label="SPIKE WATCH" value={spikeFlag ? 'OUTLIER' : 'NORMAL'} suffix={analytics.spikeRatio === null ? 'INSUFFICIENT DATA' : `${fmt(analytics.spikeRatio, 1)}× BASE`} tone={spikeFlag ? 'red' : 'green'}/>
        </div>

        <div className="flex items-center justify-between gap-3 px-1"><div className="flex items-center gap-2"><BrainCircuit className="h-4 w-4 text-cyan-300"/><h2 className="font-mono text-xs font-bold tracking-[.18em] text-slate-200">AGENT WINDOWS · 7 SPECIALISTS</h2></div><div className="font-mono text-[9px] text-slate-500">LOCAL ANALYTICS + EXPLICIT GROQ / GEMINI CALLS · MASTER RECEIVED {receivedSpecialistCount}/6</div></div>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4 2xl:grid-cols-7">
          {agentSpecs.map((agent, i) => {
            const Icon = agent.icon;
            const selectedModel = models.find(m => `${m.provider} / ${m.model}` === assignments[agent.id]);
            const aiSupported = Boolean(selectedModel && ['Groq', 'Google Gemini'].includes(selectedModel.provider));
            let status = 'MONITORING'; let finding = 'Awaiting sufficient live data.';
            if (agent.id === 'vol') { status = analytics.data.length >= 30 ? 'SAMPLE READY' : 'WARM-UP'; finding = `${idLabel(symbol?.underlying_symbol)} · ${analytics.data.length} ticks · ${fmt(analytics.vol,4)}% variability. Active symbol only; no full-universe rank.`; }
            if (agent.id === 'spike') { status = spikeFlag ? 'ANOMALY FLAG' : analytics.data.length >= 30 ? 'NO FLAG' : 'WARM-UP'; finding = analytics.spikeRatio === null ? 'Collecting prior moves for comparison.' : `${fmt(analytics.spikeRatio,1)}× prior 20-move mean. ${spikeFlag ? 'Outlier; no direction forecast.' : 'Below 3× threshold.'}`; }
            if (agent.id === 'indicators') { status = analytics.macd === null ? 'WARM-UP' : 'CALCULATED'; finding = `${trend} · MACD ${fmt(analytics.macd,5)} · signal ${fmt(analytics.macdSignal,5)}.`; }
            if (agent.id === 'ticks') { status = analytics.digits >= 30 ? 'SAMPLE READY' : 'WARM-UP'; finding = `${analytics.data.length} prices · ${analytics.ups} up / ${analytics.downs} down · digit histogram.`; }
            if (agent.id === 'barrier') { status = !proposal ? 'NO QUOTE' : proposal.hasCrossedBarrier ? 'BARRIER CROSSED' : barrierNear ? 'BARRIER NEAR' : 'IN RANGE'; finding = proposal ? `High gap ${fmt(highGap,5)} · low gap ${fmt(lowGap,5)}. ${barrierNear ? 'Near-barrier alert for human review.' : 'Knock-out risk remains.'}` : 'Waiting for live quote/barriers.'; }
            if (agent.id === 'entry') { status = spikeFlag || proposal?.hasCrossedBarrier || barrierNear ? 'REVIEW / HOLD' : proposal && analytics.data.length >= 30 ? 'HUMAN REVIEW' : 'INSUFFICIENT DATA'; finding = spikeFlag ? 'Recent outlier flagged; pause for human review.' : proposal?.hasCrossedBarrier ? 'Barrier crossed; no automated action.' : barrierNear ? 'Spot is within 10 pip increments of a barrier; review manually.' : 'Assessment only; human decision required.'; }
            if (agent.id === 'master') { status = activePosition ? 'POSITION OPEN' : proposal ? 'MANUAL REVIEW' : 'NO PROPOSAL'; finding = activePosition ? `Contract #${activePosition.contract_id} open · human manages exit.` : proposal ? `Quote ${fmt(proposal.maxPayout,2)} max payout · no auto-order.` : 'Waiting on a valid quote.'; }
            return <article key={agent.id} title={agent.task} className="agent-card min-w-0 rounded-lg border border-cyan-400/15 bg-[#09121c] p-2.5 transition-colors hover:border-cyan-300/35" style={{'--agent-delay': `${i * 80}ms`} as React.CSSProperties}>
              <div className="flex items-center gap-2"><div className="grid h-7 w-7 shrink-0 place-items-center rounded-md border border-slate-700 bg-slate-900"><Icon className={`h-3.5 w-3.5 ${agent.color}`}/></div><div className="min-w-0 flex-1"><h3 className="truncate text-[10px] font-semibold text-slate-100">{agent.title}</h3><p className="truncate font-mono text-[8px] uppercase tracking-wider text-slate-500">{agent.role}</p></div><span className={`max-w-[42%] truncate rounded border px-1 py-0.5 font-mono text-[7px] ${status.includes('FLAG') || status.includes('CROSSED') || status.includes('HOLD') || status.includes('NEAR') ? 'border-rose-400/25 text-rose-300' : status.includes('READY') || status.includes('CALCULATED') || status.includes('IN RANGE') ? 'border-emerald-400/20 text-emerald-300' : 'border-slate-700 text-slate-500'}`}>{status}</span></div>
              <p className="mt-2 min-h-[30px] line-clamp-2 font-mono text-[9px] leading-relaxed text-slate-300">{finding}</p>
              {analysisResults[agent.id] ? <div className="mt-2 rounded border border-cyan-400/15 bg-cyan-400/[.035] p-1.5"><div className="mb-1 font-mono text-[7px] uppercase tracking-wider text-cyan-300">External review · routed to master</div><p className="line-clamp-4 whitespace-pre-wrap text-[9px] leading-relaxed text-slate-300">{analysisResults[agent.id]}</p></div> : null}
              {analysisErrors[agent.id] ? <p className="mt-1 line-clamp-2 font-mono text-[8px] text-rose-300" title={analysisErrors[agent.id]}>{analysisErrors[agent.id]}</p> : null}
              <div className="mt-2 flex items-center gap-1.5"><Button size="sm" disabled={!aiSupported||anyAnalysisBusy||aiCooldown} onClick={()=>runAgentAnalysis(agent,finding)} className="h-6 flex-1 border border-cyan-300/20 bg-cyan-500/10 px-1.5 font-mono text-[8px] text-cyan-100 hover:bg-cyan-500/20">{analysisBusy[agent.id]?'CONTACTING…':anyAnalysisBusy||aiCooldown?'COOLDOWN':analysisResults[agent.id]?'RUN AI AGAIN':'RUN AI ANALYSIS'}</Button><span className="max-w-[43%] truncate font-mono text-[7px] text-slate-600" title={selectedModel?.model}>{selectedModel?.provider || 'Local only'}</span></div>
              <details className="mt-1.5 border-t border-slate-800/80 pt-1.5"><summary className="cursor-pointer list-none font-mono text-[8px] text-cyan-300/70">TASK / MODEL ROUTING</summary><p className="mt-1.5 text-[9px] leading-relaxed text-slate-500">{agent.task}</p><select aria-label={`${agent.title} model routing`} value={assignments[agent.id] || ''} onChange={e => assign(agent.id,e.target.value)} className="mt-1.5 w-full truncate rounded border border-slate-800 bg-[#0d1823] px-2 py-1 font-mono text-[8px] text-slate-400"><option value="">Local analytics only</option>{models.map((m,n)=><option key={`${m.provider}-${m.model}-${n}`} value={`${m.provider} / ${m.model}`}>{m.provider} / {m.model}</option>)}</select></details>
            </article>;
          })}
        </div>

        <div className="grid gap-3 xl:grid-cols-[minmax(0,1.7fr)_minmax(310px,.82fr)]">
          <section className="overflow-hidden rounded-xl border border-slate-800 bg-[#0a111a]">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-4 py-2.5">
              <div className="flex items-center gap-2"><CircleDot className="h-4 w-4 text-cyan-300"/><span className="font-mono text-xs font-semibold tracking-widest text-slate-200">PRIMARY MARKET FEED</span><span className="rounded border border-slate-700 px-1.5 py-0.5 font-mono text-[9px] text-slate-500">DERIV SMARTCHART</span></div>
              <label className="relative flex items-center"><select value={symbol?.underlying_symbol || ''} onChange={e => onSymbolChange(e.target.value)} className="h-8 max-w-56 appearance-none rounded-md border border-slate-700 bg-[#0d1823] pl-3 pr-8 font-mono text-xs text-slate-200 outline-none focus:border-cyan-400/50">{symbols.map(s => <option key={s.underlying_symbol} value={s.underlying_symbol}>{getSymbolDisplayName(s.underlying_symbol)}</option>)}</select><ChevronDown className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-slate-400"/></label>
            </div>
            <div className="h-[190px] bg-[#080e15] sm:h-[240px]">{chart}</div>
            <div className="grid grid-cols-4 divide-x divide-slate-800 border-t border-slate-800">
              <MiniStat label="WINDOW UP" value={analytics.ups} icon={<ArrowUpRight className="h-3 w-3 text-emerald-400"/>}/><MiniStat label="WINDOW DOWN" value={analytics.downs} icon={<ArrowDownRight className="h-3 w-3 text-rose-400"/>}/><MiniStat label="GROWTH RATE" value={`${(growthRate * 100).toFixed(0)}%`} icon={<Sparkles className="h-3 w-3 text-amber-300"/>}/><MiniStat label="MAX TICKS" value={proposal?.maxTicks || '—'} icon={<Activity className="h-3 w-3 text-cyan-300"/>}/>
            </div>
          </section>

          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-1">
            <section className="rounded-xl border border-slate-800 bg-[#0a111a] p-4">
              <div className="mb-3 flex items-center justify-between"><div className="flex items-center gap-2"><Cpu className="h-4 w-4 text-violet-300"/><h2 className="font-mono text-xs font-semibold tracking-widest text-slate-200">CONTRACT GEOMETRY</h2></div><span className="font-mono text-[9px] text-slate-500">LIVE QUOTE</span></div>
              <div className="space-y-2 font-mono text-[11px]">
                <DataRow label="Spot" value={fmt(spot,5)}/><DataRow label="Upper barrier" value={proposal?.highBarrier || '—'} tone="text-rose-300"/><DataRow label="Lower barrier" value={proposal?.lowBarrier || '—'} tone="text-emerald-300"/><DataRow label="High-side gap" value={fmt(highGap,5)}/><DataRow label="Low-side gap" value={fmt(lowGap,5)}/><DataRow label="Quoted range" value={proposal?.barrierPercentage || '—'}/>
              </div>
              <div className={`mt-3 rounded-lg border px-3 py-2 font-mono text-[10px] leading-relaxed ${proposal?.hasCrossedBarrier || barrierNear ? 'border-rose-400/25 bg-rose-400/[.05] text-rose-200' : spikeFlag ? 'border-orange-400/25 bg-orange-400/[.05] text-orange-200' : 'border-amber-400/15 bg-amber-400/[.04] text-amber-100/70'}`}><AlertTriangle className="mr-1.5 inline h-3 w-3 text-amber-300"/>{proposal?.hasCrossedBarrier ? 'BARRIER CROSSED · contract risk is elevated; inspect and decide manually.' : barrierNear ? 'NEAR-BARRIER ALERT · spot is within 10 pip increments of a barrier; inspect and decide manually.' : spikeFlag ? 'RECENT OUTLIER · the move is retrospective, not predictive; pause for human review.' : 'A barrier touch/cross can end the contract with the stake lost. Distance is descriptive, not a safety guarantee.'}</div>
            </section>
            <section className="rounded-xl border border-slate-800 bg-[#0a111a] p-4">
              <div className="mb-3 flex items-center justify-between"><div className="flex items-center gap-2"><Activity className="h-4 w-4 text-orange-300"/><h2 className="font-mono text-xs font-semibold tracking-widest text-slate-200">TICK LAB / ANOMALIES</h2></div><span className="font-mono text-[9px] text-slate-500">LAST 100 TICKS</span></div>
              <div className="flex h-12 items-end gap-1">{analytics.freq.map((n,i)=><div key={i} className="group relative flex-1 rounded-t bg-cyan-400/40" style={{height:`${Math.max(4,n/Math.max(1,...analytics.freq)*100)}%`}} title={`${i}: ${n}`}/>)}</div>
              <div className="mt-1 flex justify-between font-mono text-[8px] text-slate-500">{analytics.freq.map((_,i)=><span key={i}>{i}</span>)}</div>
              <div className="mt-3 grid grid-cols-2 gap-2"><TinyBox label="UP / DOWN" value={`${analytics.ups} / ${analytics.downs}`}/><TinyBox label="MOVE RATIO" value={analytics.spikeRatio === null ? '—' : `${fmt(analytics.spikeRatio,1)}×`}/></div>
              <div className={`mt-3 rounded-lg border px-3 py-2 font-mono text-[10px] ${spikeFlag ? 'border-orange-400/25 bg-orange-400/[.05] text-orange-200' : 'border-slate-800 bg-slate-900/50 text-slate-400'}`}>{analytics.data.length < 30 ? 'Collecting ticks; no anomaly verdict until the sample is adequate.' : spikeFlag ? 'RETROSPECTIVE OUTLIER FLAG · pause for human review; not predictive.' : 'No outlier above the 3× recent-average threshold in this window.'}</div>
            </section>
          </div>
        </div>

        <div className="grid gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(280px,.75fr)]">
          <section className="relative overflow-hidden rounded-xl border border-cyan-400/15 bg-[#08111b] p-4"><div className="mb-3 flex flex-wrap items-center justify-between gap-2"><div className="flex items-center gap-2"><div className="flex h-7 w-7 items-center justify-center rounded-full border border-cyan-400/25 bg-cyan-400/10"><BrainCircuit className="h-3.5 w-3.5 text-cyan-300"/></div><h2 className="font-mono text-xs font-bold tracking-[.16em] text-slate-100">INTER-AGENT TELEMETRY</h2></div><span className="font-mono text-[9px] text-slate-500">SPECIALIST REPORTS FLOW TO MASTER AFTER A LIVE MODEL REPLY</span></div>
            <div className="relative grid grid-cols-[repeat(7,minmax(28px,1fr))] items-center gap-2 overflow-hidden rounded-lg border border-slate-800 bg-[#070d13] px-3 py-3">{agentSpecs.map((a,i)=>{const Icon=a.icon;return <div className="relative flex flex-col items-center gap-1.5" key={a.id}><div className={`telemetry-node grid h-8 w-8 place-items-center rounded-full border border-slate-700 bg-slate-900 ${a.color}`} style={{animationDelay:`${i*170}ms`}}><Icon className="h-3.5 w-3.5"/></div><span className="max-w-full truncate font-mono text-[7px] text-slate-500">{a.title.split(' ')[0]}</span>{i<agentSpecs.length-1&&<span className="telemetry-link absolute left-[calc(100%+2px)] top-4 h-px w-[calc(100%-2px)] bg-cyan-400/15"/>}</div>})}{transferPacket ? <div key={transferPacket.id} className="telemetry-packet absolute top-[26px] h-1.5 w-1.5 rounded-full bg-cyan-300 shadow-[0_0_10px_#67e8f9]" style={{left:`${4 + Math.max(0,agentSpecs.findIndex(a=>a.id===transferPacket.from))*15}%`}} title="Live model reply routed to Master desk"/> : null}</div>
            <div className="mt-2 max-h-32 space-y-1 overflow-y-auto pr-1">{events.length ? events.map(e=><div key={e.id} className="flex gap-2 border-b border-slate-900 py-1 font-mono text-[9px]"><span className="shrink-0 text-slate-600">{e.time}</span><span className="shrink-0 text-cyan-300">{e.agent}</span><span className="text-slate-400">{e.message}</span></div>) : <p className="py-2 font-mono text-[10px] text-slate-600">Waiting for the first market update…</p>}</div>
          </section>
          <section className="rounded-xl border border-slate-800 bg-[#0a111a] p-4"><div className="mb-3 flex items-center gap-2"><LockKeyhole className="h-4 w-4 text-amber-300"/><h2 className="font-mono text-xs font-bold tracking-[.15em] text-slate-200">MANUAL EXECUTION CONSOLE</h2></div>
            <div className="mb-3 rounded-lg border border-rose-400/20 bg-rose-400/[.04] p-2.5 font-mono text-[9px] leading-relaxed text-rose-200/80">AGENTS CANNOT BUY, SELL OR CLOSE. Review the live quote and risk yourself. An Accumulator can lose the full stake at a barrier.</div>
            <label className="mb-3 block"><span className="mb-1 block font-mono text-[9px] uppercase tracking-widest text-slate-500">Stake · USD</span><Input type="number" min="0.35" step="0.01" value={stake} onChange={e=>onStakeChange(e.target.value)} onKeyDown={e=>{if(['e','E','+','-'].includes(e.key))e.preventDefault();}} className="h-10 border-slate-700 bg-[#080e15] font-mono text-slate-100"/></label>
            <div className="mb-3 grid grid-cols-2 gap-2"><TinyBox label="GROWTH RATE · QUOTED" value={`${(growthRate*100).toFixed(0)}%`}/><TinyBox label="MAX PAYOUT · QUOTE" value={proposal ? `${fmt(proposal.maxPayout,2)} USD` : '—'}/></div>
            {!authenticated ? <p className="mb-2 font-mono text-[9px] text-amber-200/70">Sign in to Deriv before manual trade actions.</p> : null}
            {!activePosition ? <Button disabled={!connected||!proposal||buying||!authenticated} onClick={onBuy} className="h-10 w-full border border-emerald-300/25 bg-emerald-500/15 font-mono text-xs tracking-widest text-emerald-200 hover:bg-emerald-500/25">{buying?'SUBMITTING…':'REVIEW & BUY MANUALLY'}</Button> : <Button disabled={!connected||closing||!activePosition.is_valid_to_sell} onClick={closePosition} variant="outline" className="h-10 w-full border-rose-300/25 bg-rose-500/10 font-mono text-xs tracking-widest text-rose-200 hover:bg-rose-500/20">{closing?'CLOSING…':'REVIEW & CLOSE MANUALLY'}</Button>}
            <p className="mt-2 font-mono text-[8px] text-slate-600">No unattended execution · no autonomous growth adjustment · no safety guarantee</p>
          </section>
        </div>

        {error ? <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-3 font-mono text-xs text-rose-200">{error}</div> : null}
        {loading ? <div className="font-mono text-[10px] text-slate-500">Initializing Deriv market stream…</div> : null}
        <div className="flex flex-wrap items-center justify-between gap-2 px-1 pb-2 font-mono text-[8px] uppercase tracking-widest text-slate-600"><span>MACX · ANALYSIS WORKSTATION · {marketName}</span><span>Indicators are descriptive · no prediction or outcome is guaranteed</span></div>
      </div>

      {settingsOpen && <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm" onMouseDown={e=>{if(e.target===e.currentTarget)setSettingsOpen(false)}}>
        <section role="dialog" aria-modal="true" aria-labelledby="model-settings-title" className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl border border-cyan-300/20 bg-[#0a111a] p-5 shadow-[0_0_70px_rgba(34,211,238,.08)]">
          <div className="flex items-start justify-between"><div><div className="flex items-center gap-2"><Sparkles className="h-4 w-4 text-cyan-300"/><h2 id="model-settings-title" className="font-mono text-sm font-bold tracking-widest text-slate-100">MODEL ROUTING / KEYS</h2></div><p className="mt-1 font-mono text-[10px] text-slate-500">Add a provider model, then assign it per specialist.</p></div><Button size="icon" variant="ghost" onClick={()=>setSettingsOpen(false)} aria-label="Close settings" className="text-slate-400 hover:bg-slate-800"><X className="h-4 w-4"/></Button></div>
          <div className="mt-4 rounded-lg border border-amber-400/20 bg-amber-400/[.04] p-3 font-mono text-[10px] leading-relaxed text-amber-100/75"><LockKeyhole className="mr-1.5 inline h-3 w-3"/>Keys stay in this tab's sessionStorage and are sent to this app's same-origin proxy only when you click Run AI Analysis. The proxy forwards them to the selected provider and does not persist them. Browser scripts and your hosting infrastructure can handle request data; use restricted provider keys. Each explicit call may use quota or incur provider charges. Live external calls are currently supported for Groq and Google Gemini.</div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2"><label className="block"><span className="mb-1 block font-mono text-[9px] uppercase tracking-widest text-slate-500">Provider</span><select value={provider} onChange={e=>setProvider(e.target.value)} className="h-10 w-full rounded-md border border-slate-700 bg-[#080e15] px-3 font-mono text-xs text-slate-200">{providers.map(p=><option key={p}>{p}</option>)}</select></label><label className="block"><span className="mb-1 block font-mono text-[9px] uppercase tracking-widest text-slate-500">Model ID</span><Input value={modelName} onChange={e=>setModelName(e.target.value)} placeholder={provider==='Groq'?'e.g. llama-3.3-70b-versatile':'e.g. gemini-2.5-flash'} className="h-10 border-slate-700 bg-[#080e15] font-mono text-xs text-slate-100"/></label><label className="block sm:col-span-2"><span className="mb-1 block font-mono text-[9px] uppercase tracking-widest text-slate-500">API key</span><Input type="password" autoComplete="new-password" value={apiKey} onChange={e=>setApiKey(e.target.value)} placeholder="Paste provider API key" className="h-10 border-slate-700 bg-[#080e15] font-mono text-xs text-slate-100"/></label></div>
          <div className="mt-3 flex justify-end"><Button disabled={!modelName.trim()||!apiKey.trim()} onClick={addModel} className="bg-cyan-500/20 text-cyan-100 hover:bg-cyan-500/30"><Check className="mr-2 h-4 w-4"/>Add model</Button></div>
          <div className="mt-5 border-t border-slate-800 pt-4"><div className="mb-2 font-mono text-[10px] uppercase tracking-widest text-slate-400">Saved in this tab</div>{models.length===0?<p className="font-mono text-[10px] text-slate-600">No providers added.</p>:<div className="space-y-2">{models.map((m,i)=><div key={`${m.provider}-${m.model}-${i}`} className="flex items-center justify-between gap-3 rounded-lg border border-slate-800 bg-[#080e15] px-3 py-2"><div className="min-w-0"><div className="truncate text-xs text-slate-200">{m.provider} · {m.model}</div><div className="font-mono text-[9px] text-slate-600">KEY {m.key.slice(0,3)}••••••••</div></div><Button variant="ghost" size="sm" onClick={()=>saveModels(models.filter((_,j)=>j!==i))} className="text-rose-300 hover:bg-rose-500/10">Remove</Button></div>)}</div>}</div>
          <div className="mt-4 rounded-lg border border-slate-800 bg-[#080e15] p-3"><div className="mb-2 font-mono text-[9px] uppercase tracking-widest text-slate-500">Agent task instructions</div><div className="grid gap-2 sm:grid-cols-2">{agentSpecs.map(a=><div key={a.id} className="text-[10px]"><span className="text-cyan-200">{a.title}</span><p className="mt-0.5 leading-relaxed text-slate-500">{a.task}</p></div>)}</div></div>
          <div className="mt-4 flex justify-end"><Button variant="outline" onClick={()=>setSettingsOpen(false)} className="border-slate-700 text-slate-300">Done</Button></div>
        </section>
      </div>}
    </div>
  );
}

function Metric({ label, value, suffix, tone }: { label: string; value: string; suffix: string; tone: string }) {
  const colors: Record<string,string> = { cyan:'text-cyan-200', white:'text-slate-100', violet:'text-violet-200', blue:'text-blue-200', red:'text-rose-300', amber:'text-amber-200', green:'text-emerald-200' };
  return <div className="min-w-0 rounded-lg border border-slate-800 bg-[#0a111a] px-3 py-2.5"><div className="truncate font-mono text-[8px] tracking-widest text-slate-500">{label}</div><div className={`mt-1 truncate font-mono text-sm font-bold ${colors[tone]||colors.white}`}>{value}</div><div className="truncate font-mono text-[8px] text-slate-600">{suffix}</div></div>;
}
function MiniStat({label,value,icon}:{label:string;value:string|number;icon:ReactNode}){return <div className="flex items-center justify-between gap-1 px-3 py-2"><span className="flex items-center gap-1 font-mono text-[8px] text-slate-500">{icon}{label}</span><span className="font-mono text-[10px] text-slate-200">{value}</span></div>}
function DataRow({label,value,tone='text-slate-200'}:{label:string;value:string;tone?:string}){return <div className="flex justify-between gap-3 border-b border-slate-800/60 pb-1"><span className="text-slate-500">{label}</span><span className={tone}>{value}</span></div>}
function TinyBox({label,value}:{label:string;value:string|number}){return <div className="rounded-md border border-slate-800 bg-[#080e15] px-2.5 py-2"><div className="font-mono text-[8px] text-slate-600">{label}</div><div className="mt-0.5 truncate font-mono text-[11px] text-slate-200">{value}</div></div>}
