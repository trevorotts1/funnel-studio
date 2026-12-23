# Funnel Studio: the app frame, menu, look and switch (F65)

F65 builds the shell every later screen lives in: S0 (the frame) and S1 (the
menu), the one look token file, the dark default and the light choice, the
per-company app switch, the phone drawer, the parts list, the first version of
the one browser test, and this document.

Everything here is drawn with our own words, names, colours, mark and icon set.
No other product's name, logo, icon file, picture, sentence or code appears in
the app's folders. `apps/web/tests/unit/frame.test.ts` searches for a list of
forbidden words, forbids picture and icon files under `apps/web/src`, and checks
that the shell carries no campaign data.

## What is here and where

| File | What it does |
| --- | --- |
| `apps/web/src/app/layout.tsx` | the root layout: injects the token CSS and wraps every route in `AppFrameRouter` |
| `apps/web/src/app/not-found.tsx` | the answer for an address that is not here |
| `apps/web/src/app/globals.css` | the frame, menu, drawer, phone and shared-part styles; it reads only token variables and writes no colour |
| `apps/web/src/components/ui/tokens.ts` | the one token file: colours for dark and light, spacing, corners, type sizes, widths and motion |
| `apps/web/src/components/ui/primitives.tsx` | the small shared parts: button, chip, tag, card, tabs, window, empty state, loading card, tooltip, look choice and our mark |
| `apps/web/src/components/frame/access.ts` | the switch gate and the route table of the frame slots |
| `apps/web/src/components/frame/session.ts` | the company record shape and the `/api/session` request (no cookie inside a frame) |
| `apps/web/src/components/frame/prefs.ts` | look and menu-width preferences, the `screen_prefs` row mapping and the one first-party cookie |
| `apps/web/src/components/frame/Menu.tsx` | the rail and the wide menu: top entry, four groups, thirteen entries, setup pill and account chip |
| `apps/web/src/components/frame/AppFrame.tsx` | the frame: gate states, three columns at most, phone drawer and tabs, keyboard and focus handling |
| `apps/web/src/components/frame/AppFrameRouter.tsx` | client wrapper: pathname, phone width, frame detection and the `/api/session` fetch |
| `apps/web/src/lib/nav.ts` | the menu list: the top entry, four groups and thirteen entries in the order of S1 |
| `apps/web/src/lib/parts.ts` | the integrator's parts list; F65 creates it with the frame's own two lines |
| `apps/web/playwright.config.ts` | one worker, one page at a time, one browser file |
| `apps/web/tests/browser/funnel-studio.spec.ts` | the one browser test, first version (F93 completes it) |
| `apps/web/tests/unit/frame.test.ts` | the unit tests for every acceptance row of F65 |

## The frame (S0) and the two ways it is drawn

The app is its own site with its own full-screen layout. It draws the same way
inside the full-window frame of Command Center's page (F118) and as a top page
at the app's own address (F96). Nothing of Command Center's code is imported and
nothing here needs OpenClaw.

Three columns at most: the menu on the left, the screen in the middle and the
agent docked on the right. On the conversation screen the docked agent gives way
to the chat list beside the menu. The frame carries the slots of
`docs/CONTRACT.md` section 5: `screen:home`, `screen:conversation`,
`screen:editor`, `screen:quiz`, `screen:brain`, `screen:results`, `screen:pages`,
`screen:quizzes`, `screen:tests`, `screen:leads`, `screen:ads`, `screen:alerts`,
`screen:ideas`, `screen:team`, `screen:settings`, `screen:help`, `chat-list`,
`docked-agent`, `setup-pill` and `board-strip`.

A piece draws another piece's part through its slot and tests against a
stand-in: pass `slots` to `AppFrame`. Every slot also has an element with
`id="fs-slot-<slot>"` and `data-slot="<slot>"` (`slotElementId`), so a real part
can fill it through a portal when it does not pass one.

States of the frame:

- **Signed out** — the bare shell, no menu and no data. Children (such as F96's
  sign-in page) are drawn inside it.
- **Not turned on for this company** — one screen says
  "Funnel Studio is not turned on for your company yet." Every other address
  under the app answers "not found", with no menu and no company data.
- **Loading** — the frame with grey outline panels.
- **A piece not folded in yet** — its menu entry is greyed with "coming in this
  build" and is not a link.

## The menu (S1)

