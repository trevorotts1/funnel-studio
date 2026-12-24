import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

import {
  APP_OFF_MESSAGE,
  frameHref,
  matchAppRoute,
  normalizePath,
  resolveAppRoute,
  splitEmbedPath,
} from '../../src/components/frame/access';
import { AppFrame } from '../../src/components/frame/AppFrame';
import EmbedPage from '../../src/app/embed/[[...path]]/page';
import { EmbedFrame } from '../../src/app/embed/embed-frame';
import HomePage from '../../src/app/page';
import BrainPage from '../../src/app/brain/page';
import PagesPage from '../../src/app/pages/page';
import ConversationPage from '../../src/app/c/[chatId]/page';
import PageEditorRoute from '../../src/app/p/[campaign]/[page]/page';
import QuizPage from '../../src/app/q/[quiz]/page';
import ResultsPage from '../../src/app/results/page';
import { SettingsScreen } from '../../src/components/more/SettingsScreen';
import { NotFoundContent } from '../../src/components/frame/NotFoundContent';
import {
  keepPrefs,
  loadFrameSession,
  watchFrameSession,
} from '../../src/components/frame/AppFrameRouter';
import { makeSetupRoute, type ScreenPrefsStore } from '../../src/components/more/server';
import { DEFAULT_SCREEN_PREFS } from '../../src/lib/setup';
import type { AuthDeps } from '../../src/lib/auth/deps';
import { setMemorySession } from '../../src/lib/auth/client';
import { SESSION_COOKIE } from '../../src/lib/auth/session-constants';
import { frameSessionAnswerSchema } from '../../src/lib/auth/session-answer';
import { makeSessionRoute } from '../../src/lib/auth/session-route';
import { MemoryAuthStore } from '../../src/lib/auth/store';
import {
  DEFAULT_PREFS,
  PREFS_COOKIE,
  cookiePrefs,
  mergePrefs,
  parsePrefsValue,
  parseQueryPrefs,
  prefsFromCookieHeader,
  prefsFromScreenPrefs,
  readPrefs,
  serializePrefsValue,
  writePrefs,
  type AppearancePrefs,
} from '../../src/components/frame/prefs';
import {
  SESSION_ROUTE,
  appIsOn,
  hasPairedCommandCenter,
  parseFrameSession,
  sessionRequestInit,
  type FrameCompany,
} from '../../src/components/frame/session';
import { LookChoice } from '../../src/components/ui/primitives';
import {
  COLOURS,
  DEFAULT_LOOK,
  DEFAULT_MENU_WIDTH,
  LOOKS,
  MENU_WIDTHS,
  PHONE_BREAKPOINT,
  SIZES,
  SPACING,
  TOKEN_CSS,
  TYPE_SCALE,
  isPhoneWidth,
} from '../../src/components/ui/tokens';
import {
  COMING_IN_BUILD,
  NAV_ENTRIES,
  NAV_GROUPS,
  NAV_TOP,
  activeEntryForPath,
  isEntryFolded,
} from '../../src/lib/nav';
import { PARTS, foldedSlots, isPartAvailable, type ScreenPart } from '../../src/lib/parts';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const srcDir = join(webRoot, 'src');
const docsFile = join(repoRoot, 'docs/FUNNEL-STUDIO.md');
const browserDir = join(webRoot, 'tests/browser');
const playwrightConfigFile = join(webRoot, 'playwright.config.ts');
const browserSpecFile = join(browserDir, 'funnel-studio.spec.ts');
const sessionAnswerFile = join(webRoot, 'tests/fixtures/session-answer.json');
const TOKEN_FILE = resolve(srcDir, 'components/ui/tokens.ts');

const ON_COMPANY: FrameCompany = {
  company_id: 'company_demo',
  company_name: 'Sample Bakery Co.',
  app_on: true,
  paired_command_center_url: null,
  owner_label: 'Owner Demo',
};
const OFF_COMPANY: FrameCompany = { ...ON_COMPANY, app_on: false };

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

function renderFrame(
  props: Partial<Parameters<typeof AppFrame>[0]> = {},
): string {
  return renderToStaticMarkup(
    createElement(AppFrame, {
      session: { company: ON_COMPANY, setup_done: 3 },
      pathname: '/',
      slots: { 'screen:home': createElement('p', null, 'Home stand-in') },
      ...props,
    }),
  );
}

// ---------------------------------------------------------------------------
// F65-A1 — the app switch is read from the company's record, never a box.
// ---------------------------------------------------------------------------

test('F65-A1: app off shows the one screen at / and not found at every other address; app on opens home', () => {
  assert.equal(APP_OFF_MESSAGE, 'Funnel Studio is not turned on for your company yet.');

  const offRoot = resolveAppRoute(OFF_COMPANY, '/');
  assert.equal(offRoot.state, 'off');
  if (offRoot.state === 'off') assert.equal(offRoot.message, APP_OFF_MESSAGE);

  for (const path of ['/team', '/results', '/c/chat_demo_1', '/brain', '/not-here']) {
    assert.equal(resolveAppRoute(OFF_COMPANY, path).state, 'not-found', `${path} is not found when off`);
  }

  const onRoot = resolveAppRoute(ON_COMPANY, '/');
  assert.equal(onRoot.state, 'ok');
  if (onRoot.state === 'ok') {
    assert.equal(onRoot.route.slot, 'screen:home');
    assert.deepEqual(onRoot.route.params, {});
  }
  assert.equal(resolveAppRoute(ON_COMPANY, '/team').state, 'ok');
  assert.equal(resolveAppRoute(ON_COMPANY, '/not-here').state, 'not-found');

  // The switch is the company's own boolean record and nothing else.
  assert.equal(appIsOn(ON_COMPANY), true);
  assert.equal(appIsOn(OFF_COMPANY), false);
  assert.equal(appIsOn(null), false);
  assert.equal(appIsOn({ app_on: 'true' as unknown as boolean }), false, 'a string is not the switch');
  assert.equal(appIsOn({ app_on: 1 as unknown as boolean }), false);
  const boxSaysOn = { ...OFF_COMPANY, box_app_on: true } as FrameCompany;
  assert.equal(appIsOn(boxSaysOn), false, 'a box flag never switches the app on');
  assert.equal(parseFrameSession({ company: { ...OFF_COMPANY, app_on: 'yes' } }), null, 'malformed record is signed out');

  const offHtml = renderFrame({ session: { company: OFF_COMPANY }, pathname: '/' });
  assert.ok(offHtml.includes('Funnel Studio is not turned on for your company yet.'));
  assert.ok(!offHtml.includes('aria-label="Main menu"'));
  assert.ok(!offHtml.includes('fs-account'));

  const onHtml = renderFrame({ session: { company: ON_COMPANY } });
  assert.ok(onHtml.includes('Home stand-in'));
  assert.ok(onHtml.includes('aria-label="Main menu"'));
  assert.ok(!onHtml.includes(APP_OFF_MESSAGE));

  const offOther = renderFrame({ session: { company: OFF_COMPANY }, pathname: '/team' });
  assert.ok(offOther.includes('Not found'));
  assert.ok(!offOther.includes(APP_OFF_MESSAGE));
  assert.ok(!offOther.includes('aria-label="Main menu"'));
});

// ---------------------------------------------------------------------------
// F65-A2 — top entry, four groups, thirteen entries in S1 order; rail, wide,
// and the choice survives a reload.
// ---------------------------------------------------------------------------

