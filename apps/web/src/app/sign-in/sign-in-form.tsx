'use client';

import * as React from 'react';
import { useState, type CSSProperties, type FormEvent } from 'react';
import { BrandMark, Button, Card } from '../../components/ui/primitives';

// The direct sign-in top page (F96-A6): email, then a one-time code. On a right
// code the server sets one first-party cookie and returns the same session
// shape as the pass; the page then opens the app at its base path.

// The base path under which /sign-in is served: '/' at the root, '/base/' under
// a proxy subpath.
export function signInLandingPath(pathname: string): string {
  return `${pathname.replace(/\/sign-in\/?$/, '').replace(/\/+$/, '')}/`;
}

const formStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 'var(--fs-space-sm)',
  width: '100%',
  textAlign: 'left',
};

const fieldStyle: CSSProperties = {
  backgroundColor: 'var(--fs-panel-raised)',
  color: 'var(--fs-ink)',
  border: '1px solid var(--fs-line)',
  borderRadius: 'var(--fs-radius-small)',
  padding: 'var(--fs-space-sm)',
  width: '100%',
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: 'var(--fs-text-title)',
};

export function SignInForm() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  async function sendCode(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
      if (response.ok && data?.ok) {
        setStep('code');
        setMessage(data.message ?? 'If that email is on file, a sign-in code has been sent.');
      } else {
        setMessage(data?.message ?? 'Sign-in codes cannot be sent right now.');
      }
    } catch {
      setMessage('Sign-in is not available right now.');
    } finally {
      setBusy(false);
    }
  }

  async function signIn(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, code }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = (await response.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
      if (response.ok && data?.ok) {
        window.location.assign(signInLandingPath(window.location.pathname));
        return;
      }
      setMessage(data?.message ?? 'That sign-in code is not right.');
    } catch {
      setMessage('Sign-in is not available right now.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main data-sign-in="funnel-studio">
      <Card className="fs-signin-card" style={{ width: '100%', padding: 'var(--fs-space-xl)' }}>
        <BrandMark size={28} />
        <h1 style={titleStyle}>Sign in to Funnel Studio</h1>
        {step === 'email' ? (
          <form onSubmit={sendCode} method="post" action="/api/session" style={formStyle}>
            <label htmlFor="sign-in-email" className="fs-label">
              Email address
            </label>
            <input
              id="sign-in-email"
              name="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              style={fieldStyle}
            />
            <Button type="submit" variant="primary" disabled={busy}>
              Send my code
            </Button>
          </form>
        ) : (
          <form onSubmit={signIn} method="post" action="/api/session" style={formStyle}>
            <label htmlFor="sign-in-code" className="fs-label">
              Sign-in code
            </label>
            <input
              id="sign-in-code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              value={code}
              onChange={(event) => setCode(event.target.value)}
              style={fieldStyle}
            />
            <Button type="submit" variant="primary" disabled={busy}>
              Sign in
            </Button>
          </form>
        )}
        <p role="status" className="fs-muted" style={{ margin: 0 }}>
          {message}
        </p>
      </Card>
    </main>
  );
}
