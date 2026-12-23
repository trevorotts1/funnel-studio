'use client';

import * as React from 'react';
import { ConversationScreen } from '../../../components/thread/ConversationScreen';
import { decideInChat, makeThreadSlots, useSessionViewer } from '../frame-slots';

// F75 — /c/:chatId with its inner parts: steps (F76), cards and page chip (F77),
// question card (F78), changes bar (F79) and the composer box (F74).
export function ConversationScreenHost({ chatId }: { chatId: string | null }) {
  const viewer = useSessionViewer();
  return (
    <ConversationScreen chatId={chatId} slots={makeThreadSlots()} viewer={viewer} on_decide={decideInChat} />
  );
}