test('F65-A2: the menu has the top entry, four groups and thirteen entries in S1 order', () => {
  assert.equal(NAV_TOP.label, 'Your agent');
  assert.deepEqual(
    NAV_GROUPS.map((group) => group.label),
    ['Know', 'Traffic', 'Funnels', 'Workspace'],
  );
  assert.deepEqual(
    NAV_GROUPS.map((group) => group.entries.map((entry) => entry.label)),
    [
      ['Team', 'Ideas', 'Alerts'],
      ['Ads'],
      ['Results', 'Pages', 'Quizzes', 'Tests', 'Leads'],
      ['Brain', 'Settings', 'Help'],
    ],
  );
  assert.deepEqual(
    NAV_ENTRIES.map((entry) => entry.label),
    ['Your agent', 'Team', 'Ideas', 'Alerts', 'Ads', 'Results', 'Pages', 'Quizzes', 'Tests', 'Leads', 'Brain', 'Settings', 'Help'],
  );
  assert.equal(NAV_ENTRIES.length, 13);

  assert.equal(activeEntryForPath('/c/chat_demo_1'), 'agent');
  assert.equal(activeEntryForPath('/c/new'), 'agent');
  assert.equal(activeEntryForPath('/p/run_demo_1/parents'), 'pages');
  assert.equal(activeEntryForPath('/q/quiz_demo_1'), 'quizzes');
  assert.equal(activeEntryForPath('/brain'), 'brain');
  assert.equal(activeEntryForPath('/'), null);

  const wide = renderFrame({ session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'wide' }, setup_done: 3 } });
  const rail = renderFrame({ session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'rail' }, setup_done: 3 } });
  assert.ok(wide.includes('fs-menu-wide'));
  assert.ok(rail.includes('fs-menu-rail'));

  for (const [name, html] of [['wide', wide], ['rail', rail]] as const) {
    let last = -1;
    for (const group of NAV_GROUPS) {
      const at = html.indexOf(`fs-nav-group-label">${group.label}<`);
      assert.ok(at > last, `${name}: group ${group.label} in order`);
      last = at;
    }
    last = -1;
    for (const entry of NAV_ENTRIES) {
      const at = html.indexOf(`fs-nav-entry-label">${entry.label}<`);
      assert.ok(at > last, `${name}: entry ${entry.label} in order`);
      last = at;
    }
    assert.ok(html.includes('Setup 3 of 8'), `${name}: setup pill`);
    assert.ok(html.includes('fs-account'), `${name}: account chip`);
  }

  // Folded slots and greyed entries are computed from PARTS, never a frozen list or count.
  // The expected names are computed from PARTS, never written in by hand.
  const folded = foldedSlots(PARTS);
  assert.deepEqual(
    [...folded].sort(),
    [...new Set(PARTS.filter(isPartAvailable).map((part) => part.slot))].sort(),
    'folded slots are exactly the available parts',
  );
  const foldedEntries = NAV_ENTRIES.filter((entry) => isEntryFolded(entry, folded));
  const greyedEntries = NAV_ENTRIES.filter((entry) => !isEntryFolded(entry, folded));
  assert.equal(foldedEntries.length + greyedEntries.length, NAV_ENTRIES.length);
  assert.ok(foldedEntries.length > 0, 'at least one menu entry is live');

  function entryOpening(html: string, label: string): string {
    const at = html.indexOf(`fs-nav-entry-label">${label}<`);
    assert.ok(at >= 0, `entry ${label} is drawn`);
    const start = Math.max(
      html.lastIndexOf('class="fs-nav-entry ', at),
      html.lastIndexOf('class="fs-nav-entry"', at),
    );
    return html.slice(Math.max(0, start), at);
  }

  function assertMatchesParts(html: string) {
    assert.equal(
      (html.match(/fs-nav-entry-disabled/g) ?? []).length,
      greyedEntries.length,
      'the number of greyed entries equals the entries PARTS does not fold',
    );
    for (const entry of greyedEntries) {
      const opening = entryOpening(html, entry.label);
      assert.ok(opening.includes('fs-nav-entry-disabled'), `${entry.label} is greyed`);
      assert.ok(opening.includes(`title="${COMING_IN_BUILD}"`), `${entry.label} names the reason in its title`);
      assert.ok(
        opening.includes(`aria-description="${COMING_IN_BUILD}"`),
        `${entry.label} names the reason for screen readers`,
      );
      assert.ok(!opening.includes('href='), `${entry.label} greyed entry is not a link`);
    }
    for (const entry of foldedEntries) {
      const opening = entryOpening(html, entry.label);
      assert.ok(!opening.includes('fs-nav-entry-disabled'), `${entry.label} folded entry is not greyed`);
      assert.ok(opening.includes(`href="${entry.href}"`), `${entry.label} folded entry is a link`);
    }
    assert.ok(!html.includes('fs-coming'), 'coming in this build is not a second visible line');
  }

  for (const [name, html] of [['rail', rail], ['wide', wide]] as const) {
    for (const entry of foldedEntries) {
      assert.ok(html.includes(`href="${entry.href}"`), `${name}: folded entry ${entry.label} is a live link`);
    }
    for (const entry of greyedEntries) {
      assert.ok(!html.includes(`href="${entry.href}"`), `${name}: greyed entry ${entry.label} is not a link`);
    }
    assert.equal(
      (html.match(/fs-nav-entry-disabled/g) ?? []).length,
      greyedEntries.length,
      `${name}: one greyed label per unfolded entry`,
    );
    assert.equal(
      html.includes(COMING_IN_BUILD),
      greyedEntries.length > 0,
      `${name}: coming-in-this-build only while an entry is greyed`,
    );
  }
  assertMatchesParts(rail);
  assertMatchesParts(wide);

  // A mixed parts list proves every folded entry links and every other entry is greyed.
  const mixedParts: ScreenPart[] = [
    ...PARTS.filter((part) => !part.slot.startsWith('screen:')),
    ...NAV_ENTRIES.slice(0, 3).map((entry) => ({
      piece: 'Fxx',
      screen: 'Sx',
      slot: entry.slot,
      path: entry.href,
      label: entry.label,
    })),
  ];
  const mixedHtml = renderFrame({ session: { company: ON_COMPANY }, parts: mixedParts });
  const mixedFolded = foldedSlots(mixedParts);
  const mixedOpen = NAV_ENTRIES.filter((entry) => isEntryFolded(entry, mixedFolded));
  const mixedGreyed = NAV_ENTRIES.filter((entry) => !isEntryFolded(entry, mixedFolded));
  assert.deepEqual(
    mixedOpen.map((entry) => entry.label),
    NAV_ENTRIES.slice(0, 3).map((entry) => entry.label),
  );
  assert.equal((mixedHtml.match(/fs-nav-entry-disabled/g) ?? []).length, mixedGreyed.length);
  assert.ok(mixedHtml.includes(COMING_IN_BUILD), 'a greyed entry says coming in this build');
  for (const entry of mixedOpen) {
    assert.ok(entryOpening(mixedHtml, entry.label).includes(`href="${entry.href}"`), `${entry.label} folded in a mixed list links`);
  }
  for (const entry of mixedGreyed) {
    assert.ok(entryOpening(mixedHtml, entry.label).includes('fs-nav-entry-disabled'), `${entry.label} stays greyed in a mixed list`);
  }

  // With every slot folded in, each entry is a link in the same order.
  const foldedParts: ScreenPart[] = [
    { piece: 'F65', screen: 'S0', slot: 'frame', path: '/', label: 'The frame' },
    ...NAV_ENTRIES.map((entry) => ({
      piece: 'Fxx',
      screen: 'Sx',
      slot: entry.slot,
      path: entry.href,
      label: entry.label,
    })),
  ];
  const allFolded = foldedSlots(foldedParts);
  assert.equal(isEntryFolded(NAV_TOP, allFolded), true);
  const foldedHtml = renderFrame({ session: { company: ON_COMPANY }, parts: foldedParts });
  assert.ok(!foldedHtml.includes('fs-nav-entry-disabled'));
  assert.ok(!foldedHtml.includes(COMING_IN_BUILD));
  for (const entry of NAV_ENTRIES) {
    assert.ok(foldedHtml.includes(`href="${entry.href}"`), `folded entry ${entry.label} links`);
  }
  assert.equal((foldedHtml.match(/fs-nav-entry-label/g) ?? []).length, 13);
});

test('F65-A2: the menu-width choice is remembered per person and survives a reload', () => {
  let jar = '';
  const doc = {
    get cookie() {
      return jar;
    },
    set cookie(value: string) {
      jar = value;
    },
  };
  assert.deepEqual(readPrefs(doc, false), DEFAULT_PREFS);
  writePrefs(doc, false, { look: 'dark', menu_width: 'wide' });
  assert.ok(jar.startsWith(`${PREFS_COOKIE}=`));
  assert.deepEqual(readPrefs(doc, false), { look: 'dark', menu_width: 'wide' });

  const value = serializePrefsValue({ look: 'light', menu_width: 'wide' });
  assert.deepEqual(parsePrefsValue(value), { look: 'light', menu_width: 'wide' });
  assert.deepEqual(parsePrefsValue('not-json'), DEFAULT_PREFS);
  assert.deepEqual(prefsFromScreenPrefs({ look: 'light', menu_width: 'wide' }), { look: 'light', menu_width: 'wide' });
  assert.deepEqual(prefsFromScreenPrefs({ look: 'night', menu_width: 'huge' }), DEFAULT_PREFS);
  assert.deepEqual(mergePrefs(DEFAULT_PREFS, { menu_width: 'wide' }), { look: 'dark', menu_width: 'wide' });
  assert.deepEqual(parseQueryPrefs('?look=light&menu=wide'), { look: 'light', menu_width: 'wide' });
  assert.deepEqual(parseQueryPrefs('?look=blue&menu=x'), {});
  assert.deepEqual(cookiePrefs(`other=1; ${PREFS_COOKIE}=${encodeURIComponent(value)}`), { look: 'light', menu_width: 'wide' });
});

test('F65-A2: the account chip is a button that opens the menu holding LookChoice', () => {
  const html = renderFrame({ session: { company: ON_COMPANY, prefs: { look: 'light', menu_width: 'wide' } } });
  const chipTag = html.match(/<button[^>]*class="fs-account-chip"[^>]*>/)?.[0] ?? '';
  assert.ok(chipTag.length > 0, 'the account chip is a button');
  assert.ok(chipTag.includes('type="button"'));
  assert.ok(chipTag.includes('aria-haspopup="dialog"'));
  assert.ok(chipTag.includes('aria-expanded="false"'));
  assert.ok(chipTag.includes('aria-controls="fs-menu-account"'));
  const panelTag = html.match(/<section[^>]*id="fs-menu-account"[^>]*>/)?.[0] ?? '';
  assert.ok(panelTag.length > 0, 'the account chip opens its own account menu');
  assert.ok(panelTag.includes('role="dialog"'));
  assert.match(html, /class="fs-window-overlay"[^>]*hidden=""/);
  const panel = html.slice(html.indexOf('id="fs-menu-account"'));
  assert.ok(panel.includes('fs-look-choice'), 'LookChoice is mounted in the account menu');
  assert.ok(panel.includes('value="dark"') && panel.includes('value="light"'));
  assert.match(panel, /value="light"[^>]*checked|checked=""[^>]*value="light"/);
});

test('F65-A2: the setup pill links to the setup screen only when its part is folded', () => {
  const hasPillLink = (html: string, href: string) =>
    [...html.matchAll(/<a[^>]*>/g)].some(
      (match) => match[0].includes('class="fs-pill"') && match[0].includes(`href="${href}"`),
    );
  const unfolded = renderFrame({ session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'wide' } } });
  const pillTag = unfolded.match(/<span[^>]*class="fs-pill"[^>]*>/)?.[0] ?? '';
  assert.ok(pillTag.length > 0, 'unfolded setup pill is a plain label');
  assert.ok(pillTag.includes('style="cursor:default"'), 'plain label has no pointer cursor');
  assert.ok(!hasPillLink(unfolded, '/settings'), 'an unfolded setup pill is not a link');

  const setupPart: ScreenPart = { piece: 'F91', screen: 'S1', slot: 'setup-pill', path: '/settings', label: 'Setup' };
  const foldedParts: ScreenPart[] = [...PARTS, setupPart];
  const folded = renderFrame({
    session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'wide' }, setup_done: 3 },
    parts: foldedParts,
  });
  assert.ok(hasPillLink(folded, '/settings'), 'a folded setup part makes the pill a link');
  assert.ok(folded.includes('Setup 3 of 8'));

  const framed = renderFrame({ session: { company: ON_COMPANY, setup_done: 3 }, pathname: '/embed/team', parts: foldedParts });
  assert.ok(hasPillLink(framed, '/embed/settings'), 'the folded setup link keeps the /embed prefix');

  const slotted = renderFrame({
    session: { company: ON_COMPANY },
    parts: foldedParts,
    slots: {
      'screen:home': createElement('p', null, 'Home stand-in'),
      'setup-pill': createElement('button', { type: 'button', className: 'fs-pill fs-setup-pill' }, 'Setup 3 of 8'),
    },
  });
  assert.ok(slotted.includes('fs-setup-pill'), 'the folded part through its slot still wins');
  assert.ok(!hasPillLink(slotted, '/settings'), 'a slotted setup pill is not a link');
});

