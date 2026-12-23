// F109 — the admin console page (Design 2, F109-A5).
//
// The server checks the top-page session token before drawing the console:
// only a named BlackCEO account with the second sign-in step (aal2) gets in.
// Everyone else sees "Not found". Every action on the console goes through
// /admin/actions, which checks the same gate again on every request.

import * as React from 'react';
import { cookies, headers } from 'next/headers';
import { SESSION_COOKIE, SESSION_HEADER } from '../../lib/auth/session-constants';
import {
  ADMIN_CONSOLE_PATH,
  authoriseAdminToken,
  getSupportDeps,
  sessionTokenFromCookieValue,
} from '../../lib/support';
import { AdminConsole } from './AdminConsole';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const jar = await cookies();
  const headerToken = (await headers()).get(SESSION_HEADER);
  const token = headerToken ?? sessionTokenFromCookieValue(jar.get(SESSION_COOKIE)?.value);
  const deps = getSupportDeps();
  const auth = deps ? await authoriseAdminToken(token, deps) : null;
  if (!auth || !auth.ok) {
    return (
      <main className="fs-bare-main" data-admin="locked">
        <div className="fs-panel fs-off-card">
          <h1 className="fs-notfound-title">Not found</h1>
          <p className="fs-muted">
            The admin console is only for named BlackCEO accounts with the second sign-in step.
          </p>
        </div>
      </main>
    );
  }
  return <AdminConsole account_id={auth.actor.account_id} console_path={ADMIN_CONSOLE_PATH} />;
}
