'use client';

import * as React from 'react';
import { ConversationScreen } from '../../../components/thread/ConversationScreen';
import { decideInChat, makeThreadSlots, rememberOpenChat, useSessionViewer } from '../frame-slots';

// F75 — /c/:chatId with its inner parts: steps (F76), cards and page chip (F77),
// question card (F78), changes bar (F79) and the composer box (F74).
export function ConversationScreenHost({ chatId }: { chatId: string | null }) {
  const viewer = useSessionViewer();
  React.useEffect(() => rememberOpenChat(chatId), [chatId]);
  return (
    <ConversationScreen chatId={chatId} slots={makeThreadSlots()} viewer={viewer} on_decide={decideInChat} />
  );
}