// ---------------------------------------------------------------------------
// F65-A3 — dark default, light chosen, and every colour from the token file.
// ---------------------------------------------------------------------------

// Every colour name in CSS (148), and Tailwind's amber.
const NAMED_COLOURS = `amber
  aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet
  brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue
  darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange
  darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise
  darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen
  fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred
  indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan
  lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen
  lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta
  maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue
  mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin
  navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen
  paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple
  red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue
  slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet
  wheat white whitesmoke yellow yellowgreen`.split(/\s+/);

// Tailwind's own colour families that are not CSS names.
const CLASS_COLOURS = [...NAMED_COLOURS, 'slate', 'zinc', 'neutral', 'stone', 'emerald', 'sky', 'rose'];
// A colour name standing as a whole CSS word: not part of --fs-green, not tan( the function.
const NAME_RE = new RegExp(`(?<![\\w-])(?:${NAMED_COLOURS.join('|')})(?![\\w-]|\\s*\\()`);
const HEX_RE = /#[0-9a-fA-F]{3,8}\b/g;
const FN_RE = /\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix)\s*\(/gi;
// A class name that sets a colour: Tailwind's colour utilities, with or without a shade.
const CLASS_RE = new RegExp(
  `\\b(?:bg|text|border(?:-[xytrblse])?|outline|ring(?:-offset)?|divide|shadow|decoration|accent|caret|fill|stroke|from|via|to|placeholder)-\\[?(?:${CLASS_COLOURS.join('|')})\\b`,
  'g',
);
// A class with its value written out in brackets: shadow-[0_0_0_1px_red], or a whole property,
// [box-shadow:0_0_1px_red]. There '_' is Tailwind's space.
const BRACKET_RE = /(?:-|(?=\[[a-zA-Z-]+:))\[([^\]\s"'`]*)\]/g;
// A name that makes its value a style, not a tone: color, backgroundColor, border, box-shadow, fill, stroke,
// textDecoration, textEmphasis, caret, accent, columnRule, and any custom property (--fs-accent).
const STYLE_NAME_RE = /colou?r|background|border|outline|shadow|fill|stroke|decoration|emphasis|caret|accent|rule|--/i;
// The browser's own system colours (CSS Color 4, the retired ones too). Many are everyday words (Menu, Field,
// Window), so one counts only as a whole word in the value of a style property, never before '.', '(' or '?'.
const SYSTEM_COLOURS = `AccentColor AccentColorText ActiveText ButtonBorder ButtonFace ButtonText Canvas CanvasText
  Field FieldText GrayText Highlight HighlightText LinkText Mark MarkText SelectedItem SelectedItemText VisitedText
  ActiveBorder ActiveCaption AppWorkspace Background ButtonHighlight ButtonShadow CaptionText InactiveBorder
  InactiveCaption InactiveCaptionText InfoBackground InfoText Menu MenuText Scrollbar ThreeDDarkShadow ThreeDFace
  ThreeDHighlight ThreeDLightShadow ThreeDShadow Window WindowFrame WindowText`.split(/\s+/);
const SYSTEM_RE = new RegExp(
  `(?:${STYLE_NAME_RE.source})[\\w-]*["']?\\s*[:=]\\s*["'\`]?[^;{}"'\`\\n]*(?<![\\w-])(?:${SYSTEM_COLOURS.join('|')})(?![\\w-]|\\s*[.(?])`,
  'gi',
);
// 'property: value' wherever it is written: a stylesheet, a style attribute, cssText, CSS kept in a string.
// Any property counts, custom ones too. A selector (a:hover {) is not one: its 'value' ends at a brace.
const DECL_RE = /(?:^|[;{}"'\n])\s*(--[\w-]+|[a-zA-Z-]+)\s*:\s*([^;{}"'<>]*)(?=[;}"'<>]|$)/g;
// Every keyword the CSS grammar lets stand beside a colour in one value: border, outline and column-rule;
// text-decoration and text-emphasis; shadows; the background shorthand; caret; and the wide keywords.
const BESIDE_A_COLOUR = new Set(
  `thin medium thick none hidden dotted dashed solid double groove ridge inset outset
  underline overline line-through blink wavy auto from-font filled open dot circle double-circle triangle sesame
  repeat repeat-x repeat-y no-repeat space round scroll fixed local left right top bottom center cover contain
  border-box padding-box content-box text bar block underscore transparent currentcolor
  inherit initial unset revert revert-layer !important`.split(/\s+/),
);

// Is there a colour name in this CSS value? In a stylesheet every value is CSS, so any name counts (strict).
// A string in code may be words a person reads instead, so there the name counts when it sits inside a
// function (a gradient, drop-shadow) or when the whole string reads as one CSS value.
function colourIn(value: string, strict: boolean): boolean {
  const lower = value.toLowerCase().replace(/url\([^)]*\)/g, '0');
  if (!NAME_RE.test(lower)) return false;
  if (strict) return true;
  let outer = lower;
  let inner = '';
  for (let before = ''; before !== outer; ) {
    before = outer;
    outer = outer.replace(/[\w-]+\(([^()]*)\)/g, (_call, args: string) => {
      inner += ` ${args}`;
      return '0';
    });
  }
  if (NAME_RE.test(inner)) return true;
  return outer
    .split(/[\s,/]+/)
    .filter(Boolean)
    .every((word) => NAME_RE.test(word) || BESIDE_A_COLOUR.has(word) || /^[-+.\d][\w.%-]*$/.test(word));
}

type ColourKind = 'tsx' | 'ts' | 'css' | 'text';

function colourKind(file: string): ColourKind {
  return file.endsWith('.tsx') ? 'tsx' : file.endsWith('.ts') ? 'ts' : file.endsWith('.css') ? 'css' : 'text';
}

// One rule, not a list of property names: hex, colour functions and colour classes anywhere in the file, and
// a colour name in every value. The values are every declaration of a stylesheet, and every string of code
// (read from the parsed file, so comments, identifiers, types and the words between tags are never values).
function findColours(text: string, kind: ColourKind): string[] {
  const hits: string[] = [];
  for (const match of text.matchAll(HEX_RE)) hits.push(`hex:${match[0]}`);
  for (const match of text.matchAll(FN_RE)) hits.push(`fn:${match[0]}`);
  for (const match of text.matchAll(SYSTEM_RE)) hits.push(`system:${match[0].slice(0, 60)}`);
  for (const match of text.matchAll(CLASS_RE)) hits.push(`class:${match[0]}`);
  for (const match of text.matchAll(BRACKET_RE)) {
    if (colourIn(match[1].replace(/_/g, ' '), true)) hits.push(`class:${match[0]}`);
  }
  const declared = (source: string, strict: boolean): void => {
    for (const match of source.matchAll(DECL_RE)) {
      if (colourIn(match[2], strict)) hits.push(`named:${match[0].trim().slice(0, 60)}`);
    }
  };
  // 'green' and 'amber' alone are Tag tone words, and only where a tone is being named: never as the value
  // of a style property.
  const quoted = (value: string, tone: boolean): void => {
    declared(value, false);
    if (tone && /^(?:green|amber)$/.test(value)) return;
    if (colourIn(value, false)) hits.push(`named:${value.slice(0, 60)}`);
  };
  if (kind === 'css') {
    declared(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(["'])(?:\\.|(?!\1).)*\1/g, '0'), true);
  } else if (kind === 'text') {
    declared(text, false);
    const styleBefore = new RegExp(`(?:${STYLE_NAME_RE.source})[\\w-]*["']?\\s*[:=]\\s*$`, 'i');
    for (const match of text.matchAll(/(["'`])([^"'`\n]*)\1/g)) {
      quoted(match[2], !styleBefore.test(text.slice(Math.max(0, match.index - 60), match.index)));
    }
  } else {
    const source = ts.createSourceFile(
      `x.${kind}`,
      text,
      ts.ScriptTarget.Latest,
      true,
      kind === 'tsx' ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    // A tone starts at an attribute or a variable named for it, and reaches a string only through a choice
    // (a ? b : c), brackets, 'as', or an object's entries whose own names are not style properties.
    const carriesTone = (node: ts.Node): boolean =>
      ts.isStringLiteralLike(node) ||
      ts.isConditionalExpression(node) ||
      ts.isParenthesizedExpression(node) ||
      ts.isJsxExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node) ||
      ts.isObjectLiteralExpression(node) ||
      (ts.isPropertyAssignment(node) && !STYLE_NAME_RE.test(node.name.getText(source)));
    const visit = (node: ts.Node, inTone: boolean): void => {
      if (ts.isLiteralTypeNode(node)) return;
      const named = ts.isJsxAttribute(node) || ts.isVariableDeclaration(node) ? node.name.getText(source) : '';
      const tone = /tone/i.test(named) ? !STYLE_NAME_RE.test(named) : inTone && carriesTone(node);
      if (ts.isStringLiteralLike(node)) quoted(node.text, tone);
      else if (ts.isTemplateExpression(node)) {
        quoted(node.head.text + node.templateSpans.map((span) => `0${span.literal.text}`).join(''), tone);
      }
      ts.forEachChild(node, (child) => visit(child, tone));
    };
    visit(source, false);
  }
  return hits;
}

function colourScopeFiles(): string[] {
  const files: string[] = [];
  for (const file of walkFiles(srcDir)) {
    if (resolve(file) === TOKEN_FILE) continue;
    if (/\.(ts|tsx|css)$/.test(file)) files.push(file);
  }
  files.push(playwrightConfigFile, join(webRoot, 'tailwind.config.ts'));
  for (const file of walkFiles(browserDir)) {
    if (/\.(ts|tsx)$/.test(file)) files.push(file);
  }
  files.push(docsFile);
  return files;
}

test('F65-A3: dark is the default, light can be chosen, and colours come only from the token file', () => {
  assert.equal(DEFAULT_LOOK, 'dark');
  assert.equal(DEFAULT_MENU_WIDTH, 'rail');
  assert.deepEqual([...LOOKS], ['dark', 'light']);
  assert.deepEqual([...MENU_WIDTHS], ['rail', 'wide']);
  assert.equal(prefsFromScreenPrefs(null).look, 'dark');
  assert.equal(prefsFromScreenPrefs({ look: 'light' }).look, 'light');

  const tokenSource = readFileSync(TOKEN_FILE, 'utf8');
  assert.ok(findColours(tokenSource, 'ts').length > 0, 'the token file is where the colours live');
  assert.ok(TOKEN_CSS.includes(`--fs-bg: ${COLOURS.dark.bg}`));
  assert.ok(TOKEN_CSS.includes(`--fs-bg: ${COLOURS.light.bg}`));
  assert.ok(TOKEN_CSS.includes(`--fs-accent: ${COLOURS.dark.accent}`));
  assert.ok(TOKEN_CSS.includes('--fs-text-home: 32px'));
  assert.ok(TOKEN_CSS.includes('--fs-text-body: 13px'));
  assert.ok(TOKEN_CSS.includes('--fs-text-label: 11px'));
  assert.ok(TOKEN_CSS.includes('--fs-row: 32px'));
  assert.ok(TOKEN_CSS.includes('--fs-radius-small: 8px'));
  assert.ok(TOKEN_CSS.includes('--fs-radius-panel: 12px'));
  assert.ok(TOKEN_CSS.includes('--fs-menu-wide: 180px'));
  assert.ok(TOKEN_CSS.includes('--fs-menu-rail: 44px'));
  assert.ok(TOKEN_CSS.includes(':root[data-look="light"]'));
  assert.equal(SPACING.sm, '8px');
  assert.equal(SIZES.menuWide, '180px');
  assert.equal(TYPE_SCALE.home, '32px');

  const lightChoice = renderToStaticMarkup(
    createElement(LookChoice, { value: 'light', onChange: () => {} }),
  );
  assert.match(lightChoice, /checked=""[^>]*value="light"|value="light"[^>]*checked/);
  const darkChoice = renderToStaticMarkup(
    createElement(LookChoice, { value: 'dark', onChange: () => {} }),
  );
  assert.match(darkChoice, /checked=""[^>]*value="dark"|value="dark"[^>]*checked/);
  assert.ok(darkChoice.includes('Dark') && darkChoice.includes('Light'));

  // The colour check, with a self-check that it catches planted colours of every kind.
  assert.equal(NAMED_COLOURS.length, 149, 'the 148 CSS names and amber');
  const caught: Array<[ColourKind, string]> = [
    // each written form, in a stylesheet and in code
    ['css', '.x { color: #123456; }'],
    ['css', '.x { background: rgba(1, 2, 3, 0.4); }'],
    ['css', '.x { color: hsl(0 100% 50%); }'],
    ['css', '.x { color: hwb(0 0% 0%); }'],
    ['css', '.x { color: lab(50% 40 59); }'],
    ['css', '.x { color: lch(50% 70 30); }'],
    ['css', '.x { color: oklab(0.6 0.1 0.1); }'],
    ['css', '.x { color: oklch(0.6 0.2 30); }'],
    ['css', '.x { color: color(display-p3 1 0 0); }'],
    ['ts', 'const bad = "#123456";'],
    ['ts', "const bad = 'oklch(0.6 0.2 30)';"],
    ['ts', "const bad = 'color(display-p3 1 0 0)';"],
    // 1) any property in a stylesheet, custom properties included
    ['css', '.x { border-color: white; }'],
    ['css', '.x { color: darkred; }'],
    ['css', '.x { background: whitesmoke; }'],
    ['css', '.x { background-image: linear-gradient(to right,\n  red, blue); }'],
    ['css', '.p{--x: darkred;}'],
    ['css', ':root { --fs-accent: white }'],
    ['css', '.x { text-decoration: underline darkred; }'],
    ['css', '.x { filter: drop-shadow(0 0 2px darkred); }'],
    ['css', '.x { scrollbar-color: Red transparent; }'],
    ['css', '.x { some-new-property: 2px tomato; }'],
    ['css', '.x { color: var(--fs-ink, red); }'],
    // 2) any style value in code, on its own or inside a longer value
    ['tsx', "const a = <b style={{ backgroundColor: 'white' }} />;"],
    ['tsx', "const a = <b style={{ color: on ? 'red' : undefined }} />;"],
    ['tsx', '<path fill="black" />'],
    ['tsx', "const a = <b style={{ color: 'lightgray' }} />;"],
    ['tsx', "const a = <b style={{ color: 'green' }} />;"],
    ['ts', "const ink = 'rebeccapurple';"],
    ['ts', "const ink = 'White';"],
    ['ts', "const EDGE = '1px solid darkred';"],
    ['tsx', "const a = <b style={{ textDecoration: 'underline darkred' }} />;"],
    ['tsx', "const a = <b style={{ filter: 'drop-shadow(0 0 2px darkred)' }} />;"],
    ['tsx', "const a = <b style={{ backgroundImage: 'linear-gradient(white, black)' }} />;"],
    ['tsx', "const a = <b style={{ background: 'white no-repeat' }} />;"],
    ['tsx', "const a = <b style={{ boxShadow: 'inset 0 0 0 1px red, 0 2px 4px blue' }} />;"],
    ['tsx', "const a = <b style={{ ['--fs-accent' as string]: 'white' }} />;"],
    ['ts', 'const edge = `1px solid ${on ? "red" : "blue"}`;'],
    ['ts', 'const edge = `${width}px dashed red`;'],
    ['ts', "node.style.cssText = 'padding:0;--x: darkred';"],
    ['ts', "node.style.setProperty('--fs-accent', 'white');"],
    ['ts', 'const css = `.p{--x: darkred;}\n.q{text-decoration:underline darkred}`;'],
    ['ts', 'const html = \'<p style="color: red">x</p>\';'],
    // 3) any class name that sets a colour
    ['tsx', '<p className="text-white" />'],
    ['tsx', '<p className="p-2 hover:bg-red-500" />'],
    ['tsx', '<p className="border-b-slate-200 to-black/50" />'],
    ['ts', "const cls = cx('fs-tag', on && 'ring-emerald-400');"],
    ['css', '.x { @apply decoration-sky-500; }'],
    // the documentation is held to the same forms
    ['text', 'Use `color: red;` here.'],
    ['text', "Set it to 'white'."],
    // capitals: CSS reads property names, colour names and functions in any letter case
    ['css', '.p{COLOR: red}'],
    ['css', '.p{Background: navy}'],
    ['css', '.p{Border-Color: NAVY}'],
    ['css', '.p{color: RGB(1 2 3)}'],
    ['css', '.p{color: Hsl(0 100% 50%)}'],
    ['ts', "const bad = 'RGB(1 2 3)';"],
    ['ts', "const bad = 'Hsl(0 100% 50%)';"],
    ['ts', "node.style.cssText = 'COLOR: red';"],
    ['ts', 'const html = \'<p style="Background: navy">x</p>\';'],
    ['text', 'Use `COLOR: red;` here.'],
    // brackets in a class: '_' is a space there
    ['tsx', '<p className="shadow-[0_0_0_1px_red]" />'],
    ['tsx', '<p className="border-[1px_solid_red]" />'],
    ['tsx', '<p className="p-2 hover:drop-shadow-[0_0_2px_red]" />'],
    ['tsx', '<p className="shadow-[0_0_0_1px_Navy]" />'],
    ['ts', "const cls = cx('fs-tag', on && 'shadow-[inset_0_0_0_1px_green]');"],
    ['css', '.x { @apply border-[1px_solid_red]; }'],
    // a whole property in brackets, with no '-' before it
    ['tsx', '<p className="[box-shadow:0_0_1px_red]" />'],
    ['tsx', '<p className="[border:1px_solid_red]" />'],
    ['tsx', '<p className="p-1 [text-shadow:0_0_1px_navy]" />'],
    // 'green' and 'amber' as the value of a style property, whatever the variable is called
    ['ts', "export const toneStyle = { color: 'green' };"],
    ['ts', "const TONE_STYLES = { ready: { backgroundColor: 'amber' } };"],
    ['ts', "const toneColor = 'green';"],
    ['tsx', 'const toneMark = <path fill="green" />;'],
    ['tsx', "const toneBox = <b style={{ borderColor: on ? 'amber' : undefined }} />;"],
    ['ts', "const toneFor = (node: HTMLElement): void => { node.style.color = 'green'; };"],
    ['text', "Set `color: 'green'` on it."],
    ['ts', "export const toneStyle = { '--fs-accent': 'green' };"],
    ['ts', "export const toneStyle = { textDecoration: 'green' };"],
    ['ts', "export const toneStyle = { caret: 'amber' };"],
    ['ts', "export const toneStyle = { columnRule: 'green' };"],
    ['ts', "export const toneStyle = { textEmphasis: 'amber' };"],
    ['ts', "export const toneStyle = { accent: 'green' };"],
    // the browser's own system colours
    ['ts', 'n.style.cssText = "background-color:Canvas;color:CanvasText;";'],
    ['css', '.p { background: ButtonFace; }'],
    ['css', '.p { BORDER: 1px solid graytext; }'],
    ['ts', "export const boxStyle = { backgroundColor: 'Canvas' };"],
    ['tsx', 'const mark = <path fill="LinkText" />;'],
    ['text', 'Use `color: CanvasText` there.'],
  ];
  for (const [kind, planted] of caught) {
    assert.ok(findColours(planted, kind).length > 0, `caught in ${kind}: ${planted}`);
  }
  // Words a person reads, comments, identifiers and token names are not colours.
  const clean: Array<[ColourKind, string]> = [
    ['css', '.x { color: var(--fs-ink); white-space: nowrap; }'],
    ['css', '/* grey outline panels, white text */\n.fs-tag-green:not(.red) { color: var(--fs-green); }'],
    ['css', '.x::after { content: "red"; width: calc(1px * tan(45deg)); }'],
    ['tsx', "const a = <b style={{ color: 'var(--fs-green)', whiteSpace: 'nowrap' }} />;"],
    ['tsx', '<Tag tone={on ? "green" : "amber"}>Red items are late</Tag>'],
    ['ts', "const STATE_TONE = { ready: 'green', late: 'amber' } as const;"],
    ['ts', "type TagTone = 'neutral' | 'green' | 'red';"],
    ['ts', "// white on black\nconst white = 1;\nfunction red(): void {}"],
    ['ts', "const label = 'Mark the red ones';"],
    ['ts', "const label = 'Brand colour: gold';"],
    ['ts', "const label = 'red flag';"],
    ['text', "BlackCEO's green is the app's one accent beside gold."],
    ['css', '.X { COLOR: VAR(--fs-ink); White-Space: NOWRAP; }'],
    ['ts', "const label = 'Note: Red items are late';"],
    ['tsx', '<p className="shadow-[0_0_0_1px_var(--fs-green)] grid-cols-[auto_1fr] text-[color:var(--fs-ink)]" />'],
    ['tsx', '<Tag tone="green">Ready</Tag>'],
    ['tsx', "<Tag tone={state === 'linked' ? 'green' : state === 'late' ? ('amber' as const) : 'neutral'}>x</Tag>"],
    ['ts', "const TONE_BY_STATE = { ready: 'green', late: { soon: 'amber' } } satisfies Tones;"],
    ['text', 'Pass tone="green" to the Tag for a ready row.'],
    ['tsx', '<p className="[box-shadow:0_0_1px_var(--fs-green)] [grid-template-columns:auto_1fr]" />'],
    ['css', '.x { background: var(--fs-canvas); border-color: var(--fs-field-line); }'],
    ['tsx', "const a = <b style={{ background: highlight ? 'var(--fs-panel)' : undefined, color: field.ink }} />;"],
    ['ts', "const label = 'Menu';\nconst canvas = document.createElement('canvas');"],
  ];
  for (const [kind, planted] of clean) {
    assert.deepEqual(findColours(planted, kind), [], `not a colour in ${kind}: ${planted}`);
  }

  const files = colourScopeFiles();
  assert.ok(files.length >= 10, 'scanned the app source, docs and browser test');
  const hits: string[] = [];
  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    for (const hit of findColours(text, colourKind(file))) hits.push(`${relative(repoRoot, file)}: ${hit}`);
  }
  assert.deepEqual(hits, [], `colours written outside the token file: ${hits.join('; ')}`);
});

test('F65-A3: the address look applies with no stored cookie and is saved after it', () => {
  const appSource = readFileSync(join(srcDir, 'components/frame/AppFrame.tsx'), 'utf8');
  assert.ok(
    appSource.includes('setPrefs((current) => mergePrefs(fromCookie ?? current, queryPrefs))'),
    'the address choice is applied even when no cookie exists',
  );
  assert.ok(!appSource.includes('if (fromCookie) setPrefs('), 'the old cookie-only guard is gone');
  assert.ok(appSource.includes('writePrefs(document, false, next)'), 'the cookie is written after it');
  assert.deepEqual(mergePrefs(DEFAULT_PREFS, { look: 'light' }), { look: 'light', menu_width: 'rail' });
  assert.deepEqual(mergePrefs({ look: 'light', menu_width: 'wide' }, {}), { look: 'light', menu_width: 'wide' });
  const html = renderFrame({ session: { company: ON_COMPANY }, queryPrefs: { look: 'light' } });
  assert.ok(html.includes('data-look="light"'), 'the frame draws with the address look');
});

// ---------------------------------------------------------------------------
// F65-A4 — at 390px the menu is a drawer, nothing scrolls sideways, and every
// control is reachable by keyboard in reading order with a visible focus ring.
// ---------------------------------------------------------------------------

test('F65-A4: at 390 pixels the menu is a drawer and every control has a keyboard path and focus ring', () => {
  assert.equal(PHONE_BREAKPOINT, 768);
  assert.equal(isPhoneWidth(390), true);
  assert.equal(isPhoneWidth(767), true);
  assert.equal(isPhoneWidth(768), false);
  assert.equal(isPhoneWidth(1280), false);

  const css = readFileSync(join(srcDir, 'app/globals.css'), 'utf8');
  assert.ok(css.includes('@media (max-width: 767px)'));
  assert.ok(css.includes('.fs-drawer-button'));
  assert.ok(css.includes('.fs-drawer-backdrop'));
  assert.ok(css.includes('transform: translateX(-105%)'));
  assert.ok(css.includes('visibility: hidden'));
  assert.ok(css.includes(':focus-visible'));
  assert.ok(css.includes('outline: 2px solid var(--fs-focus)'));
  assert.ok(css.includes('.fs-phone-tabs'));
  assert.ok(css.includes('prefers-reduced-motion'));

  const phoneHtml = renderFrame({
    pathname: '/',
    phone: true,
    session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'rail' } },
  });
  assert.ok(phoneHtml.includes('data-phone="true"'));
  assert.ok(phoneHtml.includes('aria-label="Open menu"'));
  assert.ok(phoneHtml.includes('aria-controls="fs-menu"'));
  assert.ok(phoneHtml.includes('aria-expanded="false"'));
  assert.ok(phoneHtml.includes('data-drawer="closed"'));
  assert.ok(phoneHtml.includes('role="tablist"'));
  assert.ok(phoneHtml.includes('>Page<'));
  assert.ok(phoneHtml.includes('>Your agent<'));
  // The closed drawer is hidden from keyboard and screen reader until opened.
  assert.match(phoneHtml, /class="fs-menu-wrap"[^>]*aria-hidden="true"/);
  assert.ok(!/tabindex="[1-9]/.test(phoneHtml), 'no positive tabindex breaks reading order');

  const wideHtml = renderFrame({
    pathname: '/',
    phone: false,
    session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'rail' } },
  });
  assert.ok(wideHtml.includes('data-phone="false"'));
  assert.ok(!wideHtml.includes('role="tablist"'));
});

// ---------------------------------------------------------------------------
// F65-A5 — the shell holds no campaign data, and no other product's name,
// logo, icon file or sentence appears in the app's folders.
// ---------------------------------------------------------------------------

test('F65-A5: the page shell holds no campaign data and no other product appears in the app folders', () => {
  const shellFiles = [
    join(srcDir, 'app/layout.tsx'),
    join(srcDir, 'app/not-found.tsx'),
    join(srcDir, 'app/globals.css'),
    join(srcDir, 'lib/nav.ts'),
    join(srcDir, 'lib/parts.ts'),
    ...walkFiles(join(srcDir, 'components/frame')),
    ...walkFiles(join(srcDir, 'components/ui')),
  ].filter((file) => /\.(ts|tsx|css)$/.test(file));
  assert.ok(shellFiles.length >= 10);

  const fetchFiles: string[] = [];
  for (const file of shellFiles) {
    const text = readFileSync(file, 'utf8');
    assert.ok(!text.includes('tests/fixtures'), `${relative(repoRoot, file)} imports no fixture`);
    assert.ok(!/\brun_demo|\bchat_demo|\bcompany_demo|\bapproval_demo/.test(text), `${relative(repoRoot, file)} holds no sample record`);
    assert.ok(!text.includes('campaign_run_ids'), `${relative(repoRoot, file)} holds no campaign link data`);
    if (text.includes('fetch(')) fetchFiles.push(relative(repoRoot, file));
  }
  assert.deepEqual(fetchFiles, [], 'the shell calls the server only through apiFetch');
  const routerText = readFileSync(join(srcDir, 'components/frame/AppFrameRouter.tsx'), 'utf8');
  assert.equal((routerText.match(/apiFetch\(/g) ?? []).length, 1, 'the shell has exactly one server call');
  assert.ok(routerText.includes('apiFetch(SESSION_ROUTE'));
  assert.equal(routerText.includes('fetch('), false, 'the shell never calls fetch directly');
  assert.equal(SESSION_ROUTE, '/api/session');

  const emptyHtml = renderFrame({ session: null, pathname: '/', slots: undefined, children: undefined });
  assert.ok(!emptyHtml.includes('aria-label="Main menu"'));
  assert.ok(!emptyHtml.includes('run_demo') && !emptyHtml.includes('chat_demo') && !emptyHtml.includes('company_demo'));

  // The banned words are kept reversed so this test file's own diff never names
  // another product; the search decodes them at run time.
  const forbidden = [
    'lennufrepus',
    'lennuf repus',
    'levelhgihog',
    'level hgih og',
    'slennufkcilc',
    'slennuf kcilc',
    'rotcennocdael',
    'rotcennoc dael',
    'ecnuobnu',
  ].map((word) => word.split('').reverse().join(''));
  const hasForbidden = (text: string) => {
    const lower = text.toLowerCase();
    return forbidden.filter((word) => lower.includes(word));
  };
  assert.deepEqual(hasForbidden(`This copies ${forbidden[0]} exactly`), [forbidden[0]]);
  assert.deepEqual(hasForbidden('nothing here'), []);

  const appFiles = [
    ...walkFiles(srcDir),
    docsFile,
    playwrightConfigFile,
    ...walkFiles(browserDir),
  ];
  const images: string[] = [];
  for (const file of appFiles) {
    if (/\.(png|jpe?g|gif|webp|ico|svg|bmp|avif)$/i.test(file)) images.push(relative(repoRoot, file));
  }
  assert.deepEqual(images, [], 'no icon or picture file of another product');
  // Built from pieces so this file's own diff never carries an operator path.
  const volumeRoot = ['', 'Volumes', ''].join('/');
  const homeRoot = ['', 'Users', ''].join('/');
  for (const file of appFiles) {
    if (!/\.(ts|tsx|css|md|json)$/.test(file)) continue;
    const text = readFileSync(file, 'utf8');
    const found = hasForbidden(text);
    assert.deepEqual(found, [], `${relative(repoRoot, file)} mentions another product: ${found.join(', ')}`);
    assert.ok(!text.includes(volumeRoot), `${relative(repoRoot, file)} has no volume path`);
    assert.ok(!text.includes(homeRoot), `${relative(repoRoot, file)} has no home path`);
  }
  const brand = renderFrame({});
  assert.ok(brand.includes('fs-brand-mark'), 'our own mark is drawn inline');
  assert.ok(brand.includes('Funnel'));
  assert.ok(brand.includes('Studio'));
});

// ---------------------------------------------------------------------------
// F65-A6 — no library added; package.json is unchanged by this piece.
// ---------------------------------------------------------------------------

test('F65-A6: no library is added and every import is already in the scaffold', () => {
  const pkg = JSON.parse(readFileSync(join(webRoot, 'package.json'), 'utf8')) as {
    scripts: Record<string, string>;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), [
    '@supabase/ssr',
    '@supabase/supabase-js',
    '@vercel/sandbox',
    '@xyflow/react',
    'framer-motion',
    'lucide-react',
    'next',
    'react',
    'react-dom',
    'react-grid-layout',
    'react-markdown',
    'recharts',
    'tailwindcss',
    'zod',
    'zustand',
  ]);
  assert.deepEqual(Object.keys(pkg.devDependencies).sort(), [
    '@playwright/test',
    '@types/node',
    '@types/react',
    '@types/react-dom',
    'autoprefixer',
    'postcss',
    'tsx',
    'typescript',
  ]);
  assert.equal(pkg.scripts.build, 'next build');
  assert.equal(pkg.scripts['test:unit'], 'node --import tsx --test --test-timeout=120000 tests/unit/*.test.ts');

  const allowed = new Set([
    'react',
    'react-dom',
    'next',
    'lucide-react',
    'zod',
    '@playwright/test',
    'node:test',
    'node:assert/strict',
    'node:crypto',
    'node:fs',
    'node:path',
    'node:stream',
    'node:url',
    'node:crypto',
  ]);
  const visited = [
    ...walkFiles(join(srcDir, 'app')),
    ...walkFiles(join(srcDir, 'components/frame')),
    ...walkFiles(join(srcDir, 'components/ui')),
    join(srcDir, 'lib/nav.ts'),
    join(srcDir, 'lib/parts.ts'),
    playwrightConfigFile,
    browserSpecFile,
  ].filter((file) => /\.(ts|tsx)$/.test(file));
  for (const file of visited) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/from\s+['"]([^'"]+)['"]/g)) {
      const spec = match[1];
      if (spec.startsWith('.')) continue;
      const bare = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
      assert.ok(allowed.has(bare), `${relative(repoRoot, file)} imports ${spec} from the scaffold`);
    }
  }
});

// ---------------------------------------------------------------------------
// F65-A7 — inside a frame no cookie is set or read and every screen loads; as
// a top page under 768px the phone layout is used; Back to Command Center shows
// only for a company with a paired Command Center.
// ---------------------------------------------------------------------------

test('F65-A7: inside a frame no cookie is set or read and every screen still loads', () => {
  let touched = false;
  const trapDoc = {
    get cookie(): string {
      touched = true;
      throw new Error('cookie read inside frame');
    },
    set cookie(_value: string) {
      touched = true;
      throw new Error('cookie write inside frame');
    },
  };
  assert.deepEqual(readPrefs(trapDoc, true), DEFAULT_PREFS);
  writePrefs(trapDoc, true, { look: 'light', menu_width: 'wide' });
  assert.equal(touched, false, 'cookie object never touched inside a frame');

  const planted = `fs_prefs=${encodeURIComponent(serializePrefsValue({ look: 'light', menu_width: 'wide' }))}`;
  assert.deepEqual(prefsFromCookieHeader(planted, true), DEFAULT_PREFS);
  assert.deepEqual(readPrefs({ cookie: planted }, true), DEFAULT_PREFS);
  assert.deepEqual(prefsFromCookieHeader(planted, false), { look: 'light', menu_width: 'wide' });

  const frameInit = sessionRequestInit(true);
  assert.equal(frameInit.credentials, 'omit');
  assert.equal((frameInit.headers as Record<string, string>)['x-fs-frame'], '1');
  assert.equal((frameInit.headers as Record<string, string>).cookie, undefined);
  const topInit = sessionRequestInit(false);
  assert.equal(topInit.credentials, 'same-origin');
  assert.equal((topInit.headers as Record<string, string>)['x-fs-frame'], '0');

  const paths = [
    '/',
    '/c/chat_demo_1',
    '/p/run_demo_1/parents',
    '/q/quiz_demo_1',
    '/brain',
    '/results',
    '/pages',
    '/quizzes',
    '/tests',
    '/leads',
    '/ads',
    '/alerts',
    '/ideas',
    '/team',
    '/settings',
    '/help',
  ];
  for (const path of paths) {
    const route = matchAppRoute(path);
    assert.ok(route, `route ${path} matches a frame slot`);
    const html = renderFrame({
      pathname: path,
      frame: true,
      session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'rail' } },
      slots: { [route.slot]: createElement('p', null, `Screen ${route.slot}`) },
    });
    assert.ok(html.includes('data-frame="true"'), `${path} draws inside a frame`);
    assert.ok(html.includes('aria-label="Main menu"'), `${path} loads in the frame`);
    assert.ok(html.includes(`Screen ${route.slot}`), `${path} shows its screen slot`);
  }
  const embed = splitEmbedPath('/embed/brain');
  assert.deepEqual(embed, { path: '/brain', embed: true });
  const embedHtml = renderFrame({ pathname: '/embed/brain', frame: true, slots: { 'screen:brain': createElement('p', null, 'Brain stand-in') } });
  assert.ok(embedHtml.includes('Brain stand-in'));
  assert.ok(embedHtml.includes('data-frame="true"'));

  const unknown = renderFrame({ pathname: '/not-a-screen', frame: true, slots: undefined, children: undefined });
  assert.ok(unknown.includes('Not found'));
  assert.ok(unknown.includes('aria-label="Main menu"'));
  assert.equal(normalizePath('/team/?x=1#y'), '/team');
  assert.equal(normalizePath(''), '/');
});

