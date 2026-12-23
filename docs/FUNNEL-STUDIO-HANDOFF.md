# Funnel Studio: handoff (F93)

Owner testing and merge pending. The app is switched off for every company
until Trevor says otherwise. Nothing in this document has been live-tested on a
client account, and nothing here says the app is released to clients.

At the final checkpoint, in OFFLINE_CHECKS mode, the phase hand-off line is:

> Source, independent review and the repositories' own checks complete. Owner
> testing and merge pending.

This document carries what F93 must hand over: what was built in each of the
four repositories, how a company is switched on and off again, the three proofs
before the build, the nine owner proofs and three measurements with a blank for
each result, what Trevor must set up, the libraries and their licences, the
design import marked **not run against the real service**, and what is
deliberately different from what was shown on the call.

The screens and their parts are in `docs/FUNNEL-STUDIO-SCREENS.md`. The app
contract is `docs/CONTRACT.md`; the doors are in `docs/INTERFACE.md`; releasing
and the restore drill are in `docs/RELEASING.md` and `docs/RUNBOOK.md`.

## 1. What was built, in each of the four repositories

The phase has 59 pieces: 41 in Funnel Studio (the new repository), 12 in
onboarding, 5 in Command Center and 1 in 999. All work ran offline with
stand-ins and saved samples; no account, project, repository, key, message,
publish, spend or install was created by the build. The branches are
`ufa-app/build` (the build branch) and `ufa-app/phase-2` (the check-only pull
request branch) in each repository.

### Funnel Studio (41 pieces)

| Group | Pieces | What they do |
| --- | --- | --- |
| Contract and shell | F64, F65 | The frozen app contract and sample files, the tables in `0001_core.sql`, the frame (S0), the menu (S1), the dark default and light choice, the per-company switch, the parts list, the one browser test. |
| Screens | F73, F74, F75, F76, F77, F78, F79, F80, F81, F82, F83, F84, F85, F86, F87, F88, F89, F90, F91 | Chat list (S2), Home and starters (S3), ad picker (S3a), conversation and docked agent (S4), steps and progress (S5), result cards, question card, changes bar, page editor and its selection/style/section/history parts (S6), Brain Connections and Memory (S7), Skills and Knowledge (our design), Results and Add tile (S8), quiz step view (S9), funnel map (S10), Pages/Quizzes/Tests/Leads and Ads/Alerts/Ideas/Team/Settings/Help plus the setup pill (S11). |
| Walls, sign-in and work | F94, F95, F96, F97, F98, F99, F100, F101, F102, F103, F104, F105 | Company walls, engine pin and cloud store connection, pairing/pass/frame/direct sign-in, the six signed door calls, jobs and the keeper, model connection, the app's own agent, sandbox runner, page worker, toolbox, Convert & Flow link and sign-in window, events and live updates. |
| Approvals, files and service | F107, F108, F109, F110, F111, F112, F113 | Approvals records and the one owner decision, files and the private preview, support access and admin console, environments/checks/releasing, health/limits/runbook, Connections window, board strip. |
| Integration and handoff | F93 | This integration test, the sign-in wall test, the completed browser test, the screens document and this handoff. |

**Folding state at this revision (be4da29e on `ufa-app/build`):** all accepted
pieces are folded except F88 (Results, accepted on `F88-1`) and F113 (board
strip, accepted on `F113-1`); their fold and their parts lines are the
integrator's next fold-in. F92 is accepted on its own branch (head `a6b095e6`)
and waits only for the integrator's fold into onboarding. F89's Add tile window
is in the tree and waits for the host F88 supplies. The menu greys Results
until F88 is folded; the browser test's screen-coverage check fails while a
screen S0 to S11 is missing from the parts list, by design (F93-A7).

### Onboarding (12 pieces)

