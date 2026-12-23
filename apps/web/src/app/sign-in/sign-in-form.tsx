'use client';

import { useState, type FormEvent } from 'react';

// The direct sign-in top page (F96-A6): email, then a one-time code. On a right
// code the server sets one first-party cookie and returns the same session
// shape as the pass; the page then opens the app at /.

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
        window.location.assign('/');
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
      <h1>Sign in to Funnel Studio</h1>
      {step === 'email' ? (
        <form onSubmit={sendCode} method="post" action="/api/session">
          <label htmlFor="sign-in-email">Email address</label>
          <input
            id="sign-in-email"
            name="email"
            type="email"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <button type="submit" disabled={busy}>
            Send my code
          </button>
        </form>
      ) : (
        <form onSubmit={signIn} method="post" action="/api/session">
          <label htmlFor="sign-in-code">Sign-in code</label>
          <input
            id="sign-in-code"
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            required
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <button type="submit" disabled={busy}>
            Sign in
          </button>
        </form>
      )}
      <p role="status">{message}</p>
    </main>
  );
}
