// Shared names for the session header (framed path, page memory) and the one
// first-party cookie (top page). Kept free of Node imports so browser code and
// middleware can both use them.

export const SESSION_HEADER = 'x-ufa-session';
export const SESSION_COOKIE = 'ufa_session';

// The header every framed request carries from page memory.
export function frameRequestHeaders(session: { token: string }): Record<string, string> {
  return { [SESSION_HEADER]: session.token };
}