`apps/web/src/lib/nav.ts` holds the one list, in the order of S1:

- Top entry: **Your agent** (`/c/new`, outlined when open).
- **Know**: Team, Ideas, Alerts (a dot on Alerts when `alerts_dot` is passed).
- **Traffic**: Ads.
- **Funnels**: Results, Pages, Quizzes, Tests, Leads.
- **Workspace**: Brain, Settings, Help.

That is one top entry, four groups and thirteen entries. The thin rail (44
pixels) and the wide menu (180 pixels) draw the same list; the choice is
remembered per person (`screen_prefs.menu_width`), in one first-party cookie as
a top page and in memory from the session record inside a frame. Bottom: the
setup pill ("Setup 3 of 8") and the account chip. The setup pill is a link to
the setup screen once the `setup-pill` part is folded in the parts list and a
plain label with no pointer cursor until then; the slot `setup-pill` lets F91
supply the real checklist. The account chip is a button that opens the account
menu, which holds `LookChoice` (dark or light). The chip shows the owner's
label, the company name and "Back to Command Center" only when the company has
a paired Command Center (`paired_command_center_url`, from the company's
`paired_boxes` row).

An entry is a link only when its slot is folded in: `foldedSlots()` reads the
integrator's parts list. An entry not folded in is greyed with "coming in this
build" in its `title` and `aria-description`, not as a second visible line, so
the wide menu fits an 800-pixel laptop and the phone drawer shows the account
chip whole. Active entries are matched by `activeEntryForPath` (`/c/...` marks
Your agent; `/p/...` marks Pages; `/q/...` marks Quizzes).

## The look (dark default, light choice)

Dark is the default. Light is our addition, chosen from the account chip's menu
(`LookChoice`) or in Settings (F91 hosts it there and writes
`screen_prefs.look`); the frame reads the look from the session record, the
first-party preference or the address (`?look=light`, `?menu=wide`). An address
choice applies even in a fresh browser with no cookie, and the cookie is written
after it. The frame sets `data-look` on the app wrapper and on the root element.
The shift to light is ours, not something seen on the call.

`apps/web/src/components/ui/tokens.ts` is the only file that writes a colour.
It holds the dark and light palettes (our deep blue-black background and
slightly lighter panels, white and grey text, BlackCEO gold as the one accent,
green only for saved and accept, amber only for the Test and Waiting for yes
tags), plus spacing, corner, type, width and motion numbers. BlackCEO's green
and semantic colours are copied once from Command Center's brand tokens, and the
gold accent from BlackCEO's own brand tokens; nothing is read from Command
Center at run time. `globals.css` and every component read `--fs-*` variables
only. `frame.test.ts` fails on a hex value, a colour function or a named colour
declaration written anywhere else under `apps/web/src`, in the browser test and
config, or in this document. The unit tests also check the F64 scaffold's
`apps/web/tailwind.config.ts` is left as F64 wrote it.

Density follows the call: body text 13 pixels, labels 11, the home heading 32,
list rows 32 pixels high, panels 8 pixels apart, the home box 740 pixels wide,
the conversation 900 at most, the chat list 290, the wide menu 180, the rail 44
and the docked agent a quarter of the width, never under 320. Dark is the
default even when no preference can be read.

## The switch

The switch is per company and lives in `companies.app_on` (F64's table, written
only by the admin console F109). It is off for every company by default, and
merging or releasing the app switches nobody on. The frame reads the switch from
the company's record returned by `/api/session`; never from a box, a cookie or a
browser value (`appIsOn` accepts only the boolean `true`). A box flag or a string
is ignored and a malformed record is treated as signed out.

Set `FUNNEL_STUDIO_PAUSED` to `1` in Vercel to stop all new jobs; remove it to carry on.

## Two frames, one app

- **Inside Command Center's frame** the app sets and reads no cookie. The
  wrapper detects the outer frame (`window.self !== window.top` or the `/embed`
  path F96 serves) before it reads anything, sends `/api/session` with
  credentials omitted and the header `x-fs-frame: 1`, and takes look, menu width
  and company from the session. `prefs.ts` short-circuits before touching
  `document.cookie`, and a unit test proves it with a cookie getter that throws.
- **As a top page** the app uses one first-party cookie, `fs_prefs`, holding the
  look and menu width; `/api/session` is called with same-origin credentials.
  Without a cookie, dark and the rail are used; an address choice (`?look` or
  `?menu`) still applies and is saved to the cookie after it.
