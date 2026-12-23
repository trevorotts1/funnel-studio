import { NextResponse, type NextRequest } from 'next/server';
import { frameAncestorsHeader } from './lib/auth/frame';
import { fetchPairedFrameBoxes } from './lib/auth/frame-boxes';
import { decideRequest, isPublicPagePath, isStaticAssetPath } from './lib/auth/route-policy';
import { SESSION_COOKIE, SESSION_HEADER } from './lib/auth/session-constants';

// The frame rule on every answer names only paired Command Center addresses
// (F96-A4). A page outside the public set and without a session token is sent
// to /sign-in. Framed endpoints (/embed and the pass trade) never read a cookie.

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const boxes = await fetchPairedFrameBoxes();
  const csp = frameAncestorsHeader(boxes);
  const pathname = request.nextUrl.pathname;
  const method = request.method.toUpperCase();

  let hasSessionToken = false;
  const pageNeedsSession =
    !pathname.startsWith('/api/') && !isPublicPagePath(pathname) && !isStaticAssetPath(pathname);
  if (pageNeedsSession) {
    const headerToken = request.headers.get(SESSION_HEADER);
    hasSessionToken = Boolean((headerToken && headerToken.trim()) || request.cookies.get(SESSION_COOKIE)?.value);
  }

  const decision = decideRequest({ pathname, method, hasSessionToken });
  let response: NextResponse;
  if (decision.kind === 'redirect') {
    const url = request.nextUrl.clone();
    url.pathname = decision.location;
    url.search = '';
    response = NextResponse.redirect(url, 307);
  } else {
    response = NextResponse.next();
  }
  response.headers.set('Content-Security-Policy', csp);
  response.headers.set('X-Content-Type-Options', 'nosniff');
  return response;
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
