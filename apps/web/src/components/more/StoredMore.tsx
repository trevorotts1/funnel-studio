'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { EmptyState } from '../ui/primitives';
import { AlertsScreen } from './AlertsScreen';
import { IdeasScreen } from './IdeasScreen';
import { TeamScreen } from './TeamScreen';
import type { AlertView, IdeaView, TeamView } from './model';

// Alerts, Ideas and Team inside Command Center's frame: the session is in this
// page's memory only, so the server cannot draw the records with the page and
// they are read from the browser instead.
type StoredMoreAnswer = { alerts?: AlertView[]; ideas?: IdeaView[]; team?: TeamView };

export function StoredMore({ kind }: { kind: 'alerts' | 'ideas' | 'team' }) {
  const [answer, setAnswer] = useState<StoredMoreAnswer | 'loading' | 'failed'>('loading');

  useEffect(() => {
    let cancelled = false;
    setAnswer('loading');
    apiFetch(`/api/records?kind=${kind}`)
      .then(async (response) => {
        if (!response.ok) throw new Error('not read');
        const body = (await response.json()) as StoredMoreAnswer;
        if (!cancelled) setAnswer(body);
      })
      .catch(() => {
        if (!cancelled) setAnswer('failed');
      });
    return () => {
      cancelled = true;
    };
  }, [kind]);

  if (answer === 'failed') {
    return <EmptyState title="Not available right now" description="The records could not be loaded. Try again in a few minutes." />;
  }
  const loading = answer === 'loading';
  const stored = answer === 'loading' ? {} : answer;
  if (kind === 'alerts') return <AlertsScreen alerts={stored.alerts} loading={loading} />;
  if (kind === 'ideas') return <IdeasScreen ideas={stored.ideas} loading={loading} />;
  return <TeamScreen team={stored.team} loading={loading} />;
}