- **Phone** — under 768 pixels the layout is the phone form and the app is meant
  as a top page (Command Center sends the owner there, F118). The menu becomes a
  drawer opened by one button at the top left; the columns become tabs (Page and
  Your agent; Chats and Conversation on the conversation screen); nothing
  scrolls sideways. Every control is in reading order, reachable by Tab and
  carries a visible focus ring. Escape closes the drawer, focus returns to the
  button that opened it, and Tab stays inside the open drawer. Motion turns off
  when the device asks for reduced motion.
- **Back to Command Center** shows only when the company has a paired Command
  Center (`hasPairedCommandCenter`).

## The session shape (`/api/session`)

F96 owns the route; the frame expects this JSON shape (anything else is a
signed-out shell):

```
{
  "company": {
    "company_id": "opaque id",
    "company_name": "1 to 200 characters",
    "app_on": false,
    "paired_command_center_url": "https://... or null",
    "owner_label": "optional label for the account chip"
  },
  "prefs": { "look": "dark", "menu_width": "rail" },
  "frame": false,
  "alerts_dot": false,
  "setup_done": 0
}
```

`company` may be `null` for signed out. `prefs` comes from the signed-in
person's `screen_prefs` row. `app_on` comes from the company's `companies` row.

## The parts list (integrator only after F65)

`apps/web/src/lib/parts.ts` starts with the frame's own lines:

```
{ piece: 'F65', screen: 'S0', slot: 'frame', path: '/', label: 'The frame' },
{ piece: 'F65', screen: 'S1', slot: 'menu', path: '/', label: 'The menu' },
```

The integrator adds one line as each screen piece is folded in, for example:

```
{ piece: 'F74', screen: 'S3', slot: 'screen:home', path: '/', label: 'Home' },
```

Slot names are those of `docs/CONTRACT.md` section 5. A line left with
`available: false` is greyed in the menu and skipped by the browser test. Adding
a line puts the screen in the menu and in the browser test with no edit to
either `Menu.tsx` or the Playwright file.

## The browser test

`apps/web/playwright.config.ts` and
`apps/web/tests/browser/funnel-studio.spec.ts` are the first version; F93
completes the file. The config uses one worker, one page at a time, headless,
and waits for the dev server's port (not a page, because before F74 lands `/` is
not a 200 address). The spec reads `PARTS` and opens every available line at
1280 and 390 pixels wide, in dark and in light, as a top page and inside a
stand-in outer frame. It intercepts `/api/session` with stand-in company data
and no live service. On every opened screen it checks there is no sideways
scrolling, that every visible control is reachable by Tab in reading order with
a visible focus ring, and on the phone width that the menu is a drawer that
opens, traps Tab, closes on Escape and returns focus. Further checks prove dark
by default and light on request, that light can be chosen from the address in a
fresh browser, that the menu-width choice survives a reload as a top page, that
the wide menu fits a 1280 by 800 laptop and the phone drawer shows the account
chip whole at 390 by 844, that a frame reads neither the preference cookie nor
sets one, and that an off company sees the one screen while other addresses say
not found.

The browser test never runs on the build Mac. GitHub runs it at the three marks
(F110's check file) and, with `BUILD_ON: SECOND MAC`, the second Mac runs it
through `ufa_browser.sh`.

## What F65 does not do

- F65 does not add a library: `apps/web/package.json` and `package-lock.json`
  stay as F64 wrote them. Every import is already in the F64 scaffold.
- F65 adds no route of its own: F74's `page.tsx` opens `/`, and the other screen
  pieces add their own route folders. Until F74 is folded in, `/` has no page,
  so the frame draws around the not-found screen; the frame's home slot and
  gate are ready and unit-tested with a stand-in.
- F65 writes nothing live, starts no sandbox, reaches no Vercel or Supabase
  project, puts no key anywhere and opens no browser on the build Mac. The
  production build (`next build`) and the browser test are run by GitHub at mark
  A; the unit tests are run through `ufa_offline.sh`.
- F91's Settings screen hosts `LookChoice` and writes `screen_prefs`; F73 and
  F75 supply the chat list and docked agent through their slots; F96 supplies
  `/api/session` and the embed route; F93 completes the browser test and the
  screens document.