test('F65-A7: phone layout under 768px and Back to Command Center only when paired', () => {
  const phoneHtml = renderFrame({
    pathname: '/',
    phone: true,
    frame: false,
    session: { company: ON_COMPANY, prefs: { look: 'dark', menu_width: 'wide' } },
  });
  assert.ok(phoneHtml.includes('data-phone="true"'));
  assert.ok(phoneHtml.includes('aria-label="Open menu"'));
  assert.ok(phoneHtml.includes('data-frame="false"'));

  const paired: FrameCompany = {
    ...ON_COMPANY,
    paired_command_center_url: 'https://command.example.com/funnel-studio',
  };
  assert.equal(hasPairedCommandCenter(paired), true);
  assert.equal(hasPairedCommandCenter(ON_COMPANY), false);
  assert.equal(hasPairedCommandCenter({ paired_command_center_url: 'not-a-link' }), false);
  assert.equal(hasPairedCommandCenter({ paired_command_center_url: '' }), false);

  const pairedHtml = renderFrame({ session: { company: paired } });
  assert.ok(pairedHtml.includes('Back to Command Center'));
  assert.ok(pairedHtml.includes('href="https://command.example.com/funnel-studio"'));

  const unpairedHtml = renderFrame({ session: { company: ON_COMPANY } });
  assert.ok(!unpairedHtml.includes('Back to Command Center'));
  assert.ok(!unpairedHtml.includes('paired_command_center_url'));

  const parsed = parseFrameSession({
    company: paired,
    prefs: { look: 'light', menu_width: 'wide' },
    setup_done: 3,
    alerts_dot: true,
  });
  assert.ok(parsed);
  assert.equal(parsed?.company?.app_on, true);
  assert.deepEqual(parsed?.prefs, { look: 'light', menu_width: 'wide' });
  assert.equal(parsed?.frame, undefined);
  assert.deepEqual(parseFrameSession('nope'), null);
  assert.deepEqual(parseFrameSession({ company: null }), { company: null, frame: undefined });
});

