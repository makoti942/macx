'use client';

import { useState, useEffect, useRef, useCallback, useSyncExternalStore } from 'react';
import { DerivWS } from '../ws';

export interface UseDerivWSOptions {
  /**
   * Optional WebSocket URL. When omitted, connects to the public WS.
   * Pass an authenticated OTP URL to upgrade to an authenticated session.
   */
  url?: string;
  /**
   * Optional account ID. When this changes while authenticated, forces a full
   * reconnect so the new account's session is established. This distinguishes
   * an account switch (must reconnect) from an OTP refresh (keep alive).
   */
  accountId?: string;
  /**
   * Resolve a fresh authenticated URL before each reconnect attempt. Required
   * for Deriv OTP URLs, which are single-use and expire quickly.
   */
  refreshUrl?: () => Promise<string | undefined>;
}

interface UseDerivWSReturn {
  ws: DerivWS | null;
  isConnected: boolean;
  isExhausted: boolean;
  error: string | null;
}

/**
 * Hook to manage a DerivWS connection. Authenticated tabs get a visibility
 * recovery path as browsers can suspend WebSockets while backgrounded: when the
 * user returns, promptly obtain a fresh single-use OTP and reconnect if needed.
 */
export function useDerivWS(options?: UseDerivWSOptions): UseDerivWSReturn {
  const { url, accountId, refreshUrl } = options ?? {};

  const wsRef = useRef<DerivWS | null>(null);
  const listenersRef = useRef(new Set<() => void>());
  const [isConnected, setIsConnected] = useState(false);
  const [isExhausted, setIsExhausted] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const subscribe = useCallback((listener: () => void) => {
    listenersRef.current.add(listener);
    return () => { listenersRef.current.delete(listener); };
  }, []);

  const getSnapshot = useCallback(() => wsRef.current, []);

  // Full reconnect key: changes when auth type changes OR when the account switches.
  // Stays stable when only the OTP URL string is refreshed for the same account.
  const isAuthenticated = url !== undefined;
  const reconnectKey = isAuthenticated ? `auth:${accountId ?? 'unknown'}` : 'public';

  useEffect(() => {
    let disposed = false;

    const instance = new DerivWS(url, refreshUrl);
    wsRef.current = instance;
    listenersRef.current.forEach((listener) => listener());

    const unsubscribeState = instance.onConnectionStateChange((connected) => {
      if (!disposed) {
        setIsConnected(connected);
        if (connected) setError(null);
      }
    });

    const unsubscribeExhausted = instance.onReconnectExhausted(() => {
      if (!disposed) setIsExhausted(true);
    });

    instance.connect().catch((err) => {
      if (!disposed) setError(err instanceof Error ? err.message : 'Connection failed');
    });

    const listeners = listenersRef.current;
    return () => {
      disposed = true;
      setIsConnected(false);
      setIsExhausted(false);
      unsubscribeState();
      unsubscribeExhausted();
      instance.disconnect();
      wsRef.current = null;
      listeners.forEach((listener) => listener());
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconnectKey]);

  // Keep the resolver current without recreating the socket.
  useEffect(() => {
    wsRef.current?.setUrlResolver(refreshUrl ?? null);
  }, [refreshUrl]);

  // When the OTP URL changes for the same account, update the live instance.
  useEffect(() => {
    const instance = wsRef.current;
    if (!url || !instance) return;
    instance.updateUrl(url);
    setIsExhausted(false);
    if (!instance.isConnected && !instance.isConnectingNow) instance.reconnectNow();
  }, [url]);

  // Browsers may freeze timers and close idle sockets in background tabs. On
  // visibility return, refresh the OTP even if the hidden duration was short,
  // but preserve a healthy connection without forcing a socket replacement.
  useEffect(() => {
    if (!isAuthenticated || !refreshUrl) return;
    let disposed = false;
    let refreshing = false;

    const recoverVisibleSocket = async () => {
      if (disposed || refreshing || document.visibilityState !== 'visible') return;
      const instance = wsRef.current;
      if (!instance) return;
      if (instance.isConnected && !isExhausted) return;

      refreshing = true;
      try {
        const freshUrl = await refreshUrl();
        if (disposed || !freshUrl) return;
        instance.updateUrl(freshUrl);
        setIsExhausted(false);
        if (!instance.isConnected && !instance.isConnectingNow) instance.reconnectNow();
        setError(null);
      } catch (err) {
        if (!disposed) setError(err instanceof Error ? err.message : 'Could not refresh the Deriv session. Retrying…');
      } finally {
        refreshing = false;
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') void recoverVisibleSocket();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    const retryTimer = window.setInterval(() => {
      if (!wsRef.current?.isConnected) void recoverVisibleSocket();
    }, 15_000);
    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.clearInterval(retryTimer);
    };
  }, [isAuthenticated, refreshUrl, isExhausted]);

  const ws = useSyncExternalStore(subscribe, getSnapshot, () => null);

  return { ws, isConnected, isExhausted, error };
}