| Pieces | What they do |
| --- | --- |
| F66, F67, F68, F69, F70, F71, F72 | The engine's studio commands: app command registry and origin tag, picture cards and stop, section move/copy/hide/delete and block map, style commands and picture swap, page history/undo/redo/restore/versions, funnel map data, tile data and tile request, quiz step pages and step commands. |
| F92 | Engine integration: the real handlers behind the registry, one Result from chat, command line and queued action, the revision chain across app commands and chat words, and the agent instruction section for the header line, origin tag and first campaign. |
| F106 | Design import from Figma into the run folder and media library; saved responses only in tests; says what it does not bring in. |
| F114 | Pack builder: one archive of the engine, Skills 6, 44 and 71, shared helpers and engine test folders, with a file list and digests. |
| F115 | Cloud door for Skill 86: forwards campaign commands to Command Center's forwarder when the app is on; says the app runs timed work; never a second writer. |
| F116 | Moving a company's campaigns between box and app with a digest, one authority, safe to run twice. |

### Command Center (5 pieces)

| Piece | What it does |
| --- | --- |
| F117 | Pairing and the pass: one additive table, the Connect Funnel Studio Settings panel, the public-key pairing and the 60-second one-use pass. |
| F118 | The Funnel Studio menu entry (on every paired box, with or without a campaign) and the frame page; under 768 pixels it opens the app as a top page. |
| F119 | Pulls the app's events into the same board and campaign record path as a box-run campaign; one main card and at most five stage cards, marked "Run from: the app". |
| F120 | The local door forwarder only the box's own token can call; adds nothing and decides nothing. |
| F121 | The approvals mirror: one inbox row and one waiting row; a decision is sent to the app with a fresh pass and confirmed there. |

### 999 (1 piece)

| Piece | What it does |
| --- | --- |
| F122 | The claude-nine door: one instruction folder mapping "open my funnel app", "have the app build that page" and "what did the app finish?" to the interface calls, through Command Center's forwarder when present. |

## 2. How a company is switched on and off again

The switch is one column, `companies.app_on`. It is `false` in
`supabase/migrations/0001_core.sql` for every company, and merging or releasing
the app switches nobody on. Only BlackCEO support in the admin console (F109)
changes it, under a named BlackCEO account with the second sign-in step.

**Off for a company (default).** The frame shows one screen: "Funnel Studio is
not turned on for your company yet." Every other address answers "not found"
and holds no company data. The company's campaigns live in the engine's store
on its box exactly as before; the box's engine is the one authority for
campaigns.

**On for a company.** Before switching on, the company is moved once (F116):
the box's engine exports its campaigns to one move file with a digest, the app
imports it through the door's `transfer_campaign` import, and the moved
campaigns are stamped so the box's engine reads them and never writes them.
Supabase is then the one authority for that company's campaigns; the box's
engine hands every command to the app's cloud door (F115). Running the move a
second time changes nothing; the move can be reversed the same way.

**Off again.** Switching back to the box is the same move in the other
direction (export from the app, import on the box, stamp both sides). Freezing
a company in the admin console (F109) is separate: it denies sign-in, stops
jobs and destroys the stored Convert & Flow sign-in and model keys, and deletes
no campaign record. No step of this build switched any company on.

## 3. The three proofs before the build (Design 12)

These were run once by separate jobs on 22 December 2026 and reported in
`Ultimate-Funnel.spec.md` (Design 12). This build did not run them again and
does not count them as owner testing. Each row has the reported result or NOT
DONE and a blank for Trevor's own record.

