import { frameHref, matchAppRoute } from './access';

// Inside Command Center the session lives in this page's memory only, so a full
// page load to a plain app address (/c/..., /p/...) loses it and lands on
// sign-in. AppFrameRouter connects the app router here while the framed entry
// is open; every app link and programmatic open then stays under /embed.

type Push = (href: string) => void;
let framedPush: Push | null = null;

export function connectFramedRouter(push: Push | null): void {
  framedPush = push;
}

export function openAppHref(href: string): void {
  if (framedPush) framedPush(frameHref(href, true));
  else if (typeof window !== 'undefined') window.location.assign(href);
}

type AppClick = Pick<
  MouseEvent,
  'defaultPrevented' | 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'target' | 'preventDefault'
>;

// A plain click on a link to one of the app's own screens. Anything else
// (another site, a new tab, a download, an address already under /embed) keeps
// the browser's own behaviour.
export function handleFramedClick(event: AppClick, pageUrl: string): void {
  if (!framedPush || event.defaultPrevented || event.button !== 0) return;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = (event.target as Element | null)?.closest?.('a[href]');
  if (!link || link.hasAttribute('download')) return;
  const target = link.getAttribute('target');
  if (target && target !== '_self') return;
  let url: URL;
  try {
    url = new URL(link.getAttribute('href') ?? '', pageUrl);
  } catch {
    return;
  }
  if (url.origin !== new URL(pageUrl).origin || !matchAppRoute(url.pathname)) return;
  event.preventDefault();
  openAppHref(`${url.pathname}${url.search}${url.hash}`);
}
