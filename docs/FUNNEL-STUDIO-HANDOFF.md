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

**Folding state on 23 December 2026 (`ufa-app/build`):** all 41 pieces are
folded, F88 (Results) and F113 (board strip) included, and F92 is folded into
onboarding. The work that joins the pieces is still being folded in; the list
of what is left before going live is in section 10.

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

**On for a company.** Before switching on, the company is moved once (F116).
After the box is paired the owner does it in Command Center: Settings, "Connect
Funnel Studio", "Move my campaigns from this box". The card says how many
campaigns the box holds and moves them after the owner's yes. A box with no
campaign, page or quiz is done by itself when the owner sends the Convert & Flow
sign-in there. No client types a command: Command Center starts the engine's own
move, which support can also run by hand on the box:

```
python3 -m ufa.campaign.commands.run move --client <the company id Command Center uses>
```

It asks Command Center whether the pairing works before it locks anything. Then
the box's engine makes one move file with a digest, Command Center
(`/api/funnel-studio/move`) signs it and gives it to the door's
`transfer_campaign` import, and both sides stamp the campaigns moved. From then
on the box's engine reads them, never writes them and starts no new campaign.
Nothing on the box is deleted.
`/admin` shows "Campaigns not moved yet" and refuses to turn the app on until it
is done. The owner can send the Convert & Flow sign-in from Command Center's
Settings as soon as the box is paired, before the app is on. Each moved campaign
gets one chat in the app, which opens it.
If the move stops half way, press the button (or run the command) again. Only
campaign records move: when the box also holds pages or quizzes the card says so
before the yes, and the command stops unless `--campaigns-only` is added.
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

