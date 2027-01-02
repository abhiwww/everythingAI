export const API_BASE = '/api/v1';

export type SessionUser = {
  id: string;
  email: string | null;
  phone?: string | null;
  role: string;
};

export type SessionData = {
  user: SessionUser;
  token: string;
  refreshToken?: string;
  expiresIn?: number;
};

/**
 * The short-lived access token lives only in memory. The long-lived refresh
 * token is an HttpOnly, SameSite=Strict cookie scoped to /api/v1/auth, so a
 * script injected into the page cannot read or exfiltrate credentials.
 */
let token: string | null = null;
let refreshInFlight: Promise<SessionData | null> | null = null;

export function setToken(t: string | null) {
  token = t;
}

export function getToken(): string | null {
  return token;
}

/** Serialise refreshes across tabs so a rotating cookie is never replayed. */
async function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : undefined;
  if (locks && typeof locks.request === 'function') {
    return locks.request('shopora-auth-refresh', fn) as Promise<T>;
  }
  return fn();
}

/** Exchange the HttpOnly refresh cookie for a fresh in-memory access token. */
export function refreshSession(): Promise<SessionData | null> {
  if (!refreshInFlight) {
    let pending: Promise<SessionData | null>;
    pending = withRefreshLock(async () => {
      try {
        const res = await fetch(`${API_BASE}/auth/refresh`, {
          method: 'POST',
          credentials: 'include',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (!res.ok) {
          token = null;
          return null;
        }
        const data = (await res.json()) as SessionData;
        if (!data?.token) {
          token = null;
          return null;
        }
        token = data.token;
        return data;
      } catch {
        return null;
      }
    });
    refreshInFlight = pending;
    pending.finally(() => {
      if (refreshInFlight === pending) refreshInFlight = null;
    }).catch(() => undefined);
  }
  return refreshInFlight;
}

/** Restore a session from the refresh cookie (returns null when signed out). */
export function restoreSession(): Promise<SessionData | null> {
  return refreshSession();
}

const NO_REFRESH_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh',
  '/auth/otp/request',
  '/auth/otp/verify',
];

async function send(path: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (token) headers.set('Authorization', `Bearer ${token}`);

  return fetch(`${API_BASE}${path}`, {
    cache: 'no-store',
    ...init,
    credentials: 'include',
    headers,
  });
}

/**
 * Authenticated API request. On a 401 the access token is refreshed once from
 * the HttpOnly cookie and the request is retried; concurrent 401s share one
 * refresh. Pass paths relative to /api/v1 (e.g. `/market/options`).
 */
export async function apiRequest(path: string, init: RequestInit = {}): Promise<Response> {
  const skipRefresh = NO_REFRESH_PATHS.some((prefix) => path === prefix || path.startsWith(`${prefix}?`));
  let res = await send(path, init);
  if (res.status === 401 && !skipRefresh) {
    const session = await refreshSession();
    if (session) res = await send(path, init);
  }
  return res;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return apiRequest(path, init);
}

/** Parse the new tokens out of a login/register/OTP response without consuming the body. */
async function adoptSession(res: Response): Promise<Response> {
  if (!res.ok) return res;
  try {
    const data = (await res.clone().json()) as Partial<SessionData>;
    if (typeof data.token === 'string' && data.token) token = data.token;
  } catch {
    // Non-JSON success responses simply leave the token unset.
  }
  return res;
}

export const api = {
  payments: {
    createOrder: (body: { jobId: string; idempotencyKey: string }) =>
      request('/payments/orders', { method: 'POST', body: JSON.stringify(body) }),
    verify: (body: { providerOrderId: string; providerPaymentId: string; signature: string }) =>
      request('/payments/verify', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => request(`/payments/${id}`, { method: 'GET' }),
    byJob: (jobId: string) => request(`/payments/job/${jobId}`, { method: 'GET' }),
  },
  notifications: {
    list: () => request('/notifications', { method: 'GET' }),
    registerDevice: (body: { provider: 'expo' | 'web'; token: string; platform?: string }) =>
      request('/notifications/devices', { method: 'POST', body: JSON.stringify(body) }),
    read: (id: string) => request(`/notifications/${id}/read`, { method: 'POST', body: '{}' }),
    readAll: () => request('/notifications/read-all', { method: 'POST', body: '{}' }),
  },
  auth: {
    logout: async () => {
      try {
        // keepalive lets the cookie be cleared even when the page reloads.
        await apiRequest('/auth/logout', { method: 'POST', body: '{}', keepalive: true });
      } catch {
        // Best effort: clear local state regardless.
      } finally {
        token = null;
      }
    },
    register: (body: any) =>
      request('/auth/register', { method: 'POST', body: JSON.stringify(body) }).then(adoptSession),
    login: (body: any) =>
      request('/auth/login', { method: 'POST', body: JSON.stringify(body) }).then(adoptSession),
    me: () => request('/auth/me', { method: 'GET' }),
    refresh: () => refreshSession(),
  },
  conversations: {
    list: () => request('/conversations', { method: 'GET' }),
    create: (body: any) => request('/conversations', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => request(`/conversations/${id}`, { method: 'GET' }),
    send: (id: string, body: any) =>
      request(`/conversations/${id}/messages`, { method: 'POST', body: JSON.stringify(body) }),
    messages: (id: string) => request(`/conversations/${id}/messages`, { method: 'GET' }),
  },
  services: {
    list: () => request('/services', { method: 'GET' }),
  },
  providers: {
    search: (params: URLSearchParams) => request(`/providers/search?${params}`, { method: 'GET' }),
    register: (body: any) => request('/providers/register', { method: 'POST', body: JSON.stringify(body) }),
    me: () => request('/providers/me', { method: 'GET' }),
  },
  matching: {
    eligible: (params: URLSearchParams) => request(`/matching/eligible?${params}`, { method: 'GET' }),
  },
  quotes: {
    create: (body: any) => request('/quotes', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => request(`/quotes/${id}`, { method: 'GET' }),
  },
  bookings: {
    list: () => request('/bookings', { method: 'GET' }),
    create: (body: any) => request('/bookings', { method: 'POST', body: JSON.stringify(body) }),
    get: (id: string) => request(`/bookings/${id}`, { method: 'GET' }),
    cancel: (id: string) => request(`/bookings/${id}/cancel-request`, { method: 'POST' }),
    accept: (id: string) => request(`/provider/bookings/${id}/accept`, { method: 'POST' }),
    decline: (id: string) => request(`/provider/bookings/${id}/decline`, { method: 'POST' }),
  },
  support: {
    tickets: () => request('/support/tickets', { method: 'GET' }),
    create: (body: any) => request('/support/tickets', { method: 'POST', body: JSON.stringify(body) }),
  },
  admin: {
    review: (id: string, decision: 'approved' | 'rejected', reason: string) =>
      request('/admin/providers/' + id + '/verify', { method: 'POST', body: JSON.stringify({ decision, reason }) }),
    providers: () => request('/admin/providers', { method: 'GET' }),
    requests: () => request('/admin/requests', { method: 'GET' }),
    audit: () => request('/admin/audit', { method: 'GET' }),
    flags: () => request('/admin/feature-flags', { method: 'GET' }),
  },
};

export type BookingStatus =
  | 'draft' | 'quote_ready' | 'customer_approved' | 'provider_pending'
  | 'confirmed' | 'in_progress' | 'completed' | 'provider_declined'
  | 'expired' | 'cancel_requested' | 'cancelled' | 'disputed' | 'failed';
