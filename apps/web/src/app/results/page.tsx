import * as React from 'react';
import { ResultsHost } from './results-host';

// S8 — the Results screen at /results. AppFrame's switch and sign-in gate wrap
// it through layout.tsx; the host mounts F89's Add tile window in the add-tile
// slot with the real F95 tile command door and F75 message sender.
export default function ResultsPage() {
  return <ResultsHost />;
}
