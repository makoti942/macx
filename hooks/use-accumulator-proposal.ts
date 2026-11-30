'use client';

import { useState, useEffect, useRef } from 'react';
import { isDerivApiError } from '@deriv/core';
import type { DerivWS, ProposalInfo } from '@deriv/core';

export interface AccumulatorProposalParams {
  symbol: string;
  amount: number;
  growthRate: number;
  currency: string;
  /** Optional take-profit limit in account currency. */
  takeProfit?: number;
}

interface AccumulatorProposalResponse {
  proposal?: {
    id: string;
    ask_price: number;
    payout: number;
    longcode: string;
    spot: number;
    spot_time: number;
    date_start: number;
    validation_params?: {
      stake?: { min: string };
      payout?: { max: string };
      max_ticks?: number;
    };
    contract_details?: {
      barrier_spot_distance: string;
      high_barrier: string;
      last_tick_epoch: number;
      low_barrier: string;
      maximum_payout: number;
      maximum_ticks: number;
      tick_size_barrier: number;
      tick_size_barrier_percentage: string;
    };
  };
  subscription?: {
    id: string;
  };
}

export interface AccumulatorProposalInfo extends ProposalInfo {
  /** Maximum payout for the accumulator contract. */
  maxPayout: number;
  /** Maximum ticks the accumulator can run. */
  maxTicks: number;
  /** Raw API barrier distance percentage, e.g. "0.04048%"; empty when absent. */
  barrierPercentage: string;
  /** High barrier value (absolute). */
  highBarrier: string;
  /** Low barrier value (absolute). */
  lowBarrier: string;
  /** Barrier distance from spot price (absolute number as string). */
  barrierSpotDistance: string;
  /** Whether the current tick has crossed the displayed barriers. */
  hasCrossedBarrier: boolean;
}

interface UseAccumulatorProposalReturn {
  proposal: AccumulatorProposalInfo | null;
}

/**
 * Custom proposal hook for accumulator contracts.
 *
 * The core `useProposal` doesn't support accumulator-specific fields like
 * `growth_rate` and `limit_order.take_profit`. This hook subscribes directly
 * to the WebSocket with the correct accumulator proposal payload.
 */
export function useAccumulatorProposal(
  ws: DerivWS | null,
  isConnected: boolean,
  params: AccumulatorProposalParams | null
): UseAccumulatorProposalReturn {
  const [proposal, setProposal] = useState<AccumulatorProposalInfo | null>(null);
  const unsubRef = useRef<(() => Promise<void>) | null>(null);
  // Track previous barriers for delayed display — barriers shown on chart are
  // one tick behind.
  const prevBarriersRef = useRef<{ high: string; low: string } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const previousUnsub = unsubRef.current;
    unsubRef.current = null;

    const start = async () => {
      // The API warns that re-subscribing before the forget is acknowledged
      // returns AlreadySubscribed, which used to silently kill the quote.
      if (previousUnsub) {
        try { await previousUnsub(); } catch { /* Stream may already be gone. */ }
      }
      if (cancelled) return;

      if (!ws || !isConnected || !params || params.amount <= 0) {
        setProposal(null);
        return;
      }

      setProposal(null);

      const payload: Record<string, unknown> = {
        proposal: 1,
        amount: params.amount,
        basis: 'stake',
        contract_type: 'ACCU',
        currency: params.currency,
        underlying_symbol: params.symbol,
        growth_rate: params.growthRate,
      };

      if (params.takeProfit && params.takeProfit > 0) {
        payload.limit_order = { take_profit: params.takeProfit };
      }

      const socket = ws;
      const handler = (data: Record<string, unknown>) => {
        if (cancelled) return;
        const resp = data as unknown as AccumulatorProposalResponse;
        if (!resp.proposal) return;
        const p = resp.proposal;
        const details = p.contract_details;
        const newHigh = details?.high_barrier ?? '';
        const newLow = details?.low_barrier ?? '';

        // Delayed barrier display: show the PREVIOUS tick's barriers on the chart
        // The first time barriers arrive, show them immediately.
        const displayedHigh = prevBarriersRef.current?.high ?? newHigh;
        const displayedLow = prevBarriersRef.current?.low ?? newLow;
        prevBarriersRef.current = { high: newHigh, low: newLow };

        const spot = p.spot;
        const highNum = parseFloat(displayedHigh);
        const lowNum = parseFloat(displayedLow);
        const hasCrossedBarrier =
          !isNaN(spot) && !isNaN(highNum) && !isNaN(lowNum) &&
          (spot >= highNum || spot <= lowNum);

        setProposal({
          id: p.id,
          askPrice: p.ask_price,
          payout: p.payout,
          longcode: p.longcode,
          minStake: parseFloat(p.validation_params?.stake?.min ?? '0'),
          maxPayout: details?.maximum_payout ?? parseFloat(p.validation_params?.payout?.max ?? '0'),
          maxTicks: details?.maximum_ticks ?? (p.validation_params?.max_ticks ?? 0),
          barrierPercentage: details?.tick_size_barrier_percentage ?? '',
          highBarrier: displayedHigh,
          lowBarrier: displayedLow,
          barrierSpotDistance: details?.barrier_spot_distance ?? '',
          hasCrossedBarrier,
        });
      };

      const subscribe = async (attempt: number): Promise<void> => {
        try {
          const sub = await socket.subscribe(payload, handler);
          if (cancelled) {
            try { await sub.unsubscribe(); } catch { /* ignore */ }
            return;
          }
          unsubRef.current = sub.unsubscribe;
        } catch (err) {
          if (cancelled) return;
          if (isDerivApiError(err) && err.code === 'AlreadySubscribed' && attempt === 0) {
            await new Promise(resolve => setTimeout(resolve, 250));
            await subscribe(1);
          }
          // Keep the last valid quote instead of blanking the UI on a stream error.
        }
      };
      await subscribe(0);
    };

    void start();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ws, isConnected, params?.symbol, params?.amount, params?.growthRate, params?.currency, params?.takeProfit]);

  return { proposal };
}
