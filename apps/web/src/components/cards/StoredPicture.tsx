'use client';

import * as React from 'react';
import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { apiFetch } from '../../lib/auth/client';
import { defaultFileHref, type FileHref } from '../../lib/cards';

// One stored picture of the signed-in company. Inside Command Center's frame the
// session is a header, which a plain <img src> or download link cannot send, so
// the picture is asked for with the session and shown from memory.
export function useStoredPicture(pictureRef: string, fileHref?: FileHref): { src: string | undefined; failed: boolean } {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const hosted = Boolean(fileHref);

  useEffect(() => {
    if (hosted) return;
    let gone = false;
    let url: string | null = null;
    setLoaded(null);
    setFailed(false);
    void apiFetch(defaultFileHref(pictureRef))
      .then((response) => {
        if (!response.ok) throw new Error('no picture');
        return response.blob();
      })
      .then((blob) => {
        if (gone) return;
        url = URL.createObjectURL(blob);
        setLoaded(url);
      })
      .catch(() => {
        if (!gone) setFailed(true);
      });
    return () => {
      gone = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [hosted, pictureRef]);

  return { src: fileHref ? fileHref(pictureRef) : loaded ?? undefined, failed };
}

export const PICTURE_FAILED_LINE = 'The picture could not be opened.';

export function StoredPicture({
  pictureRef,
  fileHref,
  openLarge,
  ...img
}: Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  pictureRef: string;
  fileHref?: FileHref;
  openLarge?: boolean;
}) {
  const { src, failed } = useStoredPicture(pictureRef, fileHref);
  if (failed) {
    return img['aria-hidden'] ? null : (
      <span className="text-[11px] text-[color:var(--fs-ink-muted)]">{PICTURE_FAILED_LINE}</span>
    );
  }
  const picture = <img src={src} data-picture-ref={pictureRef} {...img} />;
  return openLarge && src ? (
    <a href={src} target="_blank" rel="noreferrer" aria-label={`Open the ${img.alt} in full size`}>
      {picture}
    </a>
  ) : (
    picture
  );
}
