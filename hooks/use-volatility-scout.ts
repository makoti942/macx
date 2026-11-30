'use client';

import { useEffect, useRef, useState } from 'react';
import type { DerivWS, ActiveSymbol } from '@deriv/core';

const SCOUT_INTERVAL_MS = 30_000;
const SCOUT_TICK_COUNT = 40;
const MAX_CANDIDATES = 8;
/** A candidate must beat the active market by this factor to justify a switch. */
const SWITCH_ADVANTAGE = 1.35;
const SWITCH_COOLDOWN_MS = 60_000;
/** Ignore outliers: a market spiking far above the median, or a dead market. */
const SPIKE_MULTIPLE = 4;
const DEAD_MULTIPLE = 0.25;

export interface MarketScoutStatus {
  lastScanAt: number | null;
  best: { symbol: string; volPercent: number } | null;
  activeVolPercent: number | null;
}

export const EMPTY_SCOUT_STATUS: MarketScoutStatus = {
  lastScanAt: null,
  best: null,
  activeVolPercent: null,
};

function realizedVolPercent(prices: number[]): number | null {
  if (prices.length < 12) return null;
  const returns: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    const base = Math.abs(prices[i - 1]) || 1e-12;
    returns.push((prices[i] - prices[i - 1]) / base);
  }
  const mean = returns.reduce((sum, value) => sum + value, 0) / returns.length;
  const variance = returns.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(returns.length - 1, 1);
  const vol = Math.sqrt(variance) * 100;
  return Number.isFinite(vol) ? vol : null;
}

interface UseVolatilityScoutParams {
  ws: DerivWS | null;
  isConnected: boolean;
  enabled: boolean;
  activeSymbol: ActiveSymbol | null;
  symbols: ActiveSymbol[];
  canSwitch: () => boolean;
  onSwitch: (symbol: string) => void;
}

/**
 * Periodically samples the last 40 ticks of the accumulator-supported markets
 * and reports which one currently has the strongest tradable movement. The
 * caller decides when to switch; this hook never switches on its own while a
 * contract is open.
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
    if (!enabled || !ws || !isConnected || symbols.length < 2) return;
    let disposed = false;
    let timer: number | undefined;

    const scan = async () => {
      if (disposed || !wsRef.current) return;
      const activeCode = activeSymbolRef.current?.underlying_symbol;
      const others = symbols
        .filter(symbol => symbol.underlying_symbol !== activeCode)
        .slice(0, MAX_CANDIDATES);
      const list = activeSymbolRef.current ? [activeSymbolRef.current, ...others] : others;

      const results: { symbol: string; vol: number }[] = [];
      for (const symbol of list) {
        if (disposed || !wsRef.current) return;
        try {
          const response = await wsRef.current.send<{ history?: { prices?: number[] } }>({
            ticks_history: symbol.underlying_symbol,
            count: SCOUT_TICK_COUNT,
            end: 'latest',
            style: 'ticks',
          });
          const prices = response.history?.prices ?? [];
          const vol = realizedVolPercent(prices);
          if (vol !== null) results.push({ symbol: symbol.underlying_symbol, vol });
        } catch {
          // One unavailable market must not abort the whole scan.
        }
      }
      if (disposed || results.length < 2) return;

      const activeVol = activeCode ? results.find(item => item.symbol === activeCode)?.vol ?? null : null;
      const sorted = results.map(item => item.vol).sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)] || 0;
      const tradable = results.filter(item => item.vol <= median * SPIKE_MULTIPLE && item.vol >= median * DEAD_MULTIPLE);
      if (!tradable.length) return;
      const best = tradable.reduce((winner, item) => (item.vol > winner.vol ? item : winner), tradable[0]);

      const nextStatus: MarketScoutStatus = {
        lastScanAt: Date.now(),
        best: { symbol: best.symbol, volPercent: best.vol },
        activeVolPercent: activeVol,
      };
      setStatus(nextStatus);

      if (!activeVol || best.symbol === activeCode || best.vol < activeVol * SWITCH_ADVANTAGE) return;
      if (!canSwitchRef.current()) return;
      if (Date.now() - lastSwitchRef.current < SWITCH_COOLDOWN_MS) return;
      lastSwitchRef.current = Date.now();
      onSwitchRef.current?.(best.symbol);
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
