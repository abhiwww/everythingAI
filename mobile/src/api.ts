/**
 * API client for ShoporA mobile app.
 * Shares the same backend API as the web app.
 *
 * Access tokens are short-lived. A rotating refresh token is persisted in the
 * device keychain by AuthContext; on a 401 this client exchanges it once for a
 * fresh pair and retries the request transparently.
 */

export const API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://10.0.2.2:4010/api/v1';

let token: string | null = null;
let refreshToken: string | null = null;
let refreshInFlight: Promise<boolean> | null = null;

type TokenListener = (accessToken: string | null, nextRefreshToken: string | null) => void;
let tokenListener: TokenListener | null = null;
let expiredListener: (() => void) | null = null;

export function setToken(t: string | null) {
  token = t;
}

export function getToken(): string | null {
  return token;
}

export function setSessionTokens(accessToken: string | null, nextRefreshToken: string | null) {
  token = accessToken;
  refreshToken = nextRefreshToken;
}

export function getRefreshToken(): string | null {
  return refreshToken;
}

/** AuthContext registers these to persist rotated tokens and sign out on expiry. */
export function setAuthListeners(listeners: {
  onTokensUpdated?: TokenListener | null;
  onSessionExpired?: (() => void) | null;
}) {
  if ('onTokensUpdated' in listeners) tokenListener = listeners.onTokensUpdated ?? null;
  if ('onSessionExpired' in listeners) expiredListener = listeners.onSessionExpired ?? null;
}

function updateTokens(accessToken: string | null, nextRefreshToken: string | null) {
  token = accessToken;
  refreshToken = nextRefreshToken;
  tokenListener?.(accessToken, nextRefreshToken);
}

