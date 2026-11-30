'use client';

import { useState, useCallback, useRef } from 'react';
import type { DerivWS } from '../ws';
import type { ProposalInfo, BuyResponse, BuyResult } from '../types';

interface UseBuyReturn {
  buyContract: (proposal: ProposalInfo) => Promise<BuyResult | null>;
  isBuying: boolean;
  buyResult: BuyResult | null;
  buyError: string | null;
  clearBuyResult: () => void;
}

export function useBuy(
  ws: DerivWS | null,
  isConnected: boolean
): UseBuyReturn {
  const [isBuying, setIsBuying] = useState(false);
  const [buyResult, setBuyResult] = useState<BuyResult | null>(null);
  const [buyError, setBuyError] = useState<string | null>(null);
  // Synchronous guard: React state does not update fast enough to stop a
  // double-click from sending two buy requests on the same quote.
  const buyingRef = useRef(false);

  const clearBuyResult = useCallback(() => {
    setBuyResult(null);
    setBuyError(null);
  }, []);

  const buyContract = useCallback(async (proposal: ProposalInfo): Promise<BuyResult | null> => {
    if (!ws || !isConnected || buyingRef.current) return null;
    buyingRef.current = true;

    setIsBuying(true);
    setBuyError(null);
    setBuyResult(null);

    try {
      const response = await ws.send<BuyResponse>({
        buy: proposal.id,
        price: String(proposal.askPrice),
      });

      if (!response.buy) {
        setBuyError('Purchase failed — the broker did not confirm a contract.');
        return null;
      }

      const result: BuyResult = {
        contractId: response.buy.contract_id,
        buyPrice: response.buy.buy_price,
        payout: response.buy.payout,
        longcode: response.buy.longcode,
        balanceAfter: response.buy.balance_after,
      };
      setBuyResult(result);
      return result;
    } catch (err) {
      setBuyError(err instanceof Error && err.message.trim() ? err.message : 'Purchase failed. Please try again.');
      return null;
    } finally {
      buyingRef.current = false;
      setIsBuying(false);
    }
  }, [ws, isConnected]);

  return { buyContract, isBuying, buyResult, buyError, clearBuyResult };
}
