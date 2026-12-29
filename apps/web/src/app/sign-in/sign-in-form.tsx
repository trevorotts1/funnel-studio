'use client';

import * as React from 'react';
import { useState, type CSSProperties, type FormEvent } from 'react';
import { BrandMark, Button, Card } from '../../components/ui/primitives';
import type { SecondStep } from '../../lib/auth/second-step';

// The direct sign-in top page (F96-A6): email, then a one-time code. On a right
// code the server sets one first-party cookie and returns the same session
// shape as the pass; the page then opens the app at its base path.

// The base path under which /sign-in is served: '/' at the root, '/base/' under
// a proxy subpath.
export function signInLandingPath(pathname: string): string {
  return `${pathname.replace(/\/sign-in\/?$/, '').replace(/\/+$/, '')}/`;
}

// What the page says when Google sign-in came back without signing anybody in.
export function googleReasonLine(reason: string): string {
  if (reason === 'not_member') return 'That Google account is not on file. Use the email code for an existing account.';
  if (reason === 'second_step_required') return 'Use the email code to finish the second sign-in step.';
  if (reason === 'google_unavailable') return 'Google sign-in is not available right now. Use the email code.';
  return 'Google sign-in could not be completed. Try again or use the email code.';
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

type Answer = { ok?: boolean; message?: string; refusal?: string; second_step?: SecondStep } | null;

// A named support account's second step (F109-A5). The first time it also shows
// the key to put in the authenticator app.
export function SecondStepForm({
  setup,
  code,
  busy,
  onCode,
  onSubmit,
}: {
  setup: SecondStep['setup'];
  code: string;
  busy: boolean;
  onCode: (code: string) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}) {
  return (
    <form onSubmit={onSubmit} method="post" action="/api/session" style={formStyle}>
      {setup ? (
        <>
          <p style={{ margin: 0 }}>
            Set up your second sign-in step. Open an authenticator app on your phone, add an account and scan this
            picture.
          </p>
          <img
            src={setup.qr_code}
            alt="Picture to scan with your authenticator app. The same key is written below."
            style={{
              alignSelf: 'center',
              width: '100%',
              maxWidth: 220,
              // Phone cameras need a light edge around the picture in the dark look too.
              backgroundColor: 'var(--fs-paper)',
              padding: 'var(--fs-space-sm)',
            }}
          />
          <p style={{ margin: 0 }}>
            Cannot scan it? Type this key into the app: <code style={{ overflowWrap: 'anywhere' }}>{setup.secret}</code>
          </p>
        </>
      ) : null}
      <label htmlFor="second-step-code" className="fs-label">
        Code from your authenticator app
      </label>
      <input
        id="second-step-code"
        name="code"
        inputMode="numeric"
        autoComplete="one-time-code"
        required
        value={code}
        onChange={(event) => onCode(event.target.value)}
        style={fieldStyle}
      />
      <Button type="submit" variant="primary" disabled={busy}>
        Continue
      </Button>
    </form>
  );
}

export function SignInForm() {
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [second, setSecond] = useState<SecondStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  React.useEffect(() => {
    const reason = new URLSearchParams(window.location.search).get('google');
    if (reason) setMessage(googleReasonLine(reason));
  }, []);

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
        body: JSON.stringify(second ? { second_step: second.token, code } : { email, code }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const data = (await response.json().catch(() => null)) as Answer;
      if (response.ok && data?.second_step) {
        setSecond(data.second_step);
        setCode('');
        setMessage('One more step: the code from your authenticator app.');
        return;
      }
      if (response.ok && data?.ok) {
        if (second) window.location.assign(`${signInLandingPath(window.location.pathname)}admin`);
        else window.location.assign(signInLandingPath(window.location.pathname));
        return;
      }
      if (second) {
        setCode('');
        if (['second_step_expired', 'sign_in_locked', 'not_member'].includes(data?.refusal ?? '')) {
          setSecond(null);
          setStep('email');
        }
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
        {second ? (
          <SecondStepForm setup={second.setup} code={code} busy={busy} onCode={setCode} onSubmit={signIn} />
        ) : step === 'email' ? (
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
            <Button
              type="button"
              disabled={busy}
              onClick={() =>
                window.location.assign(
                  `${window.location.pathname.replace(/\/sign-in\/?$/, '').replace(/\/+$/, '')}/api/auth/google`,
                )
              }
            >
              Sign in with Google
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
