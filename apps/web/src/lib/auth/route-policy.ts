// Which routes may answer without a session, and what middleware does with
// each request. Shared by middleware and by the route walk in auth.test.ts.

export const PUBLIC_API_METHODS: Record<string, readonly string[]> = {
  '/api/session': ['POST'],
  '/api/pair': ['POST'],
  '/api/auth/google': ['GET'],
  '/api/auth/google/callback': ['GET'],
};

export const PUBLIC_PAGE_PATHS: readonly string[] = ['/sign-in', '/embed'];

export function normalizePathname(pathname: string): string {
  if (pathname.length > 1 && pathname.endsWith('/')) return pathname.replace(/\/+$/, '');
  return pathname;
}

export function isPublicApiMethod(pathname: string, method: string): boolean {
  const path = normalizePathname(pathname);
  const methods = PUBLIC_API_METHODS[path];
  return methods !== undefined && methods.includes(method.toUpperCase());
}

export function isPublicPagePath(pathname: string): boolean {
  const path = normalizePathname(pathname);
  return PUBLIC_PAGE_PATHS.includes(path) || path.startsWith('/embed/');
}

export function isStaticAssetPath(pathname: string): boolean {
  return pathname.startsWith('/_next/') || pathname === '/favicon.ico' || pathname === '/robots.txt';
}

export function requiresPageSession(pathname: string): boolean {
  return !pathname.startsWith('/api/') && !isPublicPagePath(pathname) && !isStaticAssetPath(pathname);
}

// Only a page that needs a session looks at the session token at all. The
// framed entry (/embed) and the API routes never read a cookie here.
export function hasSessionTokenFor(input: {
  pathname: string;
  headerToken: string | null;
  cookieToken: string | null;
}): boolean {
  if (!requiresPageSession(input.pathname)) return false;
  return Boolean((input.headerToken && input.headerToken.trim()) || input.cookieToken);
}

export type RouteDecision = { kind: 'next' } | { kind: 'redirect'; location: string };

// API routes pass through to their handlers, which check the session first.
// A page that is not public needs a session token; without one it is sent to
// the sign-in page.
export function decideRequest(input: { pathname: string; method: string; hasSessionToken: boolean }): RouteDecision {
  const pathname = normalizePathname(input.pathname);
  if (pathname.startsWith('/api/')) return { kind: 'next' };
  if (isPublicPagePath(pathname) || isStaticAssetPath(pathname)) return { kind: 'next' };
  if (input.hasSessionToken) return { kind: 'next' };
  return { kind: 'redirect', location: '/sign-in' };
}
