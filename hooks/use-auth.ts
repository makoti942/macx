'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import {
  initiateLogin,
  initiateSignUp,
  handleOAuthCallback,
  refreshAccessToken,
  fetchAccounts,
  getWebSocketOTP,
  logout as coreLogout,
  getStoredAuthInfo,
  getDerivAccounts,
  getActiveLoginId,
  storeDerivAccounts,
  setActiveLoginId,
  setAccountType,
  clearAllAuthData,
  cleanupUrl,
  parseReferralLink,
  parseLandingParams,
  resolveReferralViaProxy,
} from '@deriv/core';
import type { AuthInfo, DerivAccount, AuthState, AuthConfig } from '@deriv/core';
import { useAppTranslations } from '@/components/custom/i18n-provider';
import { readStoredLanguage } from '@/lib/i18n';

function getAuthConfig(lang?: string): AuthConfig {
  const config: AuthConfig = {
    clientId: process.env.NEXT_PUBLIC_DERIV_APP_ID ?? '',
    // Empty falls back to the origin so login returns to the host holding the CSRF/PKCE state (#249).
    redirectUri:
      process.env.NEXT_PUBLIC_DERIV_REDIRECT_URI ||
      (typeof window !== 'undefined' ? window.location.origin : ''),
  };

  // Prefer the live UI language; fall back to the namespaced storage key so
  // login/sign-up still forward `lang` if called outside the provider tree.
  const resolvedLang = lang ?? readStoredLanguage();
  if (resolvedLang) {
    config.lang = resolvedLang;
  }

  // Convert comma-separated scopes to space-separated (OAuth spec)
  const scopesEnv = process.env.NEXT_PUBLIC_DERIV_OAUTH_SCOPES ?? '';
  if (scopesEnv) {
    config.scopes = scopesEnv
      .split(',')
      .map(s => s.trim())
      .join(' ');
  }

  const referralLink = process.env.NEXT_PUBLIC_DERIV_REFERRAL_LINK ?? '';
  if (referralLink) {
    const referral = parseReferralLink(referralLink);
    if (referral) {
      config.affiliateToken = referral.affiliateToken;
      config.affiliateTokenParam = referral.affiliateTokenParam;
      config.utmCampaign = referral.utmCampaign;
      config.utmSource = referral.utmSource;
      config.utmMedium = referral.utmMedium;
    }
  }

  // Override with live per-click params from landing URL (e.g. Scaleo t= token).
  // These are present in window.location.search when the user arrives via an
  // affiliate link and haven't been removed yet (OAuth params aren't in the URL
  // at this point — they only appear after Deriv redirects back with ?code=).
  const landing = parseLandingParams();
  if (landing) {
    // Only override the token when the landing URL actually carries one (t=).
    // parseLandingParams returns a non-null result for any utm_* param, so an
    // unguarded write would clobber a valid env token with '' on generic
    // marketing links (e.g. ?utm_source=google with no t=).
    if (landing.affiliateToken) {
      config.affiliateToken = landing.affiliateToken;
      config.affiliateTokenParam = landing.affiliateTokenParam;
    }
    if (landing.utmSource) config.utmSource = landing.utmSource;
    if (landing.utmMedium) config.utmMedium = landing.utmMedium;
    if (landing.utmCampaign) config.utmCampaign = landing.utmCampaign;
  }

  return config;
}

// Start the Scaleo referral resolution ahead of a login/sign-up activation.
// The login prompt calls this when it opens, so by the time the user taps a
// CTA the lookup has settled and the click path goes straight to the PKCE
// build and navigation — the same synchronous shape as Trader's
// redirectToLogin, whose crypto-only double-tap window Trader accepts with no
// guard. Consumed (cleared) on use, so a login with no fresh prefetch — the
// header buttons — resolves its own exactly as before.
let pendingReferral: ReturnType<typeof resolveReferralViaProxy> | null = null;

export function prefetchAuthReferral(): void {
  const referralLink = process.env.NEXT_PUBLIC_DERIV_REFERRAL_LINK ?? '';
  if (!referralLink) return;
  pendingReferral = resolveReferralViaProxy(referralLink);
}

