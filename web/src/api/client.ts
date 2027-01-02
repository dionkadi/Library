let accessToken: string | null = null;
let refreshPromise: Promise<AuthSession | null> | null = null;

export interface SessionUser {
  id: string;
  username: string;
  email: string;
  role: string;
}

export interface AuthSession {
  access_token: string;
  refresh_token?: string;
  user: SessionUser;
}

export function setAccessToken(token: string | null) {
  accessToken = token;
}

export function getAccessToken(): string | null {
  return accessToken;
}

async function refreshSession(): Promise<AuthSession | null> {
  if (!refreshPromise) {
    refreshPromise = fetch('/api/auth/refresh', {
      method: 'POST',
      credentials: 'same-origin',
    })
      .then(async (res) => {
        if (!res.ok) return null;
        const data = (await res.json()) as AuthSession;
        accessToken = data.access_token;
        return data;
      })
      .catch(() => null)
      .finally(() => {
        refreshPromise = null;
      });
  }
  return refreshPromise;
}

/** Restore session on page refresh using the HttpOnly refresh cookie. */
export async function restoreSession(): Promise<AuthSession | null> {
  return refreshSession();
}

export interface ApiErrorBody {
  code: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function applyAuthHeaders(headers: Headers) {
  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }
}

export async function apiRequest<T>(path: string, init: RequestInit = {}, allowRetry = true): Promise<T> {
  const headers = new Headers(init.headers);
  applyAuthHeaders(headers);
  if (init.body && !(init.body instanceof Blob) && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers, credentials: 'same-origin' });

  if (res.status === 401 && allowRetry && !path.startsWith('/api/auth/')) {
    const refreshed = await refreshSession();
    if (refreshed) {
      return apiRequest<T>(path, init, false);
    }
  }

  if (!res.ok) {
    let code = 'HTTP_ERROR';
    let message = `Request failed with status ${res.status}`;
    try {
      const body = (await res.json()) as ApiErrorBody;
      if (body.code) code = body.code;
      if (body.message) message = body.message;
    } catch {
      // ignore non-json error payloads
    }
    throw new ApiError(res.status, code, message);
  }

  if (res.status === 204 || res.headers.get('content-length') === '0') {
    return undefined as T;
  }
  const text = await res.text();
  if (!text) {
    return undefined as T;
  }
  return JSON.parse(text) as T;
}

/** Fetch a binary resource (e.g. private book cover) with bearer auth + auto refresh. */
export async function apiFetchBlob(path: string, allowRetry = true): Promise<Blob> {
  const headers = new Headers();
  applyAuthHeaders(headers);
  const res = await fetch(path, { headers, credentials: 'same-origin' });

  if (res.status === 401 && allowRetry) {
    const refreshed = await refreshSession();
    if (refreshed) {
      return apiFetchBlob(path, false);
    }
  }

  if (res.status === 202) {
    throw new ApiError(202, 'RESTORING', '书籍正在从 Google Drive 取回，请稍后重试');
  }

  if (!res.ok) {
    throw new ApiError(res.status, 'HTTP_ERROR', `Request failed with status ${res.status}`);
  }
  return await res.blob();
}

export const apiClient = {
  setAccessToken,
  getAccessToken,
  restoreSession,
  request: apiRequest,
  fetchBlob: apiFetchBlob,
};
