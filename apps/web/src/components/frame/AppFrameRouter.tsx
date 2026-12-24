'use client';

import * as React from 'react';
import { useEffect, useState, type ReactNode } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { AppFrame, type FrameSlots } from './AppFrame';
import { splitEmbedPath } from './access';
import { connectFramedRouter, handleFramedClick } from './open-app';
import { parseQueryPrefs, type AppearancePrefs } from './prefs';
import {
  SESSION_ROUTE,
  parseFrameSession,
  type FrameSession,
} from './session';
import { apiFetch, onMemorySession } from '../../lib/auth/client';
import { saveScreenPrefs } from '../../lib/setup';
import { PHONE_BREAKPOINT } from '../ui/tokens';

// Asks /api/session for the frame's company record. apiFetch sends the frame
// marker, the in-memory session when there is one, and omits cookies when
// framed. Anything malformed is a signed-out shell.
export async function loadFrameSession(): Promise<FrameSession | null> {
  try {
    const response = await apiFetch(SESSION_ROUTE, {
      method: 'GET',
      headers: { accept: 'application/json' },
    });
    return response.ok ? parseFrameSession(await response.json()) : null;
  } catch {
    return null;
  }
}

// Keeps the menu width and look on the person's own row, the only place a framed
// page can keep them. A failed save leaves the choice for this visit.
export function keepPrefs({ look, menu_width }: AppearancePrefs): void {
  saveScreenPrefs({ look, menu_width }).catch(() => {});
}

// Runs the loader now and again on every memory-session change (the moment the
// framed pass has been traded, and when a session ends). Returns an
// unsubscribe for unmount.
export function watchFrameSession(onSession: (session: FrameSession | null) => void): () => void {
  let active = true;
  const load = () => {
    void loadFrameSession().then((parsed) => {
      if (active) onSession(parsed);
    });
  };
  load();
  const unsubscribe = onMemorySession(load);
  return () => {
    active = false;
    unsubscribe();
  };
}

export function useIsPhone(): boolean {
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${PHONE_BREAKPOINT - 1}px)`);
    const apply = () => setPhone(query.matches);
    apply();
    query.addEventListener('change', apply);
    return () => query.removeEventListener('change', apply);
  }, []);
  return phone;
}

// The root layout's wrapper: works out whether the app is drawn inside the
// outer frame (then it reads and sets no cookie), asks /api/session for the
// company record (F96), and hands both to AppFrame.
export function AppFrameRouter({
  children,
  slots,
}: {
  children?: ReactNode;
  slots?: FrameSlots;
}) {
  const pathname = usePathname() ?? '/';
  const router = useRouter();
  const embed = splitEmbedPath(pathname).embed;
  const phone = useIsPhone();
  const [phase, setPhase] = useState<'detecting' | 'loading' | 'ready'>('detecting');
  const [inFrame, setInFrame] = useState(false);
  const [session, setSession] = useState<FrameSession | null>(null);
  const [queryPrefs, setQueryPrefs] = useState<Partial<AppearancePrefs>>({});

  useEffect(() => {
    const embed = splitEmbedPath(window.location.pathname).embed;
    const framed = embed || window.self !== window.top;
    setInFrame(framed);
    setQueryPrefs(parseQueryPrefs(window.location.search));
    setPhase('loading');
    return watchFrameSession((parsed) => {
      setSession(parsed);
      setPhase('ready');
    });
  }, []);

  useEffect(() => {
    if (!embed) return;
    connectFramedRouter((href) => router.push(href));
    const onClick = (event: MouseEvent) => handleFramedClick(event, window.location.href);
    window.addEventListener('click', onClick);
    return () => {
      window.removeEventListener('click', onClick);
      connectFramedRouter(null);
    };
  }, [embed, router]);

  if (phase !== 'ready') {
    return <AppFrame session={null} pathname={pathname} phone={phone} frame={inFrame} loading />;
  }

  return (
    <AppFrame
      session={session}
      pathname={pathname}
      phone={phone}
      frame={inFrame}
      queryPrefs={queryPrefs}
      onPrefsChange={keepPrefs}
      slots={slots}
    >
      {children}
    </AppFrame>
  );
}
