'use client';

import * as React from 'react';
import { useEffect, useRef } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { StoredPicture } from '../../../components/cards/StoredPicture';
import { ConversationScreen } from '../../../components/thread/ConversationScreen';
import { Window } from '../../../components/ui/primitives';
import { decideInChat, makeThreadSlots, rememberOpenChat, useSessionViewer } from '../frame-slots';

// F75 — /c/:chatId with its inner parts: steps (F76), cards and page chip (F77),
// question card (F78), changes bar (F79) and the composer box (F74).
export function ConversationScreenHost({ chatId, picture = null }: { chatId: string | null; picture?: string | null }) {
  const viewer = useSessionViewer();
  React.useEffect(() => rememberOpenChat(chatId), [chatId]);
  return (
    <>
      <ConversationScreen chatId={chatId} slots={makeThreadSlots()} viewer={viewer} on_decide={decideInChat} />
      {picture ? <NamedPicture picture={picture} /> : null}
    </>
  );
}

// The picture the address names, over its conversation. Closing takes it off the address, so its link opens it again.
function NamedPicture({ picture }: { picture: string }) {
  const router = useRouter();
  const pathname = usePathname() ?? '/';
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => body.current?.focus(), [picture]); // Escape closes the window only from inside it
  return (
    <Window title="Picture" onClose={() => router.replace(pathname)}>
      <div ref={body} tabIndex={-1}>
        <StoredPicture
          pictureRef={picture}
          alt="Picture the agent made"
          className="block max-h-[70vh] w-full object-contain"
        />
      </div>
    </Window>
  );
}
