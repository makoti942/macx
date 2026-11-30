'use client';

import { useState, useMemo, useCallback, useRef } from 'react';
import { useBuy } from '@deriv/core';
import type {
  DerivWS,
  ActiveSymbol,
  Tick,
  BuyResult,
  ProposalInfo,
} from '@deriv/core';
import { useBaseTrading } from '@/hooks/use-base-trading';
import type { UseBaseTradingParams } from '@/hooks/use-base-trading';
import { useAccumulatorProposal } from './use-accumulator-proposal';
import type { AccumulatorProposalInfo, AccumulatorProposalParams } from './use-accumulator-proposal';
import type { AccumulatorContractInfo, GrowthRate, OpenPosition, ClosedPosition } from '../lib/types';

const CONTRACT_TYPES = ['ACCU'];

interface UseAccumulatorTradingReturn {
  ws: DerivWS | null;
  isConnected: boolean;
  isLoading: boolean;
  error: string | null;
  symbols: ActiveSymbol[];
  activeSymbol: ActiveSymbol | null;
  selectSymbol: (symbol: string) => void;
  currentTick: Tick | null;
  prices: number[];
  pipSize: number;
  growthRate: GrowthRate;
  setGrowthRate: (rate: GrowthRate) => void;
  growthRateOptions: { value: number }[];
  stake: string;
  setStake: (value: string) => void;
  takeProfit: string;
  setTakeProfit: (value: string) => void;
  proposal: AccumulatorProposalInfo | null;
  buyContract: () => Promise<void>;
  isBuying: boolean;
  buyResult: BuyResult | null;
  buyError: string | null;
  clearBuyResult: () => void;
  openPositions: OpenPosition[];
  closedPositions: ClosedPosition[];
  sellContract: (contractId: number, bidPrice: string) => Promise<void>;
  sellingId: number | null;
  sellError: string | null;
  clearSellError: () => void;
}

export type UseAccumulatorTradingParams = Pick<UseBaseTradingParams, 'ws' | 'isConnected' | 'isExhausted' | 'isAuthenticated' | 'onAuthWSFailed'>;

export function useAccumulatorTrading({ ws, isConnected, isExhausted, isAuthenticated, onAuthWSFailed }: UseAccumulatorTradingParams): UseAccumulatorTradingReturn {
  const {
    ws: tradingWs,
    isConnected: tradingIsConnected,
    isLoading,
    error,
    symbols,
    activeSymbol,
    selectSymbol,
    currentTick,
    prices,
    pipSize,
    contracts,
    openPositions,
    closedPositions,
    refreshOpenPositions,
    sellContract,
    sellingId,
    sellError,
    clearSellError,
  } = useBaseTrading({ ws, isConnected, isExhausted, isAuthenticated, onAuthWSFailed, contractTypes: CONTRACT_TYPES });

  const [growthRate, setGrowthRate] = useState<GrowthRate>(0.01);
  const [stake, setStake] = useState<string>('10');
  const [takeProfit, setTakeProfit] = useState<string>('');
  const buyingQuoteRef = useRef(false);

  // Extract growth_rate_range from the ACCU contract in contracts_for response
  const growthRateOptions = useMemo(() => {
    const accuContract = (contracts as unknown as AccumulatorContractInfo[]).find(
      (c) => c.contract_type === 'ACCU'
    );
    if (accuContract?.growth_rate_range?.length) {
      return accuContract.growth_rate_range.map((rate) => ({ value: rate }));
    }
    // Fallback defaults when contracts haven't loaded yet
    return [0.01, 0.02, 0.03, 0.04, 0.05].map((rate) => ({ value: rate }));
  }, [contracts]);

  const { buyContract: buyWithProposal, isBuying, buyResult, buyError, clearBuyResult } =
    useBuy(tradingWs, tradingIsConnected);

  const proposalParams: AccumulatorProposalParams | null = useMemo(() => {
    // Keep the quote subscription alive while buying: tearing it down forces a
    // forget/re-subscribe that can return AlreadySubscribed and kill quotes.
    if (!activeSymbol) return null;
    const stakeNum = parseFloat(stake);
    if (!stakeNum || stakeNum <= 0) return null;

    const params: AccumulatorProposalParams = {
      symbol: activeSymbol.underlying_symbol,
      amount: stakeNum,
      growthRate,
      currency: 'USD',
    };

    const tp = parseFloat(takeProfit);
    if (tp && tp > 0) {
      params.takeProfit = tp;
    }

    return params;
  }, [activeSymbol, stake, growthRate, takeProfit]);

  const { proposal } = useAccumulatorProposal(tradingWs, tradingIsConnected, proposalParams);

  const buyContract = useCallback(async () => {
    if (buyingQuoteRef.current || !tradingWs || !tradingIsConnected || !proposal || !proposalParams) return;
    buyingQuoteRef.current = true;
    try {
      // Streamed proposal ids are replaced on every tick and can be stale by
      // the time a click arrives. Request a fresh one-shot quote at execution
      // time; fall back to the streamed quote only if the refresh fails.
      let quote: ProposalInfo = proposal;
      try {
        const fresh = await tradingWs.send<{ proposal?: { id?: string; ask_price?: number } }>({
          proposal: 1,
          amount: proposalParams.amount,
          basis: 'stake',
          contract_type: 'ACCU',
          currency: proposalParams.currency,
          underlying_symbol: proposalParams.symbol,
          growth_rate: proposalParams.growthRate,
          ...(proposalParams.takeProfit ? { limit_order: { take_profit: proposalParams.takeProfit } } : {}),
        });
        const askPrice = fresh.proposal?.ask_price;
        if (typeof fresh.proposal?.id === 'string' && typeof askPrice === 'number' && Number.isFinite(askPrice)) {
          quote = { ...proposal, id: fresh.proposal.id, askPrice };
        }
      } catch {
        // Keep the streamed quote as a fallback.
      }

      const result = await buyWithProposal(quote);
      // Deriv normally streams the new contract, but a missed POC push used to
      // leave the UI on "Buy" with no way to sell. Fetch it explicitly.
      if (result) await refreshOpenPositions(result.contractId);
    } finally {
      buyingQuoteRef.current = false;
    }
  }, [tradingWs, tradingIsConnected, proposal, proposalParams, buyWithProposal, refreshOpenPositions]);

  return {
    ws: tradingWs,
    isConnected: tradingIsConnected,
    isLoading,
    error,
    symbols,
    activeSymbol,
    selectSymbol,
    currentTick,
    prices,
    pipSize,
    growthRate,
    setGrowthRate,
    growthRateOptions,
    stake,
    setStake,
    takeProfit,
    setTakeProfit,
    proposal,
    buyContract,
    isBuying,
    buyResult,
    buyError,
    clearBuyResult,
    openPositions,
    closedPositions,
    sellContract,
    sellingId,
    sellError,
    clearSellError,
  };
}