| # | Proof | Reported result (22 December 2026) | Result / blank |
| --- | --- | --- | --- |
| 1 | From one Vercel Sandbox with no OpenClaw, a hidden Chrome signs in to Convert & Flow from a stored token and installs one draft page in the test location, start to finish. Part b: the owner signs in inside a sandbox's Chrome and the app keeps that token for a second install. | **PARTLY.** First run: hidden Chrome reached the sign-in page and Skill 6 signed in from the stored token, made a draft funnel and page, put the code in a code block, saved and read it back; nothing published. Not done: part b (sign-in window), several code blocks on one page, second version, split test, going live. Three tool/timing faults are phase one's F42 work; the SEO-box timeout cause is NOT YET KNOWN. | Result: PARTLY; outstanding parts NOT DONE. Trevor's result: ______ |
| 2 | The pinned engine imports and runs one no-model command inside a Vercel Python function, with its records in a Supabase test project. | **PARTLY, then PASS for Supabase; engine still a stand-in.** First run: PARTLY with two stand-ins (plain PostgreSQL/PostgREST; a Skill 71 script). Second run on real Supabase: PASS for the wall, sign-in code and hook, private-channel live updates, Vault, job locks and worker user (72 checks, none failed); engine still a stand-in; both test projects deleted afterwards. Not proven: the engine, the real keeper, a sandbox with a browser, Command Center's pass, a real emailed code, live updates after a pass runs out, many users, the database certificate. | Result: Supabase PASS; engine NOT DONE. Trevor's result: ______ |
| 3 | A test page in a frame, with the pass and no cookies, opened from a Command Center on a Mac in Safari and Chrome, on an iPhone, and from a link in Telegram. | **PASS in the cloud with test pages** (Chrome 159 and WebKit 27.2, desktop and iPhone): framed and top-page entry worked with no cookie and no page storage, and the pass never appeared in a web address; late, reused, changed, other-key, unsigned and unpaired requests were refused. Trevor's own iPhone Safari and Telegram taps: "BOTH WORKED". Not reported: Safari on a Mac; not covered: pass reuse inside 60 seconds (closed by F96-A1), the fresh-pass request, a real owner sign-in. Test pages deleted afterwards. | Result: PASS in cloud; open items NOT DONE. Trevor's result: ______ |

## 4. The nine owner proofs (NOT DONE until Trevor runs them)

Run on Trevor's own company first, before the app is switched on for any
client. Every proof is NOT DONE in this build. Write the result in the blank.

1. **Sign-in.** Open the app's own address in a private browser window without
   signing in, and try a file link and a preview address. Expected: the
   sign-in page only, and no campaign name, draft, ad, note, number, file or
   approval. This first proof is required before any client uses the app.
   Result: NOT DONE. ______
2. **Two companies.** With two test companies, try by hand to see company B's
   chats, pages, files, connections and approvals from company A. Expected:
   nothing. Result: NOT DONE. ______
3. **The three ways in.** Open from Command Center's menu on a Mac, on an
   iPhone, and from the link in Telegram. Expected: it opens each time with one
   sign-in. Result: NOT DONE. ______
4. **Command Center off.** Stop Command Center, sign in at the app's own
   address with the emailed code. Expected: the same app and the same
   campaigns. Result: NOT DONE. ______
5. **Every box off.** With the box, OpenClaw and Command Center all off, have
   one page built, checked and installed as a draft in the test location.
   Expected: it finishes. Result: NOT DONE. ______
6. **The owner's yes.** Expected: the yes publishes both versions in the test
   location with Convert & Flow's own split test between them, and nothing
   publishes without it. Result: NOT DONE. ______
7. **One campaign everywhere.** Start in Telegram, carry on in the app, finish
   from claude-nine. Expected: one campaign and one set of cards on the board.
   Result: NOT DONE. ______
8. **Kill a job in the middle.** Expected: it carries on within about a minute
   and nothing is done twice. Result: NOT DONE. ______
9. **Unlink Convert & Flow.** Expected: the stored sign-in is gone, and jobs
   wait and say so. Result: NOT DONE. ______

### The three measurements

Write the times down on Trevor's own company; no speed is promised before
these are measured.

1. From the request to the first step shown: NOT DONE. ______
2. From the request to the first draft page: NOT DONE. ______
3. From a change in the editor to the new revision shown: NOT DONE. ______

## 5. What Trevor must set up (Design 9)

Names and choices only; no secret value is asked for or written in this
repository or this document.

1. One new private GitHub repository (DEFAULT name: `funnel-studio`), empty.
2. One Vercel team on the Pro plan and one project for the app, with Fluid
   compute on; in the team's member settings, turn off the switch that adds
   anyone who pushes code as a paid seat.
3. One Supabase organization on the Pro plan with two projects: Test and Live.
4. A web address for the app, under a domain BlackCEO owns; Trevor picks the
   name.
