import * as React from 'react';
import { ResultsScreen } from '../../components/results/ResultsScreen';

// S8 — the Results screen at /results. AppFrame's switch and sign-in gate wrap
// it through layout.tsx; the screen loads the signed-in company's dashboards
// from the dashboards routes and asks F71 for every tile.
export default function ResultsPage() {
  return <ResultsScreen />;
}
