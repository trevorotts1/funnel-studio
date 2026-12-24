// The app switch and the frame's routes (F65, S0). The switch is per company
// and lives in companies.app_on (F64's table, written only by the admin console
// F109). Off by default for every company. With the app off, the root address
// is the one screen below and every other address answers not found.

import { appIsOn, type FrameCompany } from './session';

export const APP_OFF_MESSAGE = 'Funnel Studio is not turned on for your company yet.';
export const NOT_FOUND_HEADING = 'Not found';

export type RouteMatch = {
  slot: string;
  params: Record<string, string>;
};

export type GateResult =
  | { state: 'signed-out'; path: string; embed: boolean }
  | { state: 'off'; path: string; embed: boolean; message: string }
  | { state: 'not-found'; path: string; embed: boolean }
  | { state: 'ok'; path: string; embed: boolean; route: RouteMatch };

// F96 may serve the framed app under /embed; the frame still reads the same
// app routes after that prefix is taken off.
export function splitEmbedPath(pathname: string): { path: string; embed: boolean } {
  const clean = normalizePath(pathname);
  if (clean === '/embed' || clean === '/embed/') return { path: '/', embed: true };
  if (clean.startsWith('/embed/')) return { path: clean.slice('/embed'.length), embed: true };
  return { path: clean, embed: false };
}

// The address of an app link inside the framed entry: '/embed' keeps every
// click on the one framed page so the in-memory session is never lost to a
// full page load.
export function frameHref(href: string, embed: boolean): string {
  if (!embed) return href;
  return href === '/' ? '/embed' : `/embed${href}`;
}

export function normalizePath(input: string | null | undefined): string {
  let path = (input ?? '/').split('?')[0].split('#')[0];
  if (!path.startsWith('/')) path = `/${path}`;
  path = path.replace(/\/{2,}/g, '/');
  if (path.length > 1) path = path.replace(/\/+$/, '');
  return path || '/';
}

const STATIC_ROUTES: Record<string, string> = {
  '/brain': 'screen:brain',
  '/results': 'screen:results',
  '/pages': 'screen:pages',
  '/quizzes': 'screen:quizzes',
  '/tests': 'screen:tests',
  '/leads': 'screen:leads',
  '/ads': 'screen:ads',
  '/alerts': 'screen:alerts',
  '/ideas': 'screen:ideas',
  '/team': 'screen:team',
  '/settings': 'screen:settings',
  '/help': 'screen:help',
};

// The routes of docs/CONTRACT.md section 5 (part-slots): where the frame mounts
// each screen piece.
export function matchAppRoute(pathname: string): RouteMatch | null {
  const path = normalizePath(pathname);
  if (path === '/') return { slot: 'screen:home', params: {} };
  const staticSlot = STATIC_ROUTES[path];
  if (staticSlot) return { slot: staticSlot, params: {} };
  const segments = path.slice(1).split('/');
  if (segments[0] === 'c' && segments.length === 2 && segments[1]) {
    return { slot: 'screen:conversation', params: { chat_id: decodeURIComponent(segments[1]) } };
  }
  if (segments[0] === 'p' && segments.length === 3 && segments[1] && segments[2]) {
    return {
      slot: 'screen:editor',
      params: { campaign: decodeURIComponent(segments[1]), page: decodeURIComponent(segments[2]) },
    };
  }
  if (segments[0] === 'q' && segments.length === 2 && segments[1]) {
    return { slot: 'screen:quiz', params: { quiz_id: decodeURIComponent(segments[1]) } };
  }
  return null;
}

export function resolveAppRoute(
  company: Pick<FrameCompany, 'app_on'> | null | undefined,
  pathname: string,
): GateResult {
  const { path, embed } = splitEmbedPath(pathname);
  if (!company) return { state: 'signed-out', path, embed };
  if (!appIsOn(company)) {
    if (path === '/') return { state: 'off', path, embed, message: APP_OFF_MESSAGE };
    return { state: 'not-found', path, embed };
  }
  const route = matchAppRoute(path);
  if (!route) return { state: 'not-found', path, embed };
  return { state: 'ok', path, embed, route };
}