5. An email sender for sign-in codes, on a BlackCEO address.
6. A read-only way for the app's build to fetch the pack from the onboarding
   repository.
7. Spend limits in Vercel and Supabase, and who receives the alerts.
8. The names of the BlackCEO people who may open a support window.
9. One Convert & Flow test location for the three proofs.
10. The decisions in `Review-and-Ratings.md`, "Open decisions".

Every secret is typed by Trevor or a person Trevor names straight into Vercel's
and Supabase's own settings pages. No Vercel, Supabase or operator key is put
on a client box. A preview build holds no Live key. The release to Live is its
own named step waiting for Trevor (F110).

## 6. Libraries and their licences

Every package in `apps/web/package.json` and its licence, as recorded in
`README.md` ("New software"). No piece after F64 adds or removes a library.

| Library | Version | Licence | Used for |
| --- | --- | --- | --- |
| next | 16.5.3 | MIT | the app's framework and routes |
| react | ^19.3.1 | MIT | the screens |
| react-dom | ^19.3.1 | MIT | the screens in the browser |
| lucide-react | ^0.577.0 | ISC | our icon set |
| framer-motion | ^12.43.0 | MIT | motion |
| recharts | ^3.11.3 | MIT | charts |
| react-markdown | ^9.1.0 | MIT | the agent's words |
| zod | ^4.6.7 | MIT | shapes and schemas |
| zustand | ^5.1.1 | MIT | screen state |
| tailwindcss | ^3.4.19 | MIT | the look's utility styles |
| @xyflow/react | 13.1.0 | MIT | the funnel map (F85) |
| react-grid-layout | 3.1.0 | MIT | dragging and resizing tiles in Arrange (F88) |
| @supabase/supabase-js | ^2.121.0 | MIT | Supabase database, sign-in, storage and live updates |
| @supabase/ssr | ^0.12.7 | MIT | Supabase sessions in the Next.js app |
| @vercel/sandbox | ^5.4.1 | Apache-2.0 | starting a job's sandbox (F101) |
| typescript | ^5.9.3 | Apache-2.0 | type-checking and building the TypeScript source |
| tsx | ^4.23.16 | MIT | running TypeScript unit tests with `node:test` |
| @playwright/test | ^1.58.1 | Apache-2.0 | the phase's one browser test (F65, F93), run on GitHub and the second Mac only |
| @types/node | ^20.19.43 | MIT | Node type definitions |
| @types/react | ^19.3.4 | MIT | React type definitions |
| @types/react-dom | ^19.3.0 | MIT | React DOM type definitions |
| postcss | ^8.5.35 | MIT | CSS processing for Tailwind |
| autoprefixer | ^10.7.1 | MIT | CSS vendor prefixes for Tailwind |