// Build the auth config and, if we don't already have an affiliate token (from
// a resolved/Format-3 referral link or live landing params), try to resolve a
// fresh per-user token via the app-builder BFF proxy. Strictly non-blocking:
// any failure leaves the config untouched so login/sign-up always proceeds.
async function getAuthConfigWithReferral(lang?: string): Promise<AuthConfig> {
  const config = getAuthConfig(lang);
  if (!config.affiliateToken) {
    try {
      const referralLink = process.env.NEXT_PUBLIC_DERIV_REFERRAL_LINK ?? '';
      const pending = pendingReferral ?? resolveReferralViaProxy(referralLink);
      pendingReferral = null;
      const resolved = await pending;
      if (resolved) {
        config.affiliateToken = resolved.affiliateToken;
        config.affiliateTokenParam = resolved.affiliateTokenParam;
        if (resolved.utmSource) config.utmSource = resolved.utmSource;
        if (resolved.utmMedium) config.utmMedium = resolved.utmMedium;
        if (resolved.utmCampaign) config.utmCampaign = resolved.utmCampaign;
      }
    } catch {
      // Never block login on attribution resolution.
    }
  }
  return config;
}

export interface UseAuthReturn {
  authState: AuthState;
  accounts: DerivAccount[];
  activeAccount: DerivAccount | null;
  activeAccountId: string | null;
  wsUrl: string | undefined;
  login: () => Promise<void>;
  signUp: () => Promise<void>;
  logout: () => void;
  /** Fetch a fresh one-time WS URL for the active account. Safe to call repeatedly. */
  refreshWebSocketUrl: () => Promise<string>;
  /** Last-chance recovery when an authenticated socket exhausts reconnects. */
  recoverWebSocket: () => Promise<void>;
  switchAccount: (accountId: string) => Promise<void>;
  updateAccountBalance: (accountId: string, balance: string, currency?: string) => void;
  error: string | null;
}

