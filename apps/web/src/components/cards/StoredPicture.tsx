'use client';

import * as React from 'react';

// A stored picture drawn only through the caller's own file route (F108
// signs its links at fold-in): when the caller supplies no address for the
// stored reference, the card shows the picture's label in words and never
// a stand-in picture or an empty image source.

export type MediaSrcFor = (ref: string) => string | null | undefined;

export function StoredPicture({
  label,
  picture_ref,
  media_src_for,
  img_className,
  box_className,
}: {
  label: string;
  picture_ref: string | null | undefined;
  media_src_for?: MediaSrcFor;
  img_className?: string;
  box_className?: string;
}) {
  if (!picture_ref) return null;
  const src = media_src_for ? media_src_for(picture_ref) : null;
  if (src) {
    return <img src={src} alt={label} className={img_className} />;
  }
  return (
    <div
      role="img"
      aria-label={label}
      className={
        box_className ??
        'flex min-h-[72px] items-center justify-center rounded-[8px] border border-dashed border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)] px-2 text-center text-[11px] text-[color:var(--fs-ink-muted)]'
      }
    >
      <span>{label}</span>
    </div>
  );
}
