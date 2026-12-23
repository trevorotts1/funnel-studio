// F96 — one shared way for browser code to call the server. Inside Command
// Center's frame the session lives in page memory and rides as a header; the
// top page may carry the one first-party cookie. No node imports here.

import { SESSION_HEADER } from './session-constants';

export type MemorySession = { token: string };
export type MemorySessionListener = (session: MemorySession | null) => void;

let memorySession: MemorySession | null = null;
const listeners = new Set<MemorySessionListener>();

export function setMemorySession(session: MemorySession | null): void {
  memorySession = session;
  for (const listener of listeners) listener(session);
}

export function getMemorySession(): MemorySession | null {
  return memorySession;
}

export function onMemorySession(listener: MemorySessionListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function windowIsFramed(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function plainHeaders(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (init) new Headers(init).forEach((value, key) => { out[key] = value; });
  return out;
}

export async function apiFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const session = getMemorySession();
  const framed = windowIsFramed() || session !== null;
  const headers = plainHeaders(init.headers);
  headers['x-fs-frame'] = framed ? '1' : '0';
  if (session) headers[SESSION_HEADER] = session.token;
  return fetch(input, {
    ...init,
    headers,
    credentials: framed ? 'omit' : 'same-origin',
    cache: 'no-store',
  });
}
