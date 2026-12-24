'use client';

import * as React from 'react';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { Button, Window } from '../ui/primitives';
import {
  CAF_SIGNIN_DONE_LINE,
  CAF_SIGNIN_IDLE_LINE,
  CAF_SIGNIN_IDLE_MS,
  CAF_SIGNIN_PLAIN_LINE,
  CAF_SIGNIN_POLL_MS,
  cafSignInClickRequest,
  cafSignInKeyRequest,
  idleRemainingMs,
} from './window-rules';

// F104 — the sign-in window (S-CON's window, C12).
//
// It shows the sandbox Chrome's screen to the owner, says plainly that the
// typing goes into Convert & Flow's own sign-in page and that no password is
// kept, and closes itself when the sign-in is done or after ten idle minutes.
// Typed keys are forwarded straight to the sandbox's browser through
// /api/caf-link/window/keys; they are not stored, logged or echoed here.

export type CafSignInWindowState = {
  window_id: string;
  state: 'open' | 'done' | 'closed';
  done: boolean;
  closed: boolean;
  plain_line: string;
  message: string | null;
  screenshot?: string | null;
  idle_limit_seconds?: number;
};

export type CafSignInWindowStart = {
  window_id: string;
  plain_line: string;
  idle_limit_seconds: number;
};

export type CafSignInTransport = {
  start(): Promise<CafSignInWindowStart>;
  poll(windowId: string): Promise<CafSignInWindowState>;
  sendKey(windowId: string, key: string): Promise<void>;
  sendClick(windowId: string, x: number, y: number): Promise<void>;
  close(windowId: string): Promise<void>;
};

async function postWindow(
  path: string,
  body: unknown,
  headers: Record<string, string>,
): Promise<Record<string, unknown>> {
  const response = await apiFetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    credentials: 'same-origin',
    cache: 'no-store',
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || !data || data.ok !== true) {
    throw new Error(typeof data?.message === 'string' ? data.message : 'The sign-in window request failed.');
  }
  return data;
}

export function makeCafSignInTransport(headers: Record<string, string> = {}): CafSignInTransport {
  return {
    async start(): Promise<CafSignInWindowStart> {
      const data = await postWindow('/api/caf-link/window', { action: 'start' }, headers);
      const window = data.window as CafSignInWindowStart;
      return {
        window_id: window.window_id,
        plain_line: window.plain_line,
        idle_limit_seconds: window.idle_limit_seconds,
      };
    },
    async poll(windowId: string): Promise<CafSignInWindowState> {
      const data = await postWindow('/api/caf-link/window', { action: 'poll', window_id: windowId }, headers);
      return data.window as CafSignInWindowState;
    },
    async sendKey(windowId: string, key: string): Promise<void> {
      await postWindow('/api/caf-link/window/keys', cafSignInKeyRequest(windowId, key), headers);
    },
    async sendClick(windowId: string, x: number, y: number): Promise<void> {
      await postWindow('/api/caf-link/window/keys', cafSignInClickRequest(windowId, x, y), headers);
    },
    async close(windowId: string): Promise<void> {
      await postWindow('/api/caf-link/window', { action: 'close', window_id: windowId }, headers);
    },
  };
}

export type CafSignInWindowProps = {
  open: boolean;
  onClose?: () => void;
  onDone?: () => void;
  transport?: CafSignInTransport;
  headers?: Record<string, string>;
  idleLimitMs?: number;
  now?: () => number;
  initialWindowId?: string | null;
  initialScreenshot?: string | null;
};

