# Funnel Studio: the app of Ultimate Funnel AI

Funnel Studio is the cloud app of Ultimate Funnel AI: its own repository,
hosted by Vercel, with Supabase as its database, opened inside Command Center,
with nothing to install. Every visitor page lives only inside the client's own
Convert & Flow account; the app never serves a visitor page. The app is
switched off for every company until Trevor switches it on.

## What is in this repository

- `apps/web/` — the app (Next.js and TypeScript, the same major versions
  Command Center uses), its unit tests under `apps/web/tests/unit/` written
  for `node:test` (no vitest), and the one Playwright browser file
  `apps/web/tests/browser/funnel-studio.spec.ts` (F65, F93).
- `apps/web/src/lib/contract/` — the app contract as zod schemas, with one
  sample file per shape under `apps/web/tests/fixtures/`. The written contract
  is `docs/CONTRACT.md`.
- `supabase/migrations/0001_core.sql` — the app's own tables. Every table has
  `company_id`, row rules switched on in the same file, and no column for a
  secret value. Safe to apply twice.
- `engine/` — the pinned pack's place (F95 puts the pin and the cloud
  connection here). The engine itself is never edited in this repository.
- `docs/` — the contract and, from later pieces, the interface, screens,
  handoff, releasing and runbook documents.

This repository holds no funnel rule, no skill or engine source, and no page
for visitors. It writes nothing to any client's machine and puts no key
anywhere.

## Scaffold (F64)

Run the commands from `apps/web/`:

```
npm ci
npm run test:unit
npm run typecheck
```

- `test:unit` runs every `tests/unit/*.test.ts`; a test that never ends fails by
  name after two minutes.
- `build` (`next build`) is the production build; F65 adds the app frame and
  layout that the first production build needs.
- Node 22.19 or later is required (the Supabase client and `@vercel/sandbox`
  do not run on Node 20); GitHub uses Node 22, this build Mac uses Node 26 from
  `/opt/homebrew/opt/node@26/bin`.

F64 makes no screen, no route, no model call and no call to the engine. Its
only test file is `apps/web/tests/unit/contract.test.ts`; it loads every sample
file through its schema, checks the tables and the contract, and never opens a
browser, reads a credential or reaches a live service.

No later piece edits `apps/web/package.json` or `apps/web/package-lock.json`.
Every library the app uses is listed once here. A piece that believes it needs
another asks the orchestrator; a new library is a serial change to this list
and its licence below.

## New software

The libraries Command Center already uses, at the same major versions; the
Supabase and Vercel Sandbox client libraries (versions read from their package
pages on 22 December 2026); and two open-source browser libraries. Every
package in `apps/web/package.json`, with its licence:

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

`@xyflow/react` 13.1.0 and `react-grid-layout` 3.1.0 are the two open-source
libraries named in the spec (both MIT). The fallback if either fails the
production build is a plain row of boxes for the map and move up / move down
for Arrange. No other runtime library is added.
