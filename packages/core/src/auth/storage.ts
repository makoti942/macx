import type { AuthInfo, DerivAccount, StoredCSRFToken, StoredCodeVerifier } from '../types';

const CSRF_TOKEN_KEY = 'oauth_csrf_token';
const CODE_VERIFIER_KEY = 'oauth_code_verifier';
const AUTH_INFO_KEY = 'auth_info';
const DERIV_ACCOUNTS_KEY = 'deriv_accounts';
const ACTIVE_LOGINID_KEY = 'active_loginid';
const ACCOUNT_TYPE_KEY = 'account_type';

const TOKEN_MAX_AGE_MS = 10 * 60 * 1000; // 10 minutes

/** Browser storage can be disabled or contain stale/corrupt values. Reads used during
 * app bootstrap must not throw and prevent the rest of the app from mounting. */
function readLocal(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function readSession(key: string): string | null {
  try { return sessionStorage.getItem(key); } catch { return null; }
}
function removeLocal(key: string): void {
  try { localStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}
function removeSession(key: string): void {
  try { sessionStorage.removeItem(key); } catch { /* Storage may be disabled. */ }
}

// --- CSRF Token ---

export function storeCSRFToken(token: string): void {
  const stored: StoredCSRFToken = { value: token, createdAt: Date.now() };
  sessionStorage.setItem(CSRF_TOKEN_KEY, JSON.stringify(stored));
}

export function getCSRFToken(): string | null {
  const raw = readSession(CSRF_TOKEN_KEY);
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw) as StoredCSRFToken;
    if (typeof stored.value !== 'string' || typeof stored.createdAt !== 'number') throw new Error('Invalid CSRF record');
    if (Date.now() - stored.createdAt > TOKEN_MAX_AGE_MS) {
      clearCSRFToken();
      return null;
    }
    return stored.value;
  } catch {
    clearCSRFToken();
    return null;
  }
}

export function clearCSRFToken(): void {
  removeSession(CSRF_TOKEN_KEY);
}

// --- PKCE Code Verifier ---

export function storeCodeVerifier(verifier: string): void {
  const stored: StoredCodeVerifier = { value: verifier, createdAt: Date.now() };
  sessionStorage.setItem(CODE_VERIFIER_KEY, JSON.stringify(stored));
}

export function getCodeVerifier(): string | null {
  const raw = readSession(CODE_VERIFIER_KEY);
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw) as StoredCodeVerifier;
    if (typeof stored.value !== 'string' || typeof stored.createdAt !== 'number') throw new Error('Invalid PKCE record');
    if (Date.now() - stored.createdAt > TOKEN_MAX_AGE_MS) {
      clearCodeVerifier();
      return null;
    }
    return stored.value;
  } catch {
    clearCodeVerifier();
    return null;
  }
}

export function clearCodeVerifier(): void {
  removeSession(CODE_VERIFIER_KEY);
}

// --- Auth Info ---

export function storeAuthInfo(authInfo: AuthInfo): void {
  localStorage.setItem(AUTH_INFO_KEY, JSON.stringify(authInfo));
}

/**
 * Return the stored token pair without checking expiry.
 *
 * `getAuthInfo()` is intentionally expiry-aware for API calls, but the auth
 * bootstrap needs the expired record too — otherwise `refresh_token` is never
 * reached and the user is logged out as soon as the access token expires.
 */
export function getStoredAuthInfo(): AuthInfo | null {
  const raw = readLocal(AUTH_INFO_KEY);
  if (!raw) return null;

  try {
    const authInfo = JSON.parse(raw) as AuthInfo;
    if (!authInfo?.access_token || !authInfo?.refresh_token) throw new Error('Invalid auth record');
    return authInfo;
  } catch {
    clearAuthInfo();
    return null;
  }
}

export function getAuthInfo(): AuthInfo | null {
  const authInfo = getStoredAuthInfo();
  if (!authInfo) return null;
  if (authInfo.expires_at && Date.now() > authInfo.expires_at * 1000) {
    return null; // Token expired — refresh via getStoredAuthInfo(), not this getter.
  }
  return authInfo;
}

export function clearAuthInfo(): void {
  removeLocal(AUTH_INFO_KEY);
}

// --- Deriv Accounts ---

export function storeDerivAccounts(accounts: DerivAccount[]): void {
  localStorage.setItem(DERIV_ACCOUNTS_KEY, JSON.stringify(accounts));
}

export function getDerivAccounts(): DerivAccount[] | null {
  const raw = readLocal(DERIV_ACCOUNTS_KEY);
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('Invalid account list');
    // Ignore malformed cached entries; the authenticated account fetch will
    // refresh this cache. A bad cache must not force a logout on page refresh.
    return parsed.filter((account): account is DerivAccount =>
      !!account && typeof account === 'object' && typeof account.account_id === 'string'
    );
  } catch {
    removeLocal(DERIV_ACCOUNTS_KEY);
    return null;
  }
}

export function clearDerivAccounts(): void {
  removeLocal(DERIV_ACCOUNTS_KEY);
}

// --- Active Login ID (localStorage) ---

export function setActiveLoginId(loginId: string): void {
  localStorage.setItem(ACTIVE_LOGINID_KEY, loginId);
}

export function getActiveLoginId(): string | null {
  return readLocal(ACTIVE_LOGINID_KEY);
}

// --- Account Type (localStorage) ---

export function setAccountType(type: 'demo' | 'real'): void {
  localStorage.setItem(ACCOUNT_TYPE_KEY, type);
}

export function getAccountType(): string | null {
  return readLocal(ACCOUNT_TYPE_KEY);
}

// --- Clear All Auth Data ---

export function clearAllAuthData(): void {
  clearCSRFToken();
  clearCodeVerifier();
  clearAuthInfo();
  clearDerivAccounts();
  removeLocal(ACTIVE_LOGINID_KEY);
  removeLocal(ACCOUNT_TYPE_KEY);
}
