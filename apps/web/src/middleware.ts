import { NextResponse, type NextRequest } from 'next/server';
import { frameAncestorsHeader, type FrameBox } from './lib/auth/frame';
import { fetchPairedFrameBoxesResult } from './lib/auth/frame-boxes';
import { decideRequest, hasSessionTokenFor, requiresPageSession } from './lib/auth/route-policy';
import { SESSION_COOKIE, SESSION_HEADER } from './lib/auth/session-constants';

// The frame rule on every answer names only paired Command Center addresses
// (F96-A4). A page outside the public set and without a session token is sent
// to /sign-in. Framed endpoints (/embed, /api/session pass trade) never read a
// cookie: the token check runs only on pages that need a session, and the pages
// under /embed are drawn from a request whose cookies were taken away here.

export const PAIRED_BOXES_CACHE_MS = 60_000;
let pairedBoxesCache: { boxes: FrameBox[]; checkedAt: number } | null = null;

// Keeps the paired addresses in one module-level cache for a minute. A page asks
// for them fresh, so a box just paired opens and one just removed shuts at once.
// A failed read serves the last good list, or 'none' when there is none.
export async function pairedBoxesForFrame(nowMs: number = Date.now(), fresh = false): Promise<FrameBox[]> {
  if (!fresh && pairedBoxesCache && nowMs - pairedBoxesCache.checkedAt < PAIRED_BOXES_CACHE_MS) {
    return pairedBoxesCache.boxes;
  }
  const read = await fetchPairedFrameBoxesResult();
  if (read.ok) {
    pairedBoxesCache = { boxes: read.boxes, checkedAt: nowMs };
    return read.boxes;
  }
  pairedBoxesCache = { boxes: pairedBoxesCache?.boxes ?? [], checkedAt: nowMs };
  return pairedBoxesCache.boxes;
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
  const pathname = request.nextUrl.pathname;
  // The support pages are never framed, not even by a paired Command Center.
  const boxes =
    pathname === '/health' || pathname === '/admin' || pathname.startsWith('/admin/')
      ? []
      : await pairedBoxesForFrame(Date.now(), !pathname.startsWith('/api/'));
  const csp = frameAncestorsHeader(boxes);
  const method = request.method.toUpperCase();

  const pageNeedsSession = requiresPageSession(pathname);
  const hasSessionToken = pageNeedsSession
    ? hasSessionTokenFor({
        pathname,
        headerToken: request.headers.get(SESSION_HEADER),
        cookieToken: request.cookies.get(SESSION_COOKIE)?.value ?? null,
      })
    : false;

  const decision = decideRequest({ pathname, method, hasSessionToken });
  let response: NextResponse;
  if (decision.kind === 'redirect') {
    const url = request.nextUrl.clone();
    url.pathname = decision.location;
    url.search = '';
    response = NextResponse.redirect(url, 307);
  } else if (pathname === '/embed' || pathname.startsWith('/embed/')) {
    const headers = new Headers(request.headers);
    headers.delete('cookie');
    response = NextResponse.next({ request: { headers } });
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
