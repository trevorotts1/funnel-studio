# Funnel Studio: environments, checks and database changes (F110)

This document covers Design 9 for the pipeline: the three environments, the
settings names each one may hold, the checks that run on every pull request,
the secret search, and how numbered database changes reach Test and Live. No
secret value is written here, in the repository or in any log: every value is
typed by Trevor, or a person Trevor names, into Vercel's, Supabase's or
GitHub's own settings pages. The build never runs a release and never creates
an environment, a project, an account or a key.

## The three environments

| Name | Vercel | Supabase | Data | Convert & Flow |
| --- | --- | --- | --- | --- |
| Checks (GitHub) | none | a throwaway PostgreSQL inside the check | made-up | never |
| Test | preview builds and a fixed "test" address | the Test project | made-up companies | Trevor's own test location, only on Trevor's word |
| Live | the real address (production deployment) | the Live project | clients | each client's own account |

A preview of unfinished code can never reach the Live database. Live settings
exist only in the production scope; a preview build holds Test values only.

## Settings: names per environment, never values

`supabase/config/environments.json` is the one list of setting **names** per
environment. It holds no value, and `supabase/config/environments.mjs` reads it
for the build guard and the tests.

| Environment | Names |
| --- | --- |
| Checks (GitHub) | none: the checks use stand-ins and a throwaway database, and hold no secret |
| Test | `UFA_ENVIRONMENT`, `APP_ADDRESS`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_SECRET_KEY`, `CRON_SECRET`, `TEST_SUPABASE_DB_URL` |
| Preview (inside Test) | all Test names except `TEST_SUPABASE_DB_URL`; a preview build never runs a database migration |
| Live | the same runtime names as Test, plus `LIVE_SUPABASE_DB_URL` |

`LIVE_SUPABASE_DB_URL` is the one name that exists only in Live. In Vercel,
the Preview scope holds Test values and the Production scope holds Live
values; `UFA_ENVIRONMENT` is `test` in Preview and `live` in Production.
Trevor sets that scoping in Vercel's settings page.

`apps/web/next.config.mjs` calls `assertBuildEnvironment` while Next loads the
configuration, before a page or route is built:

- A production Vercel build (`VERCEL_ENV=production`) is the only build that
  may hold a Live-only name; it must not declare another environment.
- Any other build (Vercel preview or development, GitHub checks, or a build
  with no Vercel marker) fails with the name of any Live-only setting it
  holds, or if it declares `UFA_ENVIRONMENT=live`. A Vercel preview build must
  declare `UFA_ENVIRONMENT=test`.
- The error names the setting and never prints its value.

`supabase/config/test_pipeline.py` reads the names per environment from
`environments.json` and proves the preview list contains no Live-only name; it
also runs the guard and the real `next.config.mjs` with stand-in settings and
checks that a preview build holding a Live-only name fails (F110-A2).

## Checks on every pull request

Every check file in `.github/workflows/` runs on a pull request into `main`
(and on pushes to `main`), and none is marked may fail: no job or step in any
workflow sets `continue-on-error`.

| Workflow | What it runs |
| --- | --- |
| `checks.yml` | one job: web unit tests (`npm run test:unit`), the pipeline tests (`supabase/config`) and the engine's Python tests (`engine/tests`), the production build (`npm run build`), and the phase's one browser test (`apps/web/tests/browser/funnel-studio.spec.ts` through `playwright.config.ts`, on Chromium installed in the job) |
| `walls.yml` (F94) | the throwaway PostgreSQL migration apply, the company-wall test and the store unit test |
| `secret-search.yml` | the secret search over the added lines of the pull request |
| `engine-pin.yml` (F95, added with that piece) | the engine-pin check; it carries the same pull-request trigger and no may-fail marking |

`checks.yml` carries the browser-test step from the start, so no later piece
edits it. The check-only pull request is the only thing that starts these
workflows: pushing a feature branch starts none. `release.yml` is not a
pull-request check and never runs on one; see below.

`supabase/config/test_pipeline.py` reads every workflow file and fails when a
check file lacks a pull-request trigger, when a pull-request trigger filters
by path, or when any workflow sets `continue-on-error` (F110-A4). When F95
adds `engine-pin.yml`, the same test covers it automatically.

## The secret search

`.github/workflows/secret-search.yml` checks out the change with full history
and runs `python3 -I supabase/config/secret_search.py --base <base> --head
<head>`. The scanner reads `git diff --unified=0 base...head` and checks every
**added** line; a key that is only removed does not fail the check.

It fails on anything shaped like a key: private-key blocks, cloud access key
ids, GitHub and GitLab tokens, Slack, Stripe, SendGrid, npm, PyPI and Hugging
Face tokens, model-provider keys (`sk-` shapes), Google API keys and OAuth
secrets, Supabase secret and access keys, Telegram bot tokens, JWT-shaped
strings, and any long mixed value assigned to a key-like name (for example an
API key, secret, token or password). Findings name only the file, the line and
the rule; the matching value is never printed (F110-A1).

When it fails, remove the key from the change. If the key was ever real,
tell Trevor so it can be rotated; never add a suppression, a stand-in that
matches a rule, or a real value to make a test pass. Tests build any fake key
shape at run time from pieces, so the test source itself contains no
key-shaped line.

## Database changes

Each change is one numbered SQL file, `supabase/migrations/NNNN_name.sql`, in
its own piece; numbers are never renumbered and a file is never edited after
its piece is folded in. Changes only add: a column is removed in a later
release, after nothing reads it. Every migration is additive and safe to apply
twice, and every new table carries `company_id` and row rules in the same file.
The engine keeps its own tables in schema `ufa` (0011), so each Supabase project
must list `ufa` under API, Exposed schemas; without it the screens read nothing.

- **On a pull request:** `walls.yml` (F94) starts a throwaway PostgreSQL inside
  the runner, applies every numbered migration in order with `ON_ERROR_STOP=1`
  and runs `supabase/tests/walls.test.sql`. No real database is touched.
- **On merge to `main`:** `release.yml` runs `apply-test` in GitHub Environment
  `test` and applies the numbered migrations to the Test project with
  `TEST_SUPABASE_DB_URL`, using `supabase/config/apply-migrations.sh`.
- **Applying to Live is a separate, named step that waits for a person:**
  `release.yml` can run it only from the Actions page (`workflow_dispatch`,
  input `apply: live`). It never runs on a push or a pull request.

### The named approval step for Live

The named approval step is the job `approve-live` in
`.github/workflows/release.yml`. It carries GitHub Environment `live`, which
must have a required reviewer (Trevor, or a person Trevor names) set in
GitHub's environment settings. GitHub holds the job until that reviewer
approves. The job that applies the change, `apply-live`, declares
`needs: [approve-live]`, carries the same `live` environment, and is the only
job that receives `LIVE_SUPABASE_DB_URL` (F110-A3).

To apply to Live (only on Trevor's word): open Actions, choose **Release**,
choose **Run workflow**, and select `live`. Nothing starts until the required
reviewer of the `live` environment approves; a rejected or skipped approval
leaves `apply-live` unrun. A dispatch with `apply: none` runs nothing.

`supabase/config/apply-migrations.sh` checks that `DATABASE_URL` is a postgres
address, applies every numbered migration in sorted order, never prints the
address, and stops at the first error. `supabase/config/test_pipeline.py`
reads the release workflow and proves the Live apply job cannot start without
`approve-live`, that only the Live path names `LIVE_SUPABASE_DB_URL`, and that
no push can reach either Live job.

## What Trevor sets up (names and choices only)

1. In GitHub, one environment `test` and one environment `live`. Set a
   required reviewer for `live` (Trevor, or a person Trevor names). This is
   what makes the named approval step wait for a person.
2. In GitHub, the environment secret `TEST_SUPABASE_DB_URL` on `test` and
   `LIVE_SUPABASE_DB_URL` on `live` (each a supabase Postgres connection
   string). No other secret is read by the pipeline.
3. In Vercel, the runtime settings listed in `supabase/config/environments.json`
   with Preview scope holding Test values and Production scope holding Live
   values, `UFA_ENVIRONMENT=test` in Preview and `UFA_ENVIRONMENT=live` in
   Production. Never add `LIVE_SUPABASE_DB_URL` to Preview or Development.
4. In Supabase, the Test and Live projects named in Design 9. No value is
   stored in this repository and no value is ever printed by a check or a log.

## What this pipeline does not do

- The build never runs `release.yml`, `apply-migrations.sh` against a real
  database, or any live call; it creates no environment, secret, project or
  account. The first apply to Test follows a merge to `main`; the first apply
  to Live waits for Trevor's word and the required reviewer.
- The checks create no repository, sandbox, provider call or browser on the
  build Mac; the browser test runs on GitHub (and, on the second Mac, through
  the build's browser helper).
- Nothing here switches the app on for any company: `companies.app_on` stays
  false until Trevor's proofs are done and Trevor switches a company on.

## Running the pipeline tests locally

From the repository root, in the build's offline test runner:

```
python3 -m pytest -q supabase/config engine/tests
cd apps/web && npm run test:unit
```

The pipeline tests are plain Python with PyYAML; they read the workflow files,
the environment name list, the scanner and the settings guard, and they run
the secret search against throwaway git repositories.