export function useAuth(): UseAuthReturn {
  const { currentLang } = useAppTranslations();
  const [authState, setAuthState] = useState<AuthState>(() =>
    typeof window !== 'undefined' && getStoredAuthInfo() ? 'authenticated' : 'unauthenticated'
  );
  const [accounts, setAccounts] = useState<DerivAccount[]>(() => {
    if (typeof window === 'undefined') return [];
    return getDerivAccounts() ?? [];
  });
  const [activeAccountId, setActiveAccountId] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    return getActiveLoginId() ?? null;
  });
  const [wsUrl, setWsUrl] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const initRef = useRef(false);
  const activeAccountIdRef = useRef<string | null>(null);
  const tabHiddenAtRef = useRef<number | null>(null);
  const refreshPromiseRef = useRef<Promise<AuthInfo> | null>(null);
  const otpPromiseRef = useRef<Promise<string> | null>(null);

  // Turn a possibly-expired stored token into a usable one. The old bootstrap
  // called `getAuthInfo()`, which hides expired records, so refresh_token was
  // unreachable and every expiry became a logout.
  const ensureValidAuth = useCallback(async (stored?: AuthInfo | null): Promise<AuthInfo | null> => {
    const authInfo = stored ?? getStoredAuthInfo();
    if (!authInfo) return null;

    const expiresAt = authInfo.expires_at ? authInfo.expires_at * 1000 : 0;
    if (!expiresAt || Date.now() < expiresAt - 60_000) return authInfo;
    if (!authInfo.refresh_token) return authInfo;

    if (!refreshPromiseRef.current) {
      refreshPromiseRef.current = refreshAccessToken(
        authInfo.refresh_token,
        getAuthConfig().clientId
      ).finally(() => {
        refreshPromiseRef.current = null;
      });
    }
    return refreshPromiseRef.current;
  }, []);

  // Fetch OTP WebSocket URL for an account, refreshing the access token first
  // when needed. OTPs are single-use, so callers share one in-flight request.
  const refreshWebSocketUrl = useCallback(async (): Promise<string> => {
    if (otpPromiseRef.current) return otpPromiseRef.current;

    otpPromiseRef.current = (async () => {
      const authInfo = await ensureValidAuth();
      if (!authInfo) throw new Error('Deriv session expired');
      const accountId = activeAccountIdRef.current ?? getActiveLoginId();
      if (!accountId) throw new Error('No active Deriv account');
      const url = await getWebSocketOTP(accountId, authInfo, getAuthConfig().clientId);
      setWsUrl(url);
      return url;
    })().finally(() => {
      otpPromiseRef.current = null;
    });

    return otpPromiseRef.current;
  }, [ensureValidAuth]);

  const fetchOTPUrl = useCallback(
    async (accountId: string, authInfo: AuthInfo): Promise<string> => {
      const validAuth = await ensureValidAuth(authInfo);
      if (!validAuth) throw new Error('Deriv session expired');
      return getWebSocketOTP(accountId, validAuth, getAuthConfig().clientId);
    },
    [ensureValidAuth]
  );

  // Complete auth: fetch accounts → get OTP → set WS URL
  const completeAuth = useCallback(
    async (authInfo: AuthInfo, preferredAccountId?: string | null) => {
      const validAuth = await ensureValidAuth(authInfo);
      if (!validAuth) throw new Error('Deriv session expired');

      const fetchedAccounts = await fetchAccounts(validAuth, getAuthConfig().clientId);
      setAccounts(fetchedAccounts);

      if (fetchedAccounts.length > 0) {
        const selectedAccount =
          fetchedAccounts.find(account => account.account_id === preferredAccountId) ??
          fetchedAccounts[0];
        setActiveLoginId(selectedAccount.account_id);
        setAccountType(selectedAccount.account_type);
        setActiveAccountId(selectedAccount.account_id);

        const otpUrl = await fetchOTPUrl(selectedAccount.account_id, validAuth);
        setWsUrl(otpUrl);
      }

      setAuthState('authenticated');
    },
    [ensureValidAuth, fetchOTPUrl]
  );

  // Fall back to the cached account snapshot when the fresh fetch fails (e.g.
  // transient network error) instead of forcing a logout. The balance stream
  // reconciles any staleness as soon as the socket connects.
  const restoreCachedSession = useCallback(
    async (authInfo: AuthInfo): Promise<boolean> => {
      const cachedAccounts = getDerivAccounts();
      const loginId = getActiveLoginId() ?? cachedAccounts?.[0]?.account_id;
      if (!cachedAccounts || cachedAccounts.length === 0 || !loginId) return false;

      // Mirror completeAuth: keep the persisted selection in sync as well.
      const selectedAccount = cachedAccounts.find(a => a.account_id === loginId);
      setActiveLoginId(loginId);
      if (selectedAccount) setAccountType(selectedAccount.account_type);
      setAccounts(cachedAccounts);
      setActiveAccountId(loginId);
      try {
        const otpUrl = await fetchOTPUrl(loginId, authInfo);
        setWsUrl(otpUrl);
      } catch (err) {
        // A revoked refresh token clears storage; anything else is transient
        // and the socket resolver will retry with a fresh OTP.
        if (!getStoredAuthInfo()) return false;
        setError(err instanceof Error ? err.message : 'Reconnecting to Deriv…');
      }
      setAuthState('authenticated');
      return true;
    },
    [fetchOTPUrl]
  );

  // Initialize: check for OAuth callback or existing session
  useEffect(() => {
    if (initRef.current) return;
    initRef.current = true;

    const init = async () => {
      const url = new URL(window.location.href);
      const code = url.searchParams.get('code');

      // Phase 3-5: Handle OAuth callback
      if (code) {
        setAuthState('authenticating');
        try {
          const authInfo = await handleOAuthCallback(window.location.href, getAuthConfig());
          await completeAuth(authInfo);
        } catch (err) {
          // Always consume the one-time code from the URL. A failed exchange
          // must not be replayed on every reload (the code is single-use, so
          // the replay would fail again and log the trader out forever).
          try { cleanupUrl(window.location.origin); } catch { /* URL may already be clean. */ }

          // If a session was already stored, keep it: a transient accounts/OTP
          // failure during the callback is not a reason to log out.
          const existing = getStoredAuthInfo();
          if (existing) {
            try {
              await completeAuth(existing, getActiveLoginId());
              return;
            } catch { /* fall through to the cached snapshot below */ }
            if (await restoreCachedSession(existing)) return;
          }

          setError(err instanceof Error ? err.message : 'Authentication failed');
          // Only wipe storage when there is genuinely nothing left to restore.
          if (!getStoredAuthInfo()) {
            console.warn('[auth] OAuth callback failed and no session remains — signing out.', err);
            clearAllAuthData();
            setAuthState('unauthenticated');
          } else {
            setAuthState('authenticated');
          }
        }
        return;
      }

      // Check for existing session. Use the raw record so an expired access
      // token can still be refreshed with its refresh_token.
      const storedAuth = getStoredAuthInfo();
      if (storedAuth) {
        // completeAuth → fetchOTPUrl → ensureValidAuth handles expiry. Always
        // refresh the account snapshot too; the cached list may have a stale
        // balance.
        try {
          await completeAuth(storedAuth, getActiveLoginId());
        } catch {
          // Fresh fetch failed (e.g. transient network error) — keep the
          // session alive on the cached snapshot rather than logging out.
          if (!(await restoreCachedSession(storedAuth))) {
            if (getStoredAuthInfo()) {
              // Storage survived, so the failure was transient: stay logged in
              // and let the socket resolver retry the OTP on reconnect.
              setAccounts(getDerivAccounts() ?? []);
              setActiveAccountId(getActiveLoginId());
              setAuthState('authenticated');
              setError('Restoring Deriv session…');
            } else {
              clearAllAuthData();
              setAuthState('unauthenticated');
            }
          }
        }
      }
    };

    init();
  }, [completeAuth, restoreCachedSession]);

  // Keep ref in sync so visibility handler always has the current account ID
  useEffect(() => {
    activeAccountIdRef.current = activeAccountId;
  }, [activeAccountId]);

  // Refresh the OTP WebSocket URL when returning to the tab after >30s of inactivity.
  // OTP URLs are single-use, so a stale URL will cause reconnect failures.
  useEffect(() => {
    if (authState !== 'authenticated') return;

    const handleVisibilityChange = async () => {
      if (document.visibilityState === 'hidden') {
        tabHiddenAtRef.current = Date.now();
        return;
      }

      const hiddenAt = tabHiddenAtRef.current;
      if (!hiddenAt || Date.now() - hiddenAt < 30_000) return;
      tabHiddenAtRef.current = null;

      if (!activeAccountIdRef.current) return;

      try {
        await refreshWebSocketUrl();
      } catch {
        // A single failed OTP fetch must not destroy an otherwise valid login.
        // The socket reconnects with a fresh OTP on the next attempt.
        setError('Could not refresh the Deriv socket. Reconnecting…');
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [authState, refreshWebSocketUrl]);

  // Phase 1: Initiate login — includes partner attribution params, resolving a
  // fresh per-user Scaleo token via the BFF proxy when needed (non-blocking).
  // Forwards `lang` so Deriv's home app continues in the selected language (#559).
  const login = useCallback(async () => {
    await initiateLogin(await getAuthConfigWithReferral(currentLang));
  }, [currentLang]);

  // Initiate sign-up — adds prompt=registration and partner attribution params
  const signUp = useCallback(async () => {
    await initiateSignUp(await getAuthConfigWithReferral(currentLang));
  }, [currentLang]);

  // Logout: close WS (handled by useDerivWS cleanup), clear storage, reset state
  const logout = useCallback(() => {
    coreLogout();
    setAccounts([]);
    setActiveAccountId(null);
    setWsUrl(undefined);
    setAuthState('unauthenticated');
    setError(null);
  }, []);

  // Last-chance socket recovery: a fresh OTP (and, if needed, a fresh access
  // token) is preferable to logging the trader out on a network blip.
  const recoverWebSocket = useCallback(async () => {
    try {
      await refreshWebSocketUrl();
      setError(null);
    } catch (err) {
      if (!getStoredAuthInfo()) logout();
      else setError(err instanceof Error ? err.message : 'Could not reconnect to Deriv.');
    }
  }, [logout, refreshWebSocketUrl]);

  // Account switch: fetch new OTP first, then update accountId and wsUrl together
  // so reconnectKey and url change in the same render cycle with the correct OTP.
  const switchAccount = useCallback(
    async (accountId: string) => {
      const authInfo = getStoredAuthInfo();
      if (!authInfo) return;

      try {
        const account = accounts.find(a => a.account_id === accountId);
        if (account) setAccountType(account.account_type);
        // Fetch OTP before updating accountId so reconnectKey and url are consistent
        const otpUrl = await fetchOTPUrl(accountId, authInfo);
        setActiveLoginId(accountId);
        setActiveAccountId(accountId);
        setWsUrl(otpUrl);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Account switch failed');
      }
    },
    [fetchOTPUrl, accounts]
  );

  // Keep the account snapshot and its persisted fallback synchronized with
  // authenticated balance stream updates.
  const updateAccountBalance = useCallback(
    (accountId: string, balance: string, currency?: string) => {
      setAccounts(currentAccounts => {
        let changed = false;
        const updatedAccounts = currentAccounts.map(account => {
          if (account.account_id !== accountId) return account;

          const updatedCurrency = currency ?? account.currency;
          if (account.balance === balance && account.currency === updatedCurrency) {
            return account;
          }

          changed = true;
          return { ...account, balance, currency: updatedCurrency };
        });

        if (!changed) return currentAccounts;
        storeDerivAccounts(updatedAccounts);
        return updatedAccounts;
      });
    },
    []
  );

  const activeAccount =
    accounts.find(acc => acc.account_id === activeAccountId) ?? accounts[0] ?? null;

  return {
    authState,
    accounts,
    activeAccount,
    activeAccountId,
    wsUrl,
    login,
    signUp,
    logout,
    refreshWebSocketUrl,
    recoverWebSocket,
    switchAccount,
    updateAccountBalance,
    error,
  };
}
