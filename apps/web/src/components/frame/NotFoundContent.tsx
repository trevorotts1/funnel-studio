import * as React from 'react';
import { NOT_FOUND_HEADING } from './access';

// The one answer for an address that is not here (F65, S0). No campaign data.
export function NotFoundContent() {
  return (
    <div className="fs-notfound">
      <h1 className="fs-notfound-title">{NOT_FOUND_HEADING}</h1>
      <p className="fs-muted">This page is not here.</p>
    </div>
  );
}
