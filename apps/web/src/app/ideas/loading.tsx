import * as React from 'react';
import { LoadingCard } from '../../components/ui/primitives';

export default function IdeasLoading() {
  return (
    <div className="fs-more" data-screen="ideas">
      <LoadingCard label="Loading ideas" lines={4} />
    </div>
  );
}
