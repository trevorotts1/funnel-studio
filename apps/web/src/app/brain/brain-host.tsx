'use client';

import * as React from 'react';
import { BrainScreen } from '../../components/brain/BrainScreen';
import { BrainSkillsKnowledge } from '../../components/brain-library/BrainSkillsKnowledge';
import { ConnectionsWindow } from '../../components/connect/ConnectionsWindow';
import { CafSignInWindow } from '../../components/caf-signin/CafSignInWindow';
import {
  fetchConnectionReport,
  setConnectSessionTokenSource,
  type ConnectionReport,
} from '../../lib/connect';
import { getMemorySession } from '../../lib/auth/client';
import { uploadKnowledgeFile } from '../../lib/library';
import { SESSION_HEADER } from '../../lib/auth/session-constants';

// The framed path keeps its session in page memory only; the sign-in window
// carries that token in the session header, as every framed request does.
export function frameSessionHeaders(): Record<string, string> {
  const session = getMemorySession();
  return session ? { 'x-fs-frame': '1', [SESSION_HEADER]: session.token } : {};
}

// S7 — the Brain with F87's Skills and Knowledge tabs, F112's Connections
// window and F104's sign-in window in its slots.
export function BrainHost({ initialTab }: { initialTab: string }) {
  const [signInOpen, setSignInOpen] = React.useState(false);
  const pending = React.useRef<{
    resolve: (report: ConnectionReport) => void;
    reject: (error: Error) => void;
  } | null>(null);

  React.useEffect(() => {
    setConnectSessionTokenSource(() => getMemorySession()?.token ?? null);
    return () => setConnectSessionTokenSource(null);
  }, []);

  const settleSignIn = React.useCallback((error?: Error) => {
    const current = pending.current;
    pending.current = null;
    setSignInOpen(false);
    if (!current) return;
    if (error) current.reject(error);
    else fetchConnectionReport().then(current.resolve, current.reject);
  }, []);

  const linkConvertAndFlow = React.useCallback((): Promise<ConnectionReport> => {
    pending.current?.reject(new Error('The sign-in window was opened again.'));
    return new Promise<ConnectionReport>((resolve, reject) => {
      pending.current = { resolve, reject };
      setSignInOpen(true);
    });
  }, []);

  const connectActions = React.useMemo(() => ({ linkConvertAndFlow }), [linkConvertAndFlow]);
  const signInDone = React.useCallback(() => settleSignIn(), [settleSignIn]);
  const signInClose = React.useCallback(
    () => settleSignIn(new Error('The sign-in window was closed before the sign-in finished.')),
    [settleSignIn],
  );

  return (
    <BrainScreen
      initial_tab={initialTab}
      skills_knowledge={({ active_tab }) => <BrainSkillsKnowledge active_tab={active_tab} on_add_file={uploadKnowledgeFile} />}
      connect_window={({ open, focus, on_close }) => (
        <>
          <ConnectionsWindow
            open={open}
            focus={focus}
            onClose={on_close}
            suspended={signInOpen}
            actions={connectActions}
          />
          {signInOpen ? (
            <CafSignInWindow
              open
              headers={frameSessionHeaders()}
              onDone={signInDone}
              onClose={signInClose}
            />
          ) : null}
        </>
      )}
    />
  );
}
