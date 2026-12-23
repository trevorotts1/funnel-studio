'use client';

import * as React from 'react';
import { apiFetch } from '../../lib/auth/client';
import type { ListFilter, ListKind, ListReadRequest } from '../../lib/lists';
import { ListScreen } from './ListScreens';

// The four list pages are server components and cannot hand a function to the
// browser, so the read of the stored records is joined to the screen here.
export async function readStoredList({ kind }: ListReadRequest): Promise<unknown> {
  const response = await apiFetch(`/api/records?kind=${kind}`);
  if (!response.ok) throw new Error('The list records could not be read.');
  return response.json();
}

export function StoredList(props: { kind: ListKind; initial_filter?: ListFilter }) {
  return <ListScreen {...props} read={readStoredList} />;
}