export function CafSignInWindow({
  open,
  onClose,
  onDone,
  transport: transportProp,
  headers,
  idleLimitMs = CAF_SIGNIN_IDLE_MS,
  now: nowProp,
  initialWindowId = null,
  initialScreenshot = null,
}: CafSignInWindowProps) {
  const lineId = useId();
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const fallbackTransportRef = useRef<CafSignInTransport | null>(null);
  if (fallbackTransportRef.current === null) fallbackTransportRef.current = makeCafSignInTransport(headers ?? {});
  const transport = transportProp ?? fallbackTransportRef.current;
  const clockRef = useRef<() => number>(nowProp ?? (() => Date.now()));
  if (nowProp) clockRef.current = nowProp;

  // One command at a time, so the sandbox's browser gets the keys in typing order.
  const inputQueue = useRef<Promise<void>>(Promise.resolve());
  const enqueue = useCallback((send: () => Promise<void>) => {
    inputQueue.current = inputQueue.current.then(send).catch(() => undefined);
  }, []);

  const [windowId, setWindowId] = useState<string | null>(initialWindowId);
  const [phase, setPhase] = useState<'opening' | 'open' | 'done' | 'closed' | 'error'>(
    initialWindowId ? 'open' : 'opening',
  );
  const [screenshot, setScreenshot] = useState<string | null>(initialScreenshot);
  const [message, setMessage] = useState<string | null>(null);
  const [lastActivityMs, setLastActivityMs] = useState<number>(() => clockRef.current());

  const markActivity = useCallback(() => {
    const at = clockRef.current();
    setLastActivityMs(at);
  }, []);

  useEffect(() => {
    if (!open || windowId || phase !== 'opening') return;
    let cancelled = false;
    void (async () => {
      try {
        const started = await transport.start();
        if (cancelled) {
          await transport.close(started.window_id).catch(() => undefined);
          return;
        }
        setWindowId(started.window_id);
        setPhase('open');
        setLastActivityMs(clockRef.current());
      } catch (error) {
        if (!cancelled) {
          setPhase('error');
          setMessage(error instanceof Error ? error.message : 'The sign-in window could not be opened.');
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, windowId, phase, transport]);

  useEffect(() => {
    if (!open || !windowId || phase !== 'open') return;
    let cancelled = false;
    let polling = false;
    const pollOnce = async (): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        const view = await transport.poll(windowId);
        if (cancelled) return;
        if (view.done) {
          setScreenshot(view.screenshot ?? null);
          setMessage(view.message ?? CAF_SIGNIN_DONE_LINE);
          setPhase('done');
          onDone?.();
          return;
        }
        if (view.closed) {
          setScreenshot(null);
          setMessage(view.message ?? CAF_SIGNIN_IDLE_LINE);
          setPhase('closed');
          onClose?.(); // the window behind waits for this
          return;
        }
        setScreenshot(view.screenshot ?? null);
      } catch (error) {
        if (!cancelled) {
          setMessage(error instanceof Error ? error.message : 'The sign-in window could not be reached.');
        }
      } finally {
        polling = false;
      }
    };
    void pollOnce();
    const timer = setInterval(() => {
      void pollOnce();
    }, CAF_SIGNIN_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [open, windowId, phase, transport, onDone, onClose]);

  useEffect(() => {
    if (!open || !windowId || phase !== 'open') return;
    let cancelled = false;
    const remaining = idleRemainingMs(lastActivityMs, clockRef.current(), idleLimitMs);
    const timer = setTimeout(() => {
      if (cancelled) return;
      setScreenshot(null);
      setMessage(CAF_SIGNIN_IDLE_LINE);
      setPhase('closed');
      void transport.close(windowId).catch(() => undefined);
      onClose?.();
    }, remaining);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, windowId, phase, lastActivityMs, idleLimitMs, transport, onClose]);

  useEffect(() => {
    if (open && phase === 'open') surfaceRef.current?.focus();
  }, [open, phase]);

  const closeWindow = useCallback(() => {
    const id = windowId;
    setScreenshot(null);
    setMessage(null);
    setPhase('closed');
    if (id) void transport.close(id).catch(() => undefined);
    onClose?.();
  }, [windowId, transport, onClose]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!windowId || phase !== 'open') return;
      if (event.key === 'Escape') return; // the dialog closes on Escape
      event.preventDefault();
      markActivity();
      const request = cafSignInKeyRequest(windowId, event.key);
      enqueue(() => transport.sendKey(request.window_id, request.key));
    },
    [windowId, phase, markActivity, enqueue, transport],
  );

  const handleClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (!windowId || phase !== 'open') return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const image = imageRef.current;
      const width = image && image.naturalWidth > 0 ? image.naturalWidth : Math.round(rect.width);
      const height = image && image.naturalHeight > 0 ? image.naturalHeight : Math.round(rect.height);
      const x = Math.max(0, Math.min(width, Math.round(((event.clientX - rect.left) / rect.width) * width)));
      const y = Math.max(0, Math.min(height, Math.round(((event.clientY - rect.top) / rect.height) * height)));
      markActivity();
      const request = cafSignInClickRequest(windowId, x, y);
      enqueue(() => transport.sendClick(request.window_id, request.x, request.y));
    },
    [windowId, phase, markActivity, enqueue, transport],
  );

  const visible = open && phase !== 'done' && phase !== 'closed';

  return (
    <Window title="Sign in to Convert & Flow" open={visible} onClose={closeWindow}>
      <div className="fs-caf-signin">
        <p id={lineId} role="note" className="fs-empty-text">
          {CAF_SIGNIN_PLAIN_LINE}
        </p>
        <p className="fs-label">This window closes itself when the sign-in is done or after ten idle minutes.</p>
        {phase === 'opening' ? <p role="status">Opening the sign-in window...</p> : null}
        {phase === 'error' ? <p role="alert">{message ?? 'The sign-in window could not be opened.'}</p> : null}
        {phase === 'open' ? (
          <div
            ref={surfaceRef}
            className="fs-caf-signin-surface"
            role="application"
            tabIndex={0}
            aria-label="Convert & Flow sign-in screen"
            aria-describedby={lineId}
            onKeyDown={handleKeyDown}
            onClick={handleClick}
            style={{
              position: 'relative',
              overflow: 'auto',
              maxHeight: '70vh',
              border: '1px solid var(--fs-line)',
              borderRadius: 'var(--fs-radius-small)',
              background: 'var(--fs-panel)',
            }}
          >
            {screenshot ? (
              <img
                ref={imageRef}
                src={screenshot}
                alt="Convert & Flow sign-in page"
                draggable={false}
                style={{ display: 'block', width: '100%', height: 'auto' }}
              />
            ) : (
              <p className="fs-empty-text" style={{ padding: 'var(--fs-space-lg)' }}>
                The sign-in page appears here.
              </p>
            )}
          </div>
        ) : null}
        {message && phase !== 'open' ? <p role="status">{message}</p> : null}
        <div
          className="fs-caf-signin-actions"
          style={{ display: 'flex', gap: 'var(--fs-space-sm)', marginTop: 'var(--fs-space-md)' }}
        >
          <Button onClick={closeWindow}>Close window</Button>
        </div>
      </div>
    </Window>
  );
}

export default CafSignInWindow;
