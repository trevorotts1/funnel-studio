'use client';

import * as React from 'react';
import { useState } from 'react';
import { Download, Expand } from 'lucide-react';
import type { FileHref, PicturePayload } from '../../lib/cards';
import { Window } from '../ui/primitives';
import { PICTURE_FAILED_LINE, useStoredPicture } from './StoredPicture';

// S4 — a picture the agent made (F66's picture card): large, with its caption
// on it; on hover or focus Open larger, a download button and its size.

export type PictureBodyProps = {
  payload: PicturePayload;
  fileHref?: FileHref;
};

export function pictureSizeWords(payload: PicturePayload): string {
  return `${payload.width} by ${payload.height} pixels, ${payload.bytes} bytes`;
}

export function PictureBody({ payload, fileHref }: PictureBodyProps) {
  const [open, setOpen] = useState(false);
  const { src: href, failed } = useStoredPicture(payload.media_ref, fileHref);
  const caption = payload.caption || 'Picture';
  const size = pictureSizeWords(payload);

  return (
    <figure className="group relative m-0 flex flex-col gap-1" data-picture-ref={payload.media_ref}>
      <div className="relative overflow-hidden rounded-[8px] border border-[color:var(--fs-line)] bg-[color:var(--fs-panel-raised)]">
        {failed ? (
          <p className="fs-muted m-0 p-2 text-[11px]">{PICTURE_FAILED_LINE}</p>
        ) : (
          <img src={href} alt={payload.caption || 'Picture the agent made'} className="block max-h-[360px] w-full object-contain" />
        )}
        {payload.caption ? (
          <figcaption className="absolute inset-x-0 bottom-0 bg-[color:var(--fs-panel)] px-2 py-1 text-[11px] text-[color:var(--fs-ink)]">
            {payload.caption}
          </figcaption>
        ) : null}
      </div>
      {failed ? null : <div className="flex flex-wrap items-center gap-2 opacity-100 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
        <button
          type="button"
          className="fs-btn"
          aria-label={`Open ${caption} larger`}
          onClick={() => setOpen(true)}
        >
          <Expand size={14} aria-hidden="true" />
          Open larger
        </button>
        <a className="fs-btn" href={href} download={payload.caption || payload.media_ref} aria-label={`Download ${caption}`}>
          <Download size={14} aria-hidden="true" />
          Download
        </a>
        <span className="fs-muted text-[11px]">{size}</span>
      </div>}

      <Window
        title={caption}
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <span className="fs-muted text-[11px]">{size}</span>
            <a className="fs-btn" href={href} download={payload.caption || payload.media_ref}>
              Download
            </a>
          </>
        }
      >
        <img src={href} alt={payload.caption || 'Picture the agent made'} className="block max-h-[70vh] w-full object-contain" />
      </Window>
    </figure>
  );
}