// ---------------------------------------------------------------------------
// F65 fix 1-5: the real session route join, the signed-out gate, framed links
// and the memory-session reload.
// ---------------------------------------------------------------------------

function makeJoinRoute(
  company: { company_id: string; company_name: string; app_on: boolean },
  prefsStore?: ScreenPrefsStore,
) {
  const store = new MemoryAuthStore();
  store.addCompany(company);
  const verifier: AuthDeps['verifier'] = {
    async verify() {
      return {
        ok: true as const,
        claims: {
          company_id: company.company_id,
          owner_id: 'a0000000-0000-4000-8000-000000000001',
          role: 'owner' as const,
          expires_at: '2026-12-23T13:00:00Z',
          app_on: company.app_on,
        },
      };
    },
  };
  const issuer = {
    async issueForOwner() {
      return { ok: false, reason: 'unavailable' } as const;
    },
    async setChosenCompany() {},
    async sendSignInCode() {
      return { ok: false, reason: 'unavailable' } as const;
    },
    async verifySignInCode() {
      return { ok: false, reason: 'unavailable' } as const;
    },
  } as unknown as AuthDeps['issuer'];
  const deps: AuthDeps = {
    store,
    issuer,
    verifier,
    prefsStore,
    appAddress: 'https://app.example.com',
    now: () => Date.parse('2026-12-23T12:00:00Z'),
  };
  const route = makeSessionRoute(() => deps);
  const cookie = encodeURIComponent(
    Buffer.from(JSON.stringify({ access_token: 'standin-frame-token' }), 'utf8').toString('base64url'),
  );
  return { route, verifier, cookieHeader: `${SESSION_COOKIE}=${cookie}` };
}

