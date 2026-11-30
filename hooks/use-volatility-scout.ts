'use client';

import { useEffect, useRef, useState } from 'react';
import type { DerivWS, ActiveSymbol } from '@deriv/core';

const SCOUT_INTERVAL_MS = 30_000;
// Longer samples help distinguish ordinary market movement from one-tick noise.
const SCOUT_TICK_COUNT = 200;
const MIN_SAMPLE_COUNT = 100;
const MAX_CONCURRENT_REQUESTS = 4;
/** A candidate must beat the active market by this factor to justify a switch. */
const SWITCH_ADVANTAGE = 1.35;
const SWITCH_COOLDOWN_MS = 60_000;
/** Ignore outliers: a market spiking far above the median, or a dead market. */
const SPIKE_MULTIPLE = 4;
const DEAD_MULTIPLE = 0.25;

export interface MarketScoutStatus {
  lastScanAt: number | null;
  best: { symbol: string; volPercent: number; sampleTicks: number; spikeFree: boolean } | null;
  activeVolPercent: number | null;
  cleanMarkets: number;
  marketsScanned: number;
}

export const EMPTY_SCOUT_STATUS: MarketScoutStatus = {
  lastScanAt: null,
  best: null,
  activeVolPercent: null,
  cleanMarkets: 0,
  marketsScanned: 0,
};

interface MarketSample {
  symbol: string;
  vol: number;
  sampleTicks: number;
  spikeFree: boolean;
}

