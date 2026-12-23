'use client';

import * as React from 'react';
import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { BrandMark, Card } from '../../components/ui/primitives';
import { httpsOrigin } from '../../lib/auth/address';
import { getMemorySession, setMemorySession } from '../../lib/auth/client';
import {
  msUntilFreshPass,
  passFromMessage,
  requestPassMessage,
  requestPassTarget,
  readyMessage,
} from '../../lib/auth/frame';
import { frameRequestHeaders } from '../../lib/auth/session-constants';
import type { Session } from '../../lib/auth/session';

// F96-A3 and Design 1: the framed path keeps the session in this page's
// memory only, sends it as a header on requests, sets and reads no cookie,
// touches no page storage, and asks Command Center for a fresh pass before
// the session runs out.

// Page memory, like the session: a menu click mounts this frame again.
let sessionEndsMs = 0;

type Status = 'waiting' | 'trading' | 'signed_in' | 'expired' | 'failed';

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--fs-text-title)',
};

export function EmbedFrame({ children }: { children?: ReactNode }) {
  const remembered = getMemorySession();
  const [status, setStatus] = useState<Status>(remembered ? 'signed_in' : 'waiting');
  const [message, setMessage] = useState(
    remembered ? 'You are signed in.' : 'Waiting for Command Center to send the sign-in pass.',
  );
  const parentOriginRef = useRef<string | null>(null);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimers = useCallback(() => {
    if (refreshTimer.current) clearTimeout(refreshTimer.current);
    if (expiryTimer.current) clearTimeout(expiryTimer.current);
    refreshTimer.current = null;
    expiryTimer.current = null;
  }, []);

  const askForFreshPass = useCallback(() => {
    if (typeof window === 'undefined' || window.parent === window) return;
    const remembered = parentOriginRef.current;
    if (!remembered) return;
    window.parent.postMessage(requestPassMessage(), requestPassTarget(remembered));
  }, []);

  const trade = useCallback(
    async (pass: unknown, senderOrigin: string) => {
      parentOriginRef.current = senderOrigin;
      // A fresh pass while signed in must not take the open screen away.
      if (!getMemorySession()) {
        setStatus('trading');
        setMessage('Signing you in.');
      }
      const refuse = (words: string) => {
        if (getMemorySession()) {
          if (Date.now() < sessionEndsMs) {
            // Still signed in: keep the open screen and ask again.
            if (refreshTimer.current) clearTimeout(refreshTimer.current);
            refreshTimer.current = setTimeout(askForFreshPass, 30_000);
            return;
          }
          setMemorySession(null);
        }
        setStatus('failed');
        setMessage(words);
      };
      try {
        const response = await fetch('/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pass, origin: senderOrigin }),
          credentials: 'omit',
          cache: 'no-store',
        });
        const data = (await response.json().catch(() => null)) as {
          ok?: boolean;
          session?: Session;
          message?: string;
        } | null;
        if (!response.ok || !data?.ok || !data.session) {
          refuse(data?.message ?? 'The sign-in pass was refused.');
          return;
        }
        const session = data.session;
        sessionEndsMs = Date.parse(session.expires_at);
        setMemorySession(session);
        clearTimers();
        // Confirm the session rides on a request as a header (never a cookie).
        await fetch('/api/session', {
          method: 'GET',
          headers: frameRequestHeaders(session),
          credentials: 'omit',
          cache: 'no-store',
        }).catch(() => undefined);
        setStatus('signed_in');
        setMessage('You are signed in.');

        const nowMs = Date.now();
        const refreshIn = msUntilFreshPass(session, nowMs);
        refreshTimer.current = setTimeout(() => askForFreshPass(), Math.max(0, refreshIn) + 50);
        const expiresIn = Math.max(0, sessionEndsMs - nowMs);
        expiryTimer.current = setTimeout(() => {
          // A newer session may already be in use: this timer ends only its own.
          if (getMemorySession()?.token !== session.token) return;
          setMemorySession(null);
          setStatus('expired');
          setMessage('Your session has ended. Reopen Funnel Studio from Command Center.');
          askForFreshPass();
        }, expiresIn + 50);
      } catch {
        refuse('Funnel Studio cannot be reached right now.');
      }
    },
    [askForFreshPass, clearTimers],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (typeof window === 'undefined' || window.parent === window || event.source !== window.parent) return;
      const origin = httpsOrigin(event.origin);
      if (!origin) return;
      const pass = passFromMessage(event.data);
      if (!pass) return;
      parentOriginRef.current = origin;
      void trade(pass, origin);
    };
    window.addEventListener('message', onMessage);
    if (window.parent !== window) {
      window.parent.postMessage(readyMessage(), '*');
    } else {
      setStatus('failed');
      setMessage('Open Funnel Studio from Command Center to sign in.');
    }
    return () => {
      window.removeEventListener('message', onMessage);
      clearTimers();
    };
  }, [clearTimers, trade]);

  return (
    <main data-embed="funnel-studio" data-status={status}>
      {status === 'signed_in' ? (
        children ?? null
      ) : (
        <Card className="fs-signin-card" style={{ width: '100%', padding: 'var(--fs-space-xl)' }}>
          <BrandMark size={28} />
          <h1 style={titleStyle}>Funnel Studio</h1>
          <p role="status" className="fs-muted" style={{ margin: 0 }}>
            {message}
          </p>
        </Card>
      )}
    </main>
  );
}