test('F65-A1 join: the real GET /api/session answer drives the switch and the signed-out gate', async () => {
  const fixture = JSON.parse(readFileSync(sessionAnswerFile, 'utf8')) as unknown;
  const fixtureAnswer = frameSessionAnswerSchema.parse(fixture);
  assert.equal(fixtureAnswer.company?.app_on, true);
  const fixtureSession = parseFrameSession(fixture);
  assert.ok(fixtureSession?.company);
  assert.ok(renderFrame({ session: fixtureSession }).includes('aria-label="Main menu"'));

  for (const appOn of [false, true]) {
    const { route, cookieHeader } = makeJoinRoute({
      company_id: 'company_demo',
      company_name: 'Sample Bakery Co.',
      app_on: appOn,
    });
    const response = await route.GET(
      new Request('https://app.example.com/api/session', {
        method: 'GET',
        headers: { cookie: cookieHeader },
      }),
    );
    assert.equal(response.status, 200);
    const raw = (await response.json()) as unknown;
    assert.equal(frameSessionAnswerSchema.safeParse(raw).success, true, 'the real route answer loads through the shared schema');
    const parsed = parseFrameSession(raw);
    assert.ok(parsed?.company, 'the frame learns the company from the real route');
    assert.equal(parsed?.company?.app_on, appOn);
    const rootHtml = renderFrame({ session: parsed, pathname: '/' });
    if (appOn) {
      assert.ok(rootHtml.includes('aria-label="Main menu"'));
      assert.ok(rootHtml.includes('Home stand-in'));
    } else {
      assert.ok(rootHtml.includes('Funnel Studio is not turned on for your company yet.'));
      assert.ok(!rootHtml.includes('aria-label="Main menu"'));
      const teamHtml = renderFrame({ session: parsed, pathname: '/team' });
      assert.ok(teamHtml.includes('Not found'));
      assert.ok(!teamHtml.includes(APP_OFF_MESSAGE));
    }
  }
});

