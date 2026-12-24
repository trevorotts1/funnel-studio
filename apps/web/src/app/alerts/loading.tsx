import * as React from 'react';
import { LoadingCard } from '../../components/ui/primitives';

export default function AlertsLoading() {
  return (
    <div className="fs-more" data-screen="alerts">
      <LoadingCard label="Loading alerts" lines={4} />
    </div>
  );
}