function isVolatilitySymbol(symbol: string): boolean {
  // Standard and 1-second volatility indices. Restrict the scout to the market
  // family the user asked to compare, rather than silently ranking forex/etc.
  return /^(?:R_\d+|1HZ\d+V)$/.test(symbol);
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function analyzePrices(prices: number[]): { vol: number; spikeFree: boolean } | null {
  const cleanPrices = prices.filter(Number.isFinite);
  if (cleanPrices.length < MIN_SAMPLE_COUNT) return null;

  const returns: number[] = [];
  for (let i = 1; i < cleanPrices.length; i++) {
    const base = Math.abs(cleanPrices[i - 1]) || 1e-12;
    returns.push((cleanPrices[i] - cleanPrices[i - 1]) / base);
  }
  if (returns.length < MIN_SAMPLE_COUNT - 1) return null;

  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(returns.length - 1, 1);
  const vol = Math.sqrt(variance) * 100;
  if (!Number.isFinite(vol)) return null;

  // Flag historical outliers using a robust baseline from the earlier sample.
  // This is a risk filter, not a forecast that can guarantee avoiding future spikes.
  const baseline = returns.slice(0, -12).map(Math.abs);
  const center = median(baseline);
  const mad = median(baseline.map(value => Math.abs(value - center)));
  const robustScale = Math.max(mad * 1.4826, center * 0.25, 1e-12);
  const recentSpike = returns.slice(-12).some(value => Math.abs(value) > center + 6 * robustScale);
  return { vol, spikeFree: !recentSpike };
}

interface UseVolatilityScoutParams {
  ws: DerivWS | null;
  isConnected: boolean;
  /** When true, a clean, materially more active market may be selected between trades. */
  enabled: boolean;
  activeSymbol: ActiveSymbol | null;
  symbols: ActiveSymbol[];
  canSwitch: () => boolean;
  onSwitch: (symbol: string) => void;
}

/**
 * Continuously samples all accumulator-eligible volatility indices while the
 * workstation is connected, including before auto mode starts. It exposes the
 * best sufficiently sampled market with no detected recent outlier; selection
 * changes are still gated by the caller and only happen between auto trades.
 */
export function useVolatilityScout({
  ws,
  isConnected,
  enabled,
  activeSymbol,
  symbols,
  canSwitch,
  onSwitch,
}: UseVolatilityScoutParams): MarketScoutStatus {
  const [status, setStatus] = useState<MarketScoutStatus>(EMPTY_SCOUT_STATUS);
  const lastSwitchRef = useRef(0);

  const wsRef = useRef(ws);
  const activeSymbolRef = useRef(activeSymbol);
  const canSwitchRef = useRef(canSwitch);
  const onSwitchRef = useRef(onSwitch);
  wsRef.current = ws;
  activeSymbolRef.current = activeSymbol;
  canSwitchRef.current = canSwitch;
  onSwitchRef.current = onSwitch;

  useEffect(() => {
    // Scouting is deliberately independent of `enabled`: the dashboard can
    // warm up and display its recommendation before the user presses RUN.
    if (!ws || !isConnected) {
      setStatus(EMPTY_SCOUT_STATUS);
      return;
    }
    let disposed = false;
    let timer: number | undefined;

    const scan = async () => {
      const socket = wsRef.current;
      if (disposed || !socket) return;
      const candidates = symbols
        .map(item => item.underlying_symbol)
        .filter((symbol, index, all) => isVolatilitySymbol(symbol) && all.indexOf(symbol) === index);
      if (!candidates.length) {
        setStatus({ ...EMPTY_SCOUT_STATUS, lastScanAt: Date.now() });
        return;
      }

      const results: MarketSample[] = [];
      let cursor = 0;
      const worker = async () => {
        while (!disposed) {
          const index = cursor++;
          if (index >= candidates.length) return;
          const symbol = candidates[index];
          try {
            const response = await socket.send<{ history?: { prices?: number[] } }>({
              ticks_history: symbol,
              count: SCOUT_TICK_COUNT,
              end: 'latest',
              style: 'ticks',
            });
            const prices = response.history?.prices ?? [];
            const analysis = analyzePrices(prices);
            if (analysis) {
              results.push({ symbol, vol: analysis.vol, sampleTicks: prices.length, spikeFree: analysis.spikeFree });
            }
          } catch {
            // One unavailable market must not abort the rest of the scan.
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_REQUESTS, candidates.length) }, worker));
      if (disposed) return;

      const clean = results.filter(item => item.spikeFree && item.sampleTicks >= MIN_SAMPLE_COUNT);
      const rankedPool = clean.length ? clean : [];
      const volMedian = median(results.map(item => item.vol));
      // Do not chase anomalously active or nearly motionless markets. If the
      // clean pool is empty, publish no recommendation rather than relaxing the
      // historical-spike gate.
      const tradable = rankedPool.filter(item => item.vol <= volMedian * SPIKE_MULTIPLE && item.vol >= volMedian * DEAD_MULTIPLE);
      const best = tradable.reduce<MarketSample | null>((winner, item) => !winner || item.vol > winner.vol ? item : winner, null);
      const activeCode = activeSymbolRef.current?.underlying_symbol;
      const activeVol = results.find(item => item.symbol === activeCode)?.vol ?? null;

      setStatus({
        lastScanAt: Date.now(),
        best: best ? { symbol: best.symbol, volPercent: best.vol, sampleTicks: best.sampleTicks, spikeFree: best.spikeFree } : null,
        activeVolPercent: activeVol,
        cleanMarkets: clean.length,
        marketsScanned: candidates.length,
      });

      if (!enabled || !activeVol || !best || best.symbol === activeCode || best.vol < activeVol * SWITCH_ADVANTAGE) return;
      if (!canSwitchRef.current()) return;
      if (Date.now() - lastSwitchRef.current < SWITCH_COOLDOWN_MS) return;
      lastSwitchRef.current = Date.now();
      onSwitchRef.current(best.symbol);
    };

    void scan();
    timer = window.setInterval(() => { void scan(); }, SCOUT_INTERVAL_MS);
    return () => {
      disposed = true;
      if (timer !== undefined) window.clearInterval(timer);
    };
  }, [enabled, ws, isConnected, symbols]);

  return status;
}