test('F65-A2 join: inside the frame the menu width and look are saved and come back after a reload', async () => {
  let row = { ...DEFAULT_SCREEN_PREFS };
  let readable = true;
  const prefsStore: ScreenPrefsStore = {
    async readPrefs() {
      if (!readable) throw new Error('database unavailable');
      return row;
    },
    async updatePrefs(_session, patch) {
      row = { ...row, ...patch };
      return row;
    },
  };
  const { route, verifier } = makeJoinRoute(
    { ...ON_COMPANY, company_id: '11111111-1111-4111-8111-111111111111' },
    prefsStore,
  );
  const setup = makeSetupRoute(() => ({ verifier, prefsStore, setupSource: null }));
  const originalFetch = globalThis.fetch;
  let saved: Promise<Response> | null = null;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), 'https://app.example.com'), init);
    if (new URL(request.url).pathname === SESSION_ROUTE) return route.GET(request);
    saved = setup.patch(request);
    return saved;
  }) as typeof fetch;
  try {
    setMemorySession({ token: 'standin-frame-token' });
    assert.ok(renderFrame({ session: await loadFrameSession(), frame: true }).includes('data-menu-width="rail"'));

    keepPrefs({ look: 'light', menu_width: 'wide' });
    assert.ok(saved, 'the choice is sent to the server');
    assert.equal((await (saved as Promise<Response>)).status, 200);

    // A reload starts with nothing but the session.
    const html = renderFrame({ session: await loadFrameSession(), frame: true });
    assert.ok(html.includes('data-menu-width="wide"'));
    assert.ok(html.includes('data-look="light"'));

    readable = false;
    const without = await loadFrameSession();
    assert.equal(without?.company?.app_on, true, 'unreadable preferences never cost the session');
    assert.equal(without?.prefs, undefined);
  } finally {
    setMemorySession(null);
    globalThis.fetch = originalFetch;
  }
});

test('F65 signed-out gate: no screen content without a company; public pages draw their children', () => {
  const home = renderFrame({ session: null, pathname: '/', children: createElement('p', null, 'Home stand-in') });
  assert.ok(!home.includes('Home stand-in'), 'a signed-out top page never draws the home screen');
  assert.ok(home.includes('fs-signin-card'));
  assert.ok(home.includes('href="/sign-in"'));
  assert.ok(home.includes('Sign in'));
  assert.ok(!home.includes('aria-label="Main menu"'));

  const signIn = renderFrame({ session: null, pathname: '/sign-in', children: createElement('p', null, 'Sign-in stand-in') });
  assert.ok(signIn.includes('Sign-in stand-in'));

  const embed = renderFrame({ session: null, pathname: '/embed', children: createElement('p', null, 'Embed stand-in') });
  assert.ok(embed.includes('Embed stand-in'));

  const framed = renderFrame({ session: null, pathname: '/team', frame: true, children: createElement('p', null, 'Team stand-in') });
  assert.ok(!framed.includes('Team stand-in'));
  assert.ok(framed.includes('Open Funnel Studio from Command Center.'));
});

test('F65 menu links: /embed prefix only when the frame is drawn under /embed', () => {
  assert.equal(frameHref('/', false), '/');
  assert.equal(frameHref('/team', false), '/team');
  assert.equal(frameHref('/', true), '/embed');
  assert.equal(frameHref('/team', true), '/embed/team');

  const parts: ScreenPart[] = [
    { piece: 'F65', screen: 'S0', slot: 'frame', path: '/', label: 'The frame' },
    ...NAV_ENTRIES.map((entry) => ({ piece: 'Fxx', screen: 'Sx', slot: entry.slot, path: entry.href, label: entry.label })),
  ];
  const embedHtml = renderFrame({ session: { company: ON_COMPANY }, pathname: '/embed/team', parts });
  const nav = embedHtml.match(/<nav[^>]*aria-label="Main menu"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.ok(nav.length > 0);
  const hrefs = [...nav.matchAll(/href="([^"]+)"/g)].map((match) => match[1]);
  assert.ok(hrefs.includes('/embed'));
  for (const entry of NAV_ENTRIES) {
    assert.ok(hrefs.includes(`/embed${entry.href}`), `${entry.label} keeps the /embed prefix`);
  }
  assert.deepEqual(
    hrefs.filter((href) => href.startsWith('/') && !href.startsWith('/embed')),
    [],
    'no menu link leaves the framed page',
  );

  const topHtml = renderFrame({ session: { company: ON_COMPANY }, pathname: '/team', parts });
  const topNav = topHtml.match(/<nav[^>]*aria-label="Main menu"[\s\S]*?<\/nav>/)?.[0] ?? '';
  assert.ok(topNav.includes('href="/team"'));
  assert.ok(topNav.includes('href="/"'));
  assert.equal(topNav.includes('/embed'), false, 'top page links have no /embed prefix');
});

test('F65 loader: a stand-in memory-session event makes a second load with the session header', async () => {
  const fixture = JSON.parse(readFileSync(sessionAnswerFile, 'utf8')) as unknown;
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; framed: string | null; session: string | null; credentials: RequestCredentials | undefined }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers ?? undefined);
    calls.push({
      url: String(input),
      framed: headers.get('x-fs-frame'),
      session: headers.get('x-ufa-session'),
      credentials: init?.credentials,
    });
    return new Response(JSON.stringify(fixture), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  try {
    setMemorySession(null);
    const first = await loadFrameSession();
    assert.equal(first?.company?.company_id, 'company_demo');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, SESSION_ROUTE);
    assert.equal(calls[0].framed, '0');
    assert.equal(calls[0].credentials, 'same-origin');
    assert.equal(calls[0].session, null);

    calls.length = 0;
    const seen: Array<Parameters<Parameters<typeof watchFrameSession>[0]>[0]> = [];
    const stop = watchFrameSession((parsed) => seen.push(parsed));
    await flush();
    assert.equal(calls.length, 1, 'loader runs once on mount');
    assert.equal(calls[0].framed, '0');
    assert.equal(calls[0].credentials, 'same-origin');
    assert.equal(calls[0].session, null);

    setMemorySession({ token: 'standin-token' });
    await flush();
    assert.equal(calls.length, 2, 'a memory-session event makes the loader run a second time');
    assert.equal(calls[1].framed, '1');
    assert.equal(calls[1].credentials, 'omit');
    assert.equal(calls[1].session, 'standin-token');
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.company?.company_id, 'company_demo');

    stop();
    const afterStop = calls.length;
    setMemorySession(null);
    await flush();
    assert.equal(calls.length, afterStop, 'unsubscribed loader does not run again');
  } finally {
    setMemorySession(null);
    globalThis.fetch = originalFetch;
  }
});

// ---------------------------------------------------------------------------
// F65-A8 — the one browser test reads the parts list and checks widths, looks,
// both frames, sideways scrolling, keyboard reach and the focus ring.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// INTEG-D1 — every folded part in PARTS has a live page and route, the frame
// slots are handed over, and each host page fills its inner parts.
// ---------------------------------------------------------------------------

