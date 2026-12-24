'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { apiFetch } from '../../lib/auth/client';
import {
  LIST_LOAD_ERRORS,
  buildListRows,
  fetchSignedInCompanyId,
  loadListRows,
  type ListFilter,
  type ListKind,
  type ListReadFn,
  type ListRow,
  type PageCardRenderer,
} from '../../lib/lists';
import { FunnelsList } from './FunnelsList';

// S11 — the four Funnels list screens (Pages, Quizzes, Tests, Leads). All four
// draw through the one shared list part. The host hands the stored records of
// the signed-in company (records) or a read through the cloud engine (F95)
// together with the signed-in company from F96's session; when the company is
// not handed in, it is read from F96's session route, never from the address.
// The loading state shows while the read runs, and a refusal or failure shows
// the list's plain error line with no data.

export type ListScreenProps = {
  // The signed-in company (from the session). Never taken from the address.
  company_id?: string | null;
  // Stored records of the signed-in company (stand-in data in tests).
  records?: unknown;
  // The host's read of stored records through the cloud engine (F95).
  read?: ListReadFn;
  loading?: boolean;
  load_error?: string;
  initial_query?: string;
  initial_filter?: ListFilter;
  // The page-card slot (F77), used by Pages and Quizzes.
  page_card?: PageCardRenderer;
};

type ScreenState = { rows: ListRow[]; loading: boolean; error: string };

function startState(kind: ListKind, props: ListScreenProps): ScreenState {
  if (props.load_error) return { rows: [], loading: false, error: props.load_error };
  if (props.records !== undefined) {
    try {
      return { rows: buildListRows(kind, props.records, props.company_id ?? ''), loading: false, error: '' };
    } catch {
      return { rows: [], loading: false, error: LIST_LOAD_ERRORS[kind] };
    }
  }
  return { rows: [], loading: props.loading !== false, error: '' };
}

function useListScreenState(kind: ListKind, props: ListScreenProps): ScreenState {
  const [state, setState] = useState<ScreenState>(() => startState(kind, props));

  useEffect(() => {
    let cancelled = false;
    async function run() {
      if (props.load_error) {
        setState({ rows: [], loading: false, error: props.load_error });
        return;
      }
      if (props.records !== undefined) {
        try {
          const rows = buildListRows(kind, props.records, props.company_id ?? '');
          if (!cancelled) setState({ rows, loading: false, error: '' });
        } catch {
          if (!cancelled) setState({ rows: [], loading: false, error: LIST_LOAD_ERRORS[kind] });
        }
        return;
      }
      if (!props.read) {
        if (!cancelled) setState({ rows: [], loading: props.loading !== false, error: '' });
        return;
      }
      if (!cancelled) setState({ rows: [], loading: true, error: '' });
      try {
        const companyId = props.company_id || (await fetchSignedInCompanyId(apiFetch));
        const rows = await loadListRows(kind, { company_id: companyId, read: props.read });
        if (!cancelled) setState({ rows, loading: false, error: '' });
      } catch {
        if (!cancelled) setState({ rows: [], loading: false, error: LIST_LOAD_ERRORS[kind] });
      }
    }
    void run();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kind, props.records, props.read, props.company_id, props.loading, props.load_error]);

  return state;
}

export function ListScreen({ kind, ...props }: ListScreenProps & { kind: ListKind }) {
  const state = useListScreenState(kind, props);
  return (
    <FunnelsList
      list_kind={kind}
      rows={state.rows}
      loading={state.loading}
      load_error={state.error}
      initial_query={props.initial_query}
      initial_filter={props.initial_filter}
      page_card={props.page_card}
    />
  );
}

export function PagesScreen(props: ListScreenProps) {
  return <ListScreen kind="pages" {...props} />;
}

export function QuizzesScreen(props: ListScreenProps) {
  return <ListScreen kind="quizzes" {...props} />;
}

export function TestsScreen(props: ListScreenProps) {
  return <ListScreen kind="tests" {...props} />;
}

export function LeadsScreen(props: ListScreenProps) {
  return <ListScreen kind="leads" {...props} />;
}
