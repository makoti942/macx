'use client';

import { useEffect, useRef, useState, useCallback } from 'react';
import { isDerivApiError } from '@deriv/core';
import type { DerivWS } from '@deriv/core';
import { useAppTranslations } from '@/components/custom/i18n-provider';

interface SellResponse {
  sell: {
    contract_id: number;
    reference_id: number;
    sold_for: number;
    balance_after: number;
    transaction_id: number;
  };
}

export interface UseSellContractReturn {
  sellContract: (contractId: number, bidPrice: string) => Promise<boolean>;
  sellingId: number | null;
  sellError: string | null;
  clearSellError: () => void;
}

const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 15_000;
const SETTLED_CONTRACT = /already sold|already settled|contract (?:has )?(?:expired|settled|closed)|not found|invalid contract/i;

function wait(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function useSellContract(
  ws: DerivWS | null,
  isConnected: boolean
): UseSellContractReturn {
  const { localize } = useAppTranslations();
  const [sellingId, setSellingId] = useState<number | null>(null);
  const [sellError, setSellError] = useState<string | null>(null);
  const sellingRef = useRef(false);
  const activeWsRef = useRef(ws);
  const connectedRef = useRef(isConnected);
  activeWsRef.current = ws;
  connectedRef.current = isConnected;

  const clearSellError = useCallback(() => setSellError(null), []);

  const sellContract = useCallback(
    async (contractId: number, bidPrice: string): Promise<boolean> => {
      if (!ws || !ws.isConnected || sellingRef.current) return false;
      sellingRef.current = true;
      setSellingId(contractId);
      setSellError(null);

      let attempt = 0;
      try {
        // Retry transient API/socket failures until Deriv confirms the sale or
        // reports that the contract is already settled/invalid. Reuse the same
        // DerivWS instance across reconnects; pause while that socket is offline.
        while (activeWsRef.current === ws) {
          if (!ws.isConnected) {
            await wait(500);
            continue;
          }
          try {
            await ws.send<SellResponse>({ sell: contractId, price: bidPrice });
            return true;
          } catch (err) {
            const message = err instanceof Error && err.message.trim()
              ? err.message
              : localize('Sell failed. Please try again.');
            const terminal = SETTLED_CONTRACT.test(message) ||
              (isDerivApiError(err) && /ContractNotFound|InvalidContractId|AlreadySold|ContractExpired|ContractSettled/i.test(err.code));
            if (terminal) {
              setSellError(message);
              return false;
            }
            attempt += 1;
            // Exponential backoff capped at 15s; keep the sell UI visibly busy
            // so the user knows this position is still being managed.
            await wait(Math.min(RETRY_BASE_MS * (2 ** Math.min(attempt - 1, 4)), RETRY_MAX_MS));
          }
        }
        return false;
      } finally {
        sellingRef.current = false;
        setSellingId(null);
      }
    },
    [ws, localize]
  );

  return { sellContract, sellingId, sellError, clearSellError };
}
