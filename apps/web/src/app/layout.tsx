import type { Metadata, Viewport } from 'next';
import * as React from 'react';
import type { ReactNode } from 'react';
import './globals.css';
import { AppFrameRouter } from '../components/frame/AppFrameRouter';
import { BoardStripSlot } from '../components/board-strip/BoardStripSlot';
import { SetupPill } from '../components/more/SetupPill';
import { ChatListSlot, DockedAgentSlot } from './c/frame-slots';
import { TOKEN_CSS } from '../components/ui/tokens';

export const metadata: Metadata = {
  title: 'Funnel Studio',
  description: 'Funnel Studio, the app of Ultimate Funnel AI.',
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" data-look="dark">
      <body>
        <style id="fs-tokens" dangerouslySetInnerHTML={{ __html: TOKEN_CSS }} />
        <AppFrameRouter
          slots={{
            'chat-list': <ChatListSlot />,
            'setup-pill': <SetupPill />,
            'docked-agent': <DockedAgentSlot />,
            'board-strip': <BoardStripSlot />,
          }}
        >
          {children}
        </AppFrameRouter>
      </body>
    </html>
  );
}
