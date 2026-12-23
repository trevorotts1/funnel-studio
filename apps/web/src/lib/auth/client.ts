// The one way browser code calls the server (F96 fix 3). Browser-safe: no Node
// imports. The framed path keeps its session in page memory only; a top page
// has no memory session and lets the first-party cookie ride.

import { SESSION_HEADER } from './session-constants';

export type MemorySession = { token: string };

let memorySession: MemorySession | null = null;
const listeners = new Set<(session: MemorySession | null) => void>();

export function setMemorySession(session: MemorySession | null): void {
  memorySession = session ? { token: session.token } : null;
  for (const listener of [...listeners]) {
    try {
      listener(memorySession);
    } catch {
      // a failed listener never breaks the sign-in flow
    }
  }
}

export function getMemorySession(): MemorySession | null {
  return memorySession;
}

export function onMemorySession(listener: (session: MemorySession | null) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isFramedWindow(): boolean {
  return typeof window !== 'undefined' && window.self !== window.top;
}

export function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const session = memorySession;
  const framed = session !== null || isFramedWindow();
  const headers = new Headers(init.headers ?? undefined);
  headers.set('x-fs-frame', framed ? '1' : '0');
  if (session) headers.set(SESSION_HEADER, session.token);
  return fetch(input, {
    ...init,
    headers,
    credentials: framed ? 'omit' : 'same-origin',
    cache: 'no-store',
  });
}