/** Rotate the refresh token. Concurrent callers share one in-flight request. */
export function refreshAccessToken(): Promise<boolean> {
  if (!refreshToken) return Promise.resolve(false);
  if (!refreshInFlight) {
    let pending: Promise<boolean>;
    pending = (async () => {
      try {
        const res = await fetch(`${API_BASE}/auth/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
        if (res.ok) {
          const data = await res.json();
          if (typeof data?.token === 'string' && data.token) {
            updateTokens(data.token, typeof data.refreshToken === 'string' ? data.refreshToken : refreshToken);
            return true;
          }
          return false;
        }
        if (res.status === 401 || res.status === 403) {
          // Refresh token was revoked, expired, or replayed: force sign-in.
          updateTokens(null, null);
          expiredListener?.();
        }
        return false;
      } catch {
        // Network failure: keep the refresh token so the next attempt can succeed.
        return false;
      }
    })();
    refreshInFlight = pending;
    pending.finally(() => {
      if (refreshInFlight === pending) refreshInFlight = null;
    }).catch(() => undefined);
  }
  return refreshInFlight;
}

const NO_REFRESH_PATHS = ['/auth/login', '/auth/register', '/auth/refresh', '/auth/otp/request', '/auth/otp/verify'];

/** Authenticated fetch against the ShoporA API with automatic refresh-once on 401. */
export async function apiRequest(path: string, init: RequestInit = {}, allowRefresh = true): Promise<Response> {
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string>) || {}),
  };
  if (init.body !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(`${API_BASE}${path}`, { ...init, headers });
  const skip = NO_REFRESH_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}?`));
  if (res.status === 401 && allowRefresh && !skip) {
    if (await refreshAccessToken()) {
      return apiRequest(path, init, false);
    }
  }
  return res;
}

async function adoptSession(res: Response): Promise<Response> {
  if (!res.ok) return res;
  try {
    const data = await res.clone().json();
    if (typeof data?.token === 'string' && data.token) {
      updateTokens(data.token, typeof data.refreshToken === 'string' ? data.refreshToken : null);
    }
  } catch {
    // Leave tokens unchanged when the server returns no JSON body.
  }
  return res;
}

export const api = {
  payments: {
    createOrder: async (body: { jobId: string; idempotencyKey: string }) => {
      const res = await apiRequest('/payments/orders', { method: 'POST', body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw Error(data.message || 'Could not start payment.');
      return data;
    },
    verify: async (body: { providerOrderId: string; providerPaymentId: string; signature: string }) => {
      const res = await apiRequest('/payments/verify', { method: 'POST', body: JSON.stringify(body) });
      const data = await res.json();
      if (!res.ok) throw Error(data.message || 'Payment verification failed.');
      return data;
    },
  },
  notifications: {
    registerDevice: async (body: { provider: 'expo' | 'web'; token: string; platform?: string }) => {
      const res = await apiRequest('/notifications/devices', { method: 'POST', body: JSON.stringify(body) });
      if (!res.ok) throw Error('Could not register this device for notifications.');
      return res.json();
    },
    list: async () => {
      const res = await apiRequest('/notifications', { method: 'GET' });
      const data = await res.json();
      if (!res.ok) throw Error(data.message || 'Could not load notifications.');
      return data;
    },
  },
  market: async (path: string, body?: object) => {
    const res = await apiRequest('/market' + path, body ? { method: 'POST', body: JSON.stringify(body) } : {});
    const data = await res.json();
    if (!res.ok) throw Error(data.message || 'Marketplace unavailable.');
    return data;
  },
  auth: {
    logout: async () => {
      const outgoingRefresh = refreshToken;
      try {
        await apiRequest('/auth/logout', {
          method: 'POST',
          body: JSON.stringify({ refreshToken: outgoingRefresh }),
        });
      } catch {
        // Best effort — local keychain credentials are cleared regardless.
      }
      updateTokens(null, null);
    },
    register: (body: any) =>
      apiRequest('/auth/register', { method: 'POST', body: JSON.stringify(body) }).then(adoptSession),
    login: (body: any) =>
      apiRequest('/auth/login', { method: 'POST', body: JSON.stringify(body) }).then(adoptSession),
    refresh: () => refreshAccessToken(),
    me: () => apiRequest('/auth/me', { method: 'GET' }),
  },
  conversations: {
    list: () => apiRequest('/conversations', { method: 'GET' }),
    create: (body: any) =>
      apiRequest('/conversations', { method: 'POST', body: JSON.stringify(body) }),
    send: (id: string, body: any) =>
      apiRequest(`/conversations/${id}/messages`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    messages: (id: string) =>
      apiRequest(`/conversations/${id}/messages`, { method: 'GET' }),
  },
  services: {
    list: () => apiRequest('/services', { method: 'GET' }),
  },
  providers: {
    search: (params: URLSearchParams) =>
      apiRequest(`/providers/search?${params}`, { method: 'GET' }),
    register: (body: any) =>
      apiRequest('/providers/register', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    me: () => apiRequest('/providers/me', { method: 'GET' }),
  },
  matching: {
    eligible: (params: URLSearchParams) =>
      apiRequest(`/matching/eligible?${params}`, { method: 'GET' }),
  },
  quotes: {
    create: (body: any) =>
      apiRequest('/quotes', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => apiRequest(`/quotes/${id}`, { method: 'GET' }),
  },
  bookings: {
    list: () => apiRequest('/bookings', { method: 'GET' }),
    create: (body: any) =>
      apiRequest('/bookings', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => apiRequest(`/bookings/${id}`, { method: 'GET' }),
    cancel: (id: string) =>
      apiRequest(`/bookings/${id}/cancel-request`, { method: 'POST' }),
    accept: (id: string) =>
      apiRequest(`/provider/bookings/${id}/accept`, { method: 'POST' }),
    decline: (id: string) =>
      apiRequest(`/provider/bookings/${id}/decline`, { method: 'POST' }),
  },
  support: {
    tickets: () => apiRequest('/support/tickets', { method: 'GET' }),
    create: (body: any) =>
      apiRequest('/support/tickets', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
  },
  admin: {
    review: (id: string, decision: 'approved' | 'rejected', reason: string) =>
      apiRequest('/admin/providers/' + id + '/verify', { method: 'POST', body: JSON.stringify({ decision, reason }) }),
    providers: () => apiRequest('/admin/providers', { method: 'GET' }),
    requests: () => apiRequest('/admin/requests', { method: 'GET' }),
    audit: () => apiRequest('/admin/audit', { method: 'GET' }),
    flags: () => apiRequest('/admin/feature-flags', { method: 'GET' }),
  },
};

export type BookingStatus =
  | 'draft' | 'quote_ready' | 'customer_approved' | 'provider_pending'
  | 'confirmed' | 'in_progress' | 'completed' | 'provider_declined'
  | 'expired' | 'cancel_requested' | 'cancelled' | 'disputed' | 'failed';