Python: the engine's host, pack fetch and tests use the Python standard library
only (plus the pinned pack's own files); nothing is installed on a client
machine. No Docker and no container is used by the build or the tests. The
fallback if the map or grid library failed the production build is a plain row
of boxes and move up / move down; neither fallback was needed.

## 7. Design import

The Figma design import (F106) is **not run against the real service**. Its
tests use saved sample responses only; no token value is stored or printed;
with no token the command answers "not linked" and makes no call. The first
real import is Trevor's own, after he links a Figma token in the Connections
window. It brings the frame's picture, words in reading order, colours, font
names and pictures; it does not bring a working layout, font files,
components, prototype links, effects or hidden layers, and the card says so.

## 8. What is deliberately different from what was shown on the call

| # | On the call | Ours | Why |
| --- | --- | --- | --- |
| 1 | A way to start "from a Figma design", seen as a card, never used | "From a design in Figma" (F106): the frame's picture, words, colours, font names and pictures; the agent builds the page; says what it does not bring | What their import brings in was never shown. **Not run against the real service** until Trevor's first import. |
| 2 | The ad picker read a customer's live ad account | Reads this company's stored ad records, numbers from the last daily reconciliation, dated; never calls an ad platform | The app never calls an ad platform; the engine does, in phase one. |
| 3 | One green Accept | Accept keeps drafts at once; anything going live first shows one confirmation sheet listing exactly what goes live | Only the signed-in owner makes anything live, knowingly. |
| 4 | A Publish button (seen on the quiz, not pressed) | "Ask to publish", then the owner's yes on the existing approval record | One approval path for chat and app; the app can ask, never say yes. |
| 5 | Free style controls | Fixed list: corner, fit, opacity, show/hide, text size, bold, italic, underline, strike-through, alignment, palette colour, link, swap picture | These are the controls on screen; free CSS or HTML would break page checks and the undo chain. |
| 6 | "New section" (seen, not pressed) | Ask the agent to write one there, or copy the section above | What followed was not shown; the app never writes copy itself. |
| 7 | A dozen outside products under Connectors | Only the tools this product can use, each with its true state | Listing a tool we cannot use would be a false promise. |
| 8 | Memory that updates itself | The agent may suggest a note; it is saved only when the owner accepts | Not shown; nothing about an owner is remembered silently. |
| 9 | A new tile or page "within a minute" | No speed is promised; Trevor measures three times on his own company | The pages shown were made before the call. |
| 10 | A page knowing a visitor's age or place | Not in phase two | No screen showed it; the phase one folder has the full answer. |
| 11 | Pop-ups | Not in phase two | Not seen and not mentioned on the call. |
| 12 | Lines on the map all read "Default" | Labelled "Always" or with the answer that leads there, computed from records; no hand drawing | A branch by answer was not seen; changing a route is done by asking the agent. |
| 13 | Dark only | Dark by default; light as a choice | Light is our addition. |
| 14 | Desktop only | A phone form for every screen (drawer, tabs, stacked columns, no sideways scroll) | Owners arrive from Telegram on a phone. |
| 15 | Two small arrows at the end of the picture bar (never pressed) | Previous picture and next picture; they only move the selection and send nothing | Nothing on the call shows what they do; nothing seen is dropped. |
| 16 | A separate card for every picture the agent made | The same, for work started in the app; one picture card per picture, only for commands carrying the app's origin | Phase one sends no card for a single picture; phase one's own events do not change. |

Also deliberately different or ours: the light look, the phone form and the
Skills and Knowledge tabs (their contents were never seen); the "open now"
mark for the call's "Viewing"; the table's copy and download buttons were seen
and are **not built** (written reason in `docs/FUNNEL-STUDIO-SCREENS.md`, S4);
the board strip is our design. No name, logo, icon file, picture, exact
sentence or code of another product is in the app's folders.

## 9. What was checked, and what was not

- **Run mode OFFLINE_CHECKS.** Builders wrote source and tests and ran the
  feature's own tests through `ufa_offline.sh` with network off, an empty home,
  no Docker and no browser. The checker ran the same way and read the source.
- **GitHub's own checks** run at the three marks (A, B, C) on the check-only
  pull request: unit tests, engine Python tests, the production build, the
  browser test on every screen S0 to S11 in the parts list, the company-wall
  test and the secret search. The browser test never runs on the main Mac; on
  the second Mac it runs only through `ufa_browser.sh`.
- **F93's own tests** prove: every API route refuses a caller with no session
  and returns no company data, and the page shell holds none; a conversation
  runs with no box, no OpenClaw and no Command Center from a stored message to
  a decided approval and still shows a step event that arrives after a reload;
  one campaign worked through the door, the app (words, moved section, restyled
  picture, undo) and the door again gives one record, one five-revision chain
  and one approval per decision from stored events; the screens and this
  handoff contain every required part and proof; and the repository search
  finds no page-file route or visitor link to the app's address, no engine or
  skill source outside the fetched pack, and no call to an OpenClaw folder,
  program or port.
- **Not done here:** anything live. No client account, no Convert & Flow call,
  no ad spend, no publishing, no message, no install, no merge to a main
  branch, no repository/Vercel/Supabase project or account, no sandbox, no key.
  The three proofs before the build were reported by separate jobs and were not
  re-run; the nine owner proofs and three measurements wait for Trevor on his
  own company. Until then the app stays switched off for every company.
