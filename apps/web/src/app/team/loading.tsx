import * as React from 'react';
import { LoadingCard } from '../../components/ui/primitives';

export default function TeamLoading() {
  return (
    <div className="fs-more" data-screen="team">
      <LoadingCard label="Loading team" lines={3} />
    </div>
  );
}
