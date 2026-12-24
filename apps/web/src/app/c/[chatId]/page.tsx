import * as React from 'react';
import { ConversationScreenHost } from './conversation-host';

// F75 — the conversation screen at /c/:chatId. /c/new opens the same screen
// before the first message has made a chat. The screen reads the stored
// conversation from /api/message; no visitor page is served here.

export const dynamic = 'force-dynamic';

export default async function ConversationPage({
  params,
  searchParams,
}: {
  params: Promise<{ chatId: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { chatId } = await params;
  const { picture } = (await searchParams) ?? {}; // a picture line of the changes bar names it (pictureHref)
  const decoded = decodeURIComponent(chatId);
  return (
    <ConversationScreenHost
      chatId={decoded === 'new' ? null : decoded}
      picture={typeof picture === 'string' && picture.length > 0 ? picture : null}
    />
  );
}
