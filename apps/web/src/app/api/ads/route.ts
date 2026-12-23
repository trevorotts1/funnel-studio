import { getAuthDeps } from '../../../lib/auth/server';
import type { SessionVerifier } from '../../../lib/auth/issuer';
import { authenticateRequest, jsonResponse } from '../../../lib/auth/http';
import { readSessionCookieToken, readSessionHeader } from '../../../lib/auth/session';
import {
  adsForCompany,
  currentAdsSource,
  storedAdsSchema,
  type AdsSource,
  type AdView,
} from '../../../lib/ads';
import { engineAdsSource } from '../../../lib/ads-engine';

// F78 — GET /api/ads: this company's stored ads for the ad picker.
//
// The caller must be signed in. The company always comes from the verified
// session, never from the request. The route reads only the stored-records
// source and never calls an ad platform; it sets no cookie.

export type AdsRouteDeps = {
  verifier: SessionVerifier;
  source: AdsSource;
};

export function makeAdsRoute(getDeps: () => AdsRouteDeps | null) {
  async function GET(request: Request): Promise<Response> {
    const frame = request.headers.get('x-fs-frame') === '1';
    const headerToken = readSessionHeader(request);
    const cookieToken = frame || headerToken ? null : readSessionCookieToken(request);
    if (!headerToken && !cookieToken) {
      return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
    }
    const deps = getDeps();
    if (!deps) {
      return jsonResponse(
        { ok: false, refusal: 'ads_unavailable', message: 'Ads are not available right now.' },
        503,
      );
    }
    const found = await authenticateRequest(request, deps.verifier, { allowCookie: !frame });
    if (!found.ok) {
      return jsonResponse({ ok: false, refusal: found.refusal, message: found.message }, 401);
    }
    try {
      const stored = await deps.source.listCompanyAds(found.claims.company_id, {
        userId: found.claims.owner_id,
        companyId: found.claims.company_id,
        role: found.claims.role,
      });
      const parsed = storedAdsSchema.safeParse(stored);
      if (!parsed.success) {
        return jsonResponse(
          { ok: false, refusal: 'ads_unreadable', message: 'The stored ad records could not be read.' },
          502,
        );
      }
      const ads: AdView[] = adsForCompany(parsed.data.ads, found.claims.company_id);
      return jsonResponse(
        { ok: true, ads, unlinked_platforms: parsed.data.unlinked_platforms },
        200,
      );
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'ads_unavailable', message: 'Ads are not available right now.' },
        503,
      );
    }
  }

  return { GET };
}

export function getAdsRouteDeps(): AdsRouteDeps | null {
  const source = currentAdsSource() ?? engineAdsSource;
  const auth = getAuthDeps();
  if (!auth) return null;
  return { verifier: auth.verifier, source };
}

export const dynamic = 'force-dynamic';

const route = makeAdsRoute(getAdsRouteDeps);

export const GET = route.GET;