function pageFilesForPart(part: ScreenPart): string[] {
  if (part.slot === 'screen:home' || part.slot === 'frame' || part.slot === 'menu') {
    return [join(srcDir, 'app/page.tsx')];
  }
  if (part.slot === 'screen:conversation' || part.slot === 'chat-list') {
    return [join(srcDir, 'app/c/[chatId]/page.tsx')];
  }
  if (part.slot === 'screen:editor') return [join(srcDir, 'app/p/[campaign]/[page]/page.tsx')];
  if (part.slot === 'screen:quiz') return [join(srcDir, 'app/q/[quiz]/page.tsx')];
  return [join(srcDir, 'app', part.path.replace(/^\//, ''), 'page.tsx')];
}

function readSource(...parts: string[]): string {
  return readFileSync(join(srcDir, ...parts), 'utf8');
}

test('INTEG-D1: every folded part in PARTS has a live route and page, and the slots are passed', () => {
  const available = PARTS.filter(isPartAvailable);
  for (const part of available) {
    const files = pageFilesForPart(part);
    for (const file of files) {
      assert.ok(existsSync(file), `${part.slot} has a page file at ${relative(srcDir, file)}`);
    }
    if (part.slot.startsWith('screen:')) {
      assert.equal(matchAppRoute(part.path)?.slot, part.slot, `${part.slot} is routed at ${part.path}`);
    }
  }

  // Every page folder under src/app is listed in PARTS or is outside the menu.
  const outsidePages = ['/sign-in', '/embed', '/health', '/admin'];
  const routes = walkFiles(join(srcDir, 'app'))
    .filter((file) => /(?:^|\/)page\.tsx$/.test(file))
    .map((file) => {
      const dir = relative(join(srcDir, 'app'), dirname(file)).split('\\').join('/');
      return dir ? `/${dir}` : '/';
    });
  for (const route of routes) {
    if (outsidePages.some((outside) => route === outside || route.startsWith(`${outside}/`))) continue;
    const expected = normalizePath(route).split('/').filter(Boolean);
    const matched = available.some((part) => {
      const actual = normalizePath(part.path).split('/').filter(Boolean);
      return (
        actual.length === expected.length &&
        expected.every((segment, index) => segment.startsWith('[') || segment === actual[index])
      );
    });
    assert.ok(matched, `page ${route} is listed in PARTS or outside the menu`);
  }

  // The frame receives the chat list, setup pill and docked agent from the root layout.
  const layout = readSource('app/layout.tsx');
  assert.ok(layout.includes("from './c/frame-slots'"));
  assert.ok(layout.includes("from '../components/more/SetupPill'"));
  assert.match(layout, /'chat-list':\s*<ChatListSlot\s*\/>/);
  assert.match(layout, /'setup-pill':\s*<SetupPill\s*\/>/);
  assert.match(layout, /'docked-agent':\s*<DockedAgentSlot\s*\/>/);
  assert.match(layout, /'board-strip':\s*<BoardStripSlot\s*\/>/);
  const frameSlots = readSource('app/c/frame-slots.tsx');
  for (const name of [
    'ChatList',
    'DockedAgent',
    'ThreadSteps',
    'ThreadCards',
    'QuestionCard',
    'ChangesBar',
    'ComposerBox',
    'PageChip',
  ]) {
    assert.ok(frameSlots.includes(name), `frame slots use ${name}`);
  }
  for (const key of ['composer:', 'steps:', 'cards:', 'questionCard:', 'changesBar:', 'pageChip:']) {
    assert.ok(frameSlots.includes(key), `thread slot ${key} is filled`);
  }

  // /c/:chatId fills the conversation's inner parts (F74, F76, F77, F78, F79).
  assert.ok(readSource('app/c/[chatId]/page.tsx').includes('ConversationScreenHost'));
  assert.ok(readSource('app/c/[chatId]/conversation-host.tsx').includes('slots={makeThreadSlots()}'));

  // /p/:campaign/:page fills the editor's inner parts (F81, F82, F83).
  assert.ok(readSource('app/p/[campaign]/[page]/page.tsx').includes('EditorHost'));
  assert.ok(readSource('app/p/[campaign]/[page]/editor-host.tsx').includes('slots={makeEditorSlots()}'));
  const editorSlots = readSource('app/p/editor-slots.tsx');
  for (const slot of [
    "'editor-selection'",
    "'editor-blocks'",
    "'editor-page-chooser'",
    "'editor-saved-mark'",
    "'editor-history'",
  ]) {
    assert.ok(editorSlots.includes(slot), `editor slot ${slot} is filled`);
  }
  for (const name of ['EditorSelection', 'EditorBlocks', 'PageChooser', 'SavedMark', 'HistoryControls']) {
    assert.ok(editorSlots.includes(name), `editor slot uses ${name}`);
  }

  // /q/:quiz gives the quiz view the editor frame (F80) and the map (F85).
  assert.ok(readSource('app/q/[quiz]/page.tsx').includes('QuizStepViewHost'));
  const quizHost = readSource('app/q/[quiz]/quiz-host.tsx');
  assert.ok(quizHost.includes('editor_frame'));
  assert.ok(quizHost.includes('map_view'));
  assert.ok(quizHost.includes('makeEditorSlots'));
  assert.ok(quizHost.includes('<MapView target={props.target} />'));

  // /settings hosts F109 'Who looked' and F111 "Today's limits".
  const settings = readSource('app/settings/page.tsx');
  assert.ok(settings.includes('who_looked={<WhoLooked />}'));
  assert.ok(settings.includes('today_limits={<TodayLimits />}'));

  // /brain fills F87's Skills and Knowledge tabs.
  assert.ok(readSource('app/brain/page.tsx').includes('BrainHost'));
  const brainHost = readSource('app/brain/brain-host.tsx');
  assert.ok(brainHost.includes('skills_knowledge'));
  assert.ok(brainHost.includes('BrainSkillsKnowledge'));

  // The browser test clicks every folded menu entry and checks no Not found panel.
  const spec = readFileSync(browserSpecFile, 'utf8');
  assert.ok(spec.includes('INTEG-D1'));
  assert.ok(spec.includes('fs-notfound'));
  assert.ok(spec.includes('NAV_ENTRIES'));
});

test('F65-A8: the browser test and its config cover every part at 1280 and 390, dark and light, top and framed', () => {
  assert.ok(existsSync(browserSpecFile), 'apps/web/tests/browser/funnel-studio.spec.ts exists');
  assert.ok(existsSync(playwrightConfigFile), 'apps/web/playwright.config.ts exists');
  const config = readFileSync(playwrightConfigFile, 'utf8');
  assert.ok(config.includes('workers: 1'));
  assert.ok(config.includes('fullyParallel: false'));
  assert.ok(config.includes('headless: true'));
  assert.ok(config.includes("testDir: './tests/browser'"));
  assert.ok(config.includes('port: PORT'));

  const spec = readFileSync(browserSpecFile, 'utf8');
  assert.ok(spec.includes("from '../../src/lib/parts'"));
  assert.ok(spec.includes('PARTS.filter(isPartAvailable)'));
  assert.ok(spec.includes('const WIDTHS = [1280, 390]'));
  assert.ok(spec.includes("const LOOKS = ['dark', 'light']"));
  assert.ok(spec.includes("const MODES = ['top', 'frame']"));
  assert.ok(spec.includes('scrollWidth'));
  assert.ok(spec.includes('auditKeyboard'));
  assert.ok(spec.includes(':focus-visible'));
  assert.ok(spec.includes('focus ring'));
  assert.ok(spec.includes('/api/session'));

  assert.ok(PARTS.some((part) => part.screen === 'S0' && part.slot === 'frame' && part.path === '/'));
  assert.ok(PARTS.some((part) => part.screen === 'S1' && part.slot === 'menu' && part.path === '/'));
  assert.equal(PARTS.filter(isPartAvailable).length >= 2, true);
  const temporaryParts: ScreenPart[] = [{ piece: 'F74', screen: 'S3', slot: 'screen:home', path: '/', label: 'Home', available: false }];
  assert.equal(foldedSlots(temporaryParts).size, 0, 'an unavailable line is greyed');
});

// ---------------------------------------------------------------------------
// JOINS1-S1 — the framed entry mounts the real screen for its /embed address.
// ---------------------------------------------------------------------------

function embedFrameChild(props: Parameters<typeof EmbedPage>[0]): ReactElement {
  const frame = (EmbedPage as (value: Parameters<typeof EmbedPage>[0]) => ReactElement<{ children?: ReactElement }>)(
    props,
  );
  assert.equal(frame.type, EmbedFrame);
  assert.ok(frame.props.children, 'EmbedFrame receives the route screen as its child');
  return frame.props.children;
}

test('JOINS1-S1 join: the real EmbedPage inside the real AppFrame mounts the real home screen after sign-in', () => {
  setMemorySession(null);
  try {
    const waiting = renderToStaticMarkup(
      createElement(AppFrame, {
        session: { company: ON_COMPANY, setup_done: 3 },
        pathname: '/embed',
        frame: true,
        children: createElement(EmbedPage, { params: { path: [] } }),
      }),
    );
    assert.match(waiting, /Waiting for Command Center/);
    assert.ok(!waiting.includes('data-screen="home"'), 'the home screen is not drawn before the pass is traded');

    setMemorySession({ token: 'standin-frame-token' });
    const signedIn = renderToStaticMarkup(
      createElement(AppFrame, {
        session: { company: ON_COMPANY, setup_done: 3 },
        pathname: '/embed',
        frame: true,
        children: createElement(EmbedPage, { params: { path: [] } }),
      }),
    );
    assert.ok(signedIn.includes('data-status="signed_in"'), 'the frame is signed in from the memory session');
    assert.ok(signedIn.includes('class="fs-home" data-screen="home"'), 'the real home screen is mounted inside the frame');
    assert.ok(signedIn.includes('aria-label="Starters"'), 'the real home starters are drawn');
    assert.ok(!signedIn.includes('data-slot-placeholder'), 'no screen placeholder or slot stand-in is used');
    assert.ok(!signedIn.includes('fs-notfound'), 'the home address does not render Not found');
    assert.ok(!signedIn.includes('Waiting for Command Center to send the sign-in pass.'));
  } finally {
    setMemorySession(null);
  }
});

test('JOINS1-S1 routes: the framed entry resolves every app route and forwards its params', async () => {
  assert.equal(embedFrameChild({}).type, HomePage);

  const conversation = embedFrameChild({ params: { path: ['c', 'chat_demo_1'] }, searchParams: { picture: 'media_1' } });
  assert.equal(conversation.type, ConversationPage);
  assert.deepEqual(await (conversation.props as { params: Promise<unknown> }).params, { chatId: 'chat_demo_1' });
  assert.deepEqual(await (conversation.props as { searchParams: Promise<unknown> }).searchParams, { picture: 'media_1' });

  const editor = embedFrameChild({
    params: { path: ['p', 'run_demo_1', 'parents'] },
    searchParams: { revision: '3' },
  });
  assert.equal(editor.type, PageEditorRoute);
  assert.deepEqual(await (editor.props as { params: Promise<unknown> }).params, {
    campaign: 'run_demo_1',
    page: 'parents',
  });
  assert.deepEqual(await (editor.props as { searchParams: Promise<unknown> }).searchParams, { revision: '3' });

  const quiz = embedFrameChild({ params: { path: ['q', 'quiz_demo_1'] } });
  assert.equal(quiz.type, QuizPage);
  assert.deepEqual(await (quiz.props as { params: Promise<unknown> }).params, { quiz: 'quiz_demo_1' });

  const brain = embedFrameChild({ params: { path: ['brain'] }, searchParams: { tab: 'connections' } });
  assert.equal(brain.type, BrainPage);
  assert.deepEqual(await (brain.props as { searchParams: Promise<unknown> }).searchParams, { tab: 'connections' });

  const pages = embedFrameChild({ params: { path: ['pages'] }, searchParams: { campaign: 'run_demo_1' } });
  assert.equal(pages.type, PagesPage);
  assert.deepEqual(await (pages.props as { searchParams: Promise<unknown> }).searchParams, { campaign: 'run_demo_1' });

  const settings = embedFrameChild({ params: { path: ['settings'] } });
  assert.equal(settings.type, SettingsScreen);
  assert.ok((settings.props as { who_looked?: unknown }).who_looked, 'Settings keeps its Who looked part');
  assert.ok((settings.props as { today_limits?: unknown }).today_limits, "Settings keeps its Today's limits part");

  const results = embedFrameChild({ params: { path: ['results'] } });
  assert.equal(results.type, ResultsPage);
  assert.equal(embedFrameChild({ params: { path: ['..', 'secret'] } }).type, NotFoundContent);

  const unknown = embedFrameChild({ params: { path: ['not-here'] } });
  assert.equal(unknown.type, NotFoundContent);
});
