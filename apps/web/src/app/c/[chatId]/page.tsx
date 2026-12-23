import { ConversationScreen } from '../../../components/thread/ConversationScreen';

// F75 — the conversation screen at /c/:chatId. /c/new opens the same screen
// before the first message has made a chat. The screen reads the stored
// conversation from /api/message; no visitor page is served here.

export const dynamic = 'force-dynamic';

export default async function ConversationPage({ params }: { params: Promise<{ chatId: string }> }) {
  const { chatId } = await params;
  const decoded = decodeURIComponent(chatId);
  return <ConversationScreen chatId={decoded === 'new' ? null : decoded} />;
}
