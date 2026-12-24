// F111 — today's limits for the signed-in company (TodayLimits part, F111-A1).
//
// The company comes from the verified session only. The answer holds today's
// use, the company's caps, the rows to draw, and the plain line when a cap is
// reached.

import { authenticateRequest, jsonResponse } from '../../../lib/auth/http';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import { easternDay, type JobStore } from '../../../lib/jobs';
import {
  RESET_LINE,
  dailyLimitPlainLine,
  resolveDailyLimits,
  todayLimitsLines,
  type DailyLimitOptions,
} from '../../../lib/limits';

export type TodayLimitsDeps = {
  verifier: SessionVerifier | null;
  store: Pick<JobStore, 'getDailyUsage'> | null;
  now?: () => Date;
  limitOptions?: DailyLimitOptions;
};

export function makeTodayLimitsHandler(deps: TodayLimitsDeps): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (!readSessionHeader(request) && !readSessionCookieToken(request)) {
      return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
    }
    if (!deps.verifier || !deps.store) {
      return jsonResponse({ ok: false, message: "Today's limits are not available right now." }, 503);
    }
    const found = await authenticateRequest(request, deps.verifier, { allowCookie: true });
    if (!found.ok) {
      return jsonResponse({ ok: false, refusal: found.refusal, message: found.message }, 401);
    }
    try {
      const now = (deps.now ?? (() => new Date()))();
      const day = easternDay(now);
      const usage = await deps.store.getDailyUsage(found.claims.company_id, day);
      const limits = resolveDailyLimits(found.claims.company_id, deps.limitOptions);
      const rows = todayLimitsLines(limits, usage);
      return jsonResponse({
        ok: true,
        day,
        usage,
        limits,
        rows,
        plain_line: dailyLimitPlainLine(rows),
        reset_line: RESET_LINE,
      });
    } catch {
      return jsonResponse({ ok: false, message: "Today's limits could not be read right now." }, 503);
    }
  };
}