The order to do it in, step by step, is section 10.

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
only (plus the pinned pack's own files), with three exceptions named in
`engine/requirements.txt`: `psycopg` 3 (LGPL-3.0), the database driver, and
`click` (BSD-3-Clause) and `requests` (Apache-2.0), which Skill 44 needs. Nothing is
installed on a client machine. No Docker and no container is used by the build or the tests. The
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

## 10. Putting it live, step by step

Written for an owner who is not a programmer. Do the steps in order. Do all of
them for **Test** first; do **Live** only in step 10. "The technical person" is
whoever Trevor names for the steps that need a terminal. Nobody ever sends a
password or key by chat or email: it goes straight from one settings page into
the next.

**Before you start.** All the checks on the pull request in the
`funnel-studio` repository must be green, and the open points at the end of
this section must be settled. If one is not, stop there.

1. **Open the accounts (Trevor).** One Vercel team on the Pro plan. One
   Supabase organization on the Pro plan with two projects, named Test and
   Live. In both, set a spending limit and choose who gets the alert. In
   Vercel's member settings, turn off the switch that adds anyone who pushes
   code as a paid seat.
2. **Choose two web addresses (Trevor).** One for Test and one for Live, under
   a domain BlackCEO owns. Use a plain name with nothing after it.
3. **Connect the code to Vercel (technical person).** Make one Vercel project
   from the `funnel-studio` repository.
   - Set Root Directory to `apps/web`. Leave on the choice that includes files
     outside that folder.
   - Turn Fluid compute on.
   - Under Production, turn off "Auto-assign Custom Production Domains". From
     then on, merged code never reaches the Live address until a person presses
     Promote.
   - Give the Live address to Production. Give the Test address to Preview, on
     the branch being tested.
   - Under Deployment Protection, turn Vercel Authentication off. Left on,
     Vercel's own sign-in page stands in front of the Test address, so Command
     Center cannot show the app and the app cannot call its own engine. The
     app's own sign-in still protects every page: that is owner proof 1.
4. **Put the tables in the Test database (technical person).** In GitHub, make
   the environments `test` and `live`, and make Trevor the required reviewer of
   `live`. GitHub offers that reviewer on a private repository only on its
   Enterprise plan; on the Pro plan used now the choice is not there, and
   Release refuses to touch Live until Trevor chooses what takes its place
   ("The named approval step for Live" in `docs/RELEASING.md`). Put the Test database address in `test` as `TEST_SUPABASE_DB_URL`.
   For the first time, before anything is merged, run
   `supabase/config/apply-migrations.sh` against Test. After that, GitHub does
   it by itself each time a change is merged. Running it twice does no harm.
   Then paste `supabase/config/test-clock.sql` into the Test project's SQL
   Editor and run it: it wakes the keeper on Test every minute.
5. **Finish the Supabase settings (technical person).** In the Test project:
   - Authentication, Hooks: turn on the Custom Access Token hook and choose
     `public.custom_access_token_hook`. Without it, nobody belongs to a company.
   - Authentication, Hooks: turn on the Before User Created hook and choose
     `public.hook_reject_google_signups`, so Google sign-in never makes a new account.
   - Authentication, Providers: turn on Google with BlackCEO's Google OAuth
     client and add the app's `/api/auth/google/callback` address to Supabase's
     redirect URLs.
   - Data API settings, Exposed schemas: add `ufa`. Without it, the screens stay
     empty.
   - Integrations: check that Vault is on. It keeps the owners' keys locked.
   - In the Test project only, in Vault, add `test_app_address` and
     `test_cron_secret` ("The clock on Test" in `docs/RELEASING.md`).
   - Give the database user `worker` a long password of its own with the
     terminal command `\password worker`, which keeps it out of the logs.
   - Authentication, Emails: set BlackCEO's own email sender. In the "Magic link
     or OTP" and "Confirm sign up" emails, put `{{ .Token }}` in place of the
     link. Without it, owners get a link and never see the code.
   - Authentication, Users: add each BlackCEO support person. Copy each User
     UID for step 7.
6. **Build the worker image (technical person).** This is the small computer
   that builds pages. First publish the engine pack from the onboarding
   repository ("The engine pack" in `docs/RELEASING.md`), and check that
   `engine/pin.json` names that same pack. Vercel cannot build the app before
   the pack is published. Then
   fetch the pack with `engine/fetch_pack.py` and run
   `engine/image/build.sh` with the pack's folder and an image name. It needs
   Docker, and never runs on Trevor's main Mac. Write down the image name.
7. **Type the settings (Trevor or a named person).** The table "Settings" in
   `docs/RELEASING.md` says what to type for each one. Fill in the Preview side
   with Test values now. Then redeploy.
8. **Check that Test is alive (support).** Open the Test address in a private
   window: you must see the sign-in page and nothing else. Sign in as support
   ("BlackCEO support accounts" in `docs/RELEASING.md`): `/admin` must open.
   Then open `/health`: the keeper must show as beating. (See open point 1
   below.)
9. **Switch on Trevor's own company, then do the proofs.**
   - Support opens `/admin`, makes the company, types the owner's email beside
     it, and makes a pairing code. The code works once, for ten minutes.
   - The owner opens Command Center, then Settings, then "Connect Funnel
     Studio", and pastes the code.
   - The owner sends the Convert & Flow sign-in and presses "Move my campaigns
     from this box" on the same card (section 2). Until the card says there is
     nothing left to move, `/admin` does not turn the app on. Pressing twice
     does no harm. (See open point 5 below.)
   - The app's engine must be working before the move: on a new database its
     first call makes the tables the campaigns go into.
   - Support switches the app on for that company. Every other company stays
     off.
   - Trevor does the nine owner proofs and the three measurements in section 4
     and writes the results in the blanks. Part b of proof 1 in section 3, the
     sign-in window, comes first, because it has never been run for real.
10. **Go to Live (only on Trevor's word).** Do this only when every proof has
    passed.
    - Fill in the Production side of the settings with Live values. Leave
      `UFA_WORKER_DB_URL`, `BLACKCEO_SUPPORT_ACCOUNTS` and
      `BLACKCEO_SUPPORT_IDS` for later: they need the Live tables and users.
    - Merge the pull request of the `funnel-studio` repository into `main` (only
      on Trevor's word). GitHub then updates the Test database by itself and
      Vercel makes the Production deployment. The Live address does not change
      yet.
    - Put `LIVE_SUPABASE_DB_URL` in GitHub's `live` environment. In GitHub, open
      Actions, choose Release, choose Run workflow, and choose `live`. Trevor
      approves it (this needs the required reviewer of step 4; without one the
      run stops and changes nothing). That puts the tables in the Live database. The Release
      choice appears only after the merge.
    - Do step 5 again, this time in the Live project.
    - Fill in the three settings left for later, on the Production side.
    - In Vercel, redeploy the Production deployment so the settings count, then
      press Promote on the new one. The Live address now shows the app.
    - Switch on one company at a time, and move its campaigns first, as in
      step 9.
    - Before the first paying client's data arrives, turn on Supabase's
      any-minute backup and do the restore drill in `docs/RUNBOOK.md`.

**If something goes wrong.**

- To stop all new work: set `FUNNEL_STUDIO_PAUSED` to `1` in Vercel and
  redeploy. Nothing is lost.
- To stop one company: switch it off in `/admin`.
- To go back to the version before: in Vercel, choose Instant Rollback. This
  changes the code only, never the database.

### Still open before these steps can be finished

Found by reading the code on 23 December 2026. Cross each one out when it is
settled.

1. ~~**Support reaches `/admin`, but not yet `/health`.**~~ Settled: the sign-in
   that opens `/admin` opens `/health` too.
2. **Settled: the keeper on Test.** The Test database wakes it every minute
   ("The clock on Test" in `docs/RELEASING.md`). Not yet run on a real Supabase
   project.
3. **No engine pack has been published yet.** Until it is, Vercel cannot build
   the app. The steps, and the key a private repository needs, are under "The
   engine pack" in `docs/RELEASING.md`. Fetching from a private repository was
   tried against a played GitHub only.
4. **The pin must move once more.** `engine/pin.json` names an onboarding commit
   whose `ufa-pack` workflow cannot publish a release. Move it to a commit that
   holds the repair (branch OPUS-TESTCLOCK-ONB), then publish that pack (step 6).
5. **The campaign move carries campaign records only.** The command of section 2
   runs the move from start to finish and `/admin` checks that it was done. The
   pages, quizzes and files a campaign made on the box stay there, because the
   move file of `docs/CONTRACT.md` has no place for them; the command stops and
   says so. There is no command yet that moves a company back to its box.
