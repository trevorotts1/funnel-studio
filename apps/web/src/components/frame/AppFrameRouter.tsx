'use client';

import * as React from 'react';
import { useEffect, useState, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { AppFrame, type FrameSlots } from './AppFrame';
import { splitEmbedPath } from './access';
import { parseQueryPrefs, type AppearancePrefs } from './prefs';
import {
  SESSION_ROUTE,
  parseFrameSession,
  sessionRequestInit,
  type FrameSession,
} from './session';
import { PHONE_BREAKPOINT } from '../ui/tokens';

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

    let cancelled = false;
    fetch(SESSION_ROUTE, sessionRequestInit(framed))
      .then(async (response) => (response.ok ? parseFrameSession(await response.json()) : null))
      .then((parsed) => {
        if (cancelled) return;
        setSession(parsed);
        setPhase('ready');
      })
      .catch(() => {
        if (cancelled) return;
        setSession(null);
        setPhase('ready');
      });
    return () => {
      cancelled = true;
    };
  }, []);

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
      slots={slots}
    >
      {children}
    </AppFrame>
  );
}
