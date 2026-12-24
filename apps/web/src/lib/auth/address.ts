// https address helpers shared by pairing, pass, frame and the app's own address.

export function httpsOrigin(input: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// The address without a trailing slash, query or hash. Used to compare the
// audience of a pass with the app's own address.
export function normalizedAddress(input: string): string | null {
  const origin = httpsOrigin(input);
  if (!origin) return null;
  try {
    const url = new URL(input);
    const path = url.pathname.replace(/\/+$/, '');
    return origin + path;
  } catch {
    return null;
  }
}

export function sameAppAddress(a: string, b: string): boolean {
  const left = normalizedAddress(a);
  const right = normalizedAddress(b);
  return left !== null && right !== null && left === right;
}
