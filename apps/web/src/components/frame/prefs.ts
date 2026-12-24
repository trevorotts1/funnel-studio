// Look and menu-width preferences (F65). The stored record is screen_prefs
// (docs/CONTRACT.md section 7): look "dark" | "light", menu_width "rail" | "wide".
// As a top page the shell remembers them in one first-party cookie; inside a
// frame it sets and reads no cookie and takes them from the session.

import {
  DEFAULT_LOOK,
  DEFAULT_MENU_WIDTH,
  LOOKS,
  MENU_WIDTHS,
  type Look,
  type MenuWidth,
} from '../ui/tokens';

export type AppearancePrefs = {
  look: Look;
  menu_width: MenuWidth;
};

export const DEFAULT_PREFS: AppearancePrefs = {
  look: DEFAULT_LOOK,
  menu_width: DEFAULT_MENU_WIDTH,
};

export const PREFS_COOKIE = 'fs_prefs';

function isLook(value: unknown): value is Look {
  return typeof value === 'string' && (LOOKS as readonly string[]).includes(value);
}

function isMenuWidth(value: unknown): value is MenuWidth {
  return typeof value === 'string' && (MENU_WIDTHS as readonly string[]).includes(value);
}

export function normalizePrefs(value: Partial<AppearancePrefs> | null | undefined): AppearancePrefs {
  return {
    look: isLook(value?.look) ? value.look : DEFAULT_PREFS.look,
    menu_width: isMenuWidth(value?.menu_width) ? value.menu_width : DEFAULT_PREFS.menu_width,
  };
}

export function mergePrefs(
  base: AppearancePrefs,
  overrides: Partial<AppearancePrefs> | null | undefined,
): AppearancePrefs {
  return {
    look: isLook(overrides?.look) ? overrides.look : base.look,
    menu_width: isMenuWidth(overrides?.menu_width) ? overrides.menu_width : base.menu_width,
  };
}

// The screen_prefs row of F64's tables. An unknown or missing value falls back
// to the dark default; the company's record is never touched here.
export function prefsFromScreenPrefs(
  row: { look?: unknown; menu_width?: unknown } | null | undefined,
): AppearancePrefs {
  return normalizePrefs({ look: row?.look as Look, menu_width: row?.menu_width as MenuWidth });
}

export function serializePrefsValue(prefs: AppearancePrefs): string {
  const clean = normalizePrefs(prefs);
  return JSON.stringify({ look: clean.look, menu_width: clean.menu_width });
}

export function parsePrefsValue(raw: string | null | undefined): AppearancePrefs {
  if (!raw) return DEFAULT_PREFS;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return normalizePrefs({
      look: parsed.look as Look,
      menu_width: parsed.menu_width as MenuWidth,
    });
  } catch {
    return DEFAULT_PREFS;
  }
}

// The stored first-party cookie of a top page, or null when there is none.
// Inside a frame this is never called.
export function cookiePrefs(cookieHeader: string | null | undefined): AppearancePrefs | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (name !== PREFS_COOKIE) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return parsePrefsValue(decodeURIComponent(raw));
    } catch {
      return null;
    }
  }
  return null;
}

export function prefsFromCookieHeader(
  cookieHeader: string | null | undefined,
  frame: boolean,
): AppearancePrefs {
  if (frame) return DEFAULT_PREFS;
  return cookiePrefs(cookieHeader) ?? DEFAULT_PREFS;
}

export type CookieDoc = { cookie: string };

// Inside a frame the cookie is never read. The early return comes before any
// access to doc.cookie, and a test proves it with a getter that throws.
export function readPrefs(doc: CookieDoc | null | undefined, frame: boolean): AppearancePrefs {
  if (frame || !doc) return DEFAULT_PREFS;
  try {
    return prefsFromCookieHeader(doc.cookie, false);
  } catch {
    return DEFAULT_PREFS;
  }
}

export function writePrefs(
  doc: CookieDoc | null | undefined,
  frame: boolean,
  prefs: AppearancePrefs,
): void {
  if (frame || !doc) return;
  const value = encodeURIComponent(serializePrefsValue(prefs));
  try {
    doc.cookie = `${PREFS_COOKIE}=${value}; Path=/; Max-Age=31536000; SameSite=Lax`;
  } catch {
    // A browser with cookies blocked still draws the frame; the choice is not kept.
  }
}

// Stand-in appearance values for the browser test and an outer stand-in frame.
// Never a stored preference: the real app reads screen_prefs from the session.
export function parseQueryPrefs(search: string | null | undefined): Partial<AppearancePrefs> {
  if (!search) return {};
  const params = new URLSearchParams(search);
  const out: Partial<AppearancePrefs> = {};
  const look = params.get('look');
  if (isLook(look)) out.look = look;
  const menu = params.get('menu');
  if (isMenuWidth(menu)) out.menu_width = menu;
  return out;
}
