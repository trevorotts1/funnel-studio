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

Three kinds of names are in that file:

- **Typed by a person** (the table below). Checks on GitHub hold none of them,
  except `UFA_PACK_TOKEN` while the onboarding repository is private.
- **`names_nobody_types`**: read by the code, but set by Vercel, GitHub, the
  worker image or one job. Do not type these.
- **Database addresses for releasing**: `TEST_SUPABASE_DB_URL` and
  `LIVE_SUPABASE_DB_URL`. They go into GitHub, never into Vercel.

`supabase/config/test_settings_named.py` fails when the code reads a setting
that is in none of these lists, or when a typed one has no row in this table.

In Vercel, open the project, then Settings, then Environment Variables. Type
each name exactly as written. Type it twice: once for **Preview** with the Test
value, once for **Production** with the Live value. Choose "Sensitive" for
every value marked SECRET. Vercel uses a changed value only from the next
deployment, so redeploy after a change.

"Make one up" means a new random password of 64 letters and numbers from a
password manager. Make a different one for each setting, and different ones for
Test and Live. Never send one by chat or email.

| Setting | Needed? | What to type |
| --- | --- | --- |
| `UFA_ENVIRONMENT` | yes | `test` in Preview, `live` in Production |
| `APP_ADDRESS` | yes | the app's web address, starting with https, with nothing after the name (Test and Live have different addresses) |
| `NEXT_PUBLIC_APP_URL` | yes | the same address again |
| `NEXT_PUBLIC_SUPABASE_URL` | yes | the Supabase project's address (Supabase, Connect) |
| `SUPABASE_URL` | yes | the same Supabase address again |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | yes, or the next one | Supabase's public key, named "anon". It is meant to be public |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | only without the one above | Supabase's newer public key, named "publishable" |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | SECRET. Supabase's server key, named "service_role". If the project only offers the newer key named "secret", paste that one here. It opens every company's data |
| `SUPABASE_SECRET_KEY` | no | leave empty: the keeper does not read this name |
| `CRON_SECRET` | yes | SECRET. Make one up. Vercel shows it when it wakes the keeper every minute. The Test one is typed a second time, in the Test database (see "The clock on Test") |
| `UFA_OWNER_LINK_SECRET` | yes | SECRET. Make one up. It signs the "let me drive" links |
| `FILES_LINK_SECRET` | yes | SECRET. Make one up. It signs links to private files. Left empty, the app signs them with the Supabase server key instead |
| `UFA_ENGINE_SECRET` | yes | SECRET. Make one up. It lets only the app itself call its engine |
| `UFA_WORKER_DB_URL` | yes | SECRET. The database address for the user `worker`: Supabase, Connect, Transaction pooler, port 6543, with the user name changed from `postgres.` to `worker.` and the worker's own password (handoff, section 10, step 5). It never enters a page job: the app makes each job its own database login, limited to one company, and takes it away when the job ends (`0015_job_logins.sql`). Nobody makes those by hand |
| `SUPABASE_JWT_SECRET` | yes, before any page is built | SECRET. Supabase's "JWT secret" (Project settings, JWT keys, legacy secret; it must not be revoked). It signs the short pass that lets one page job reach its own company's files. Empty means no page job starts |
| `UFA_SANDBOX_IMAGE` | yes | the name of the worker image, given by the person who builds it (handoff, section 10, step 6) |
| `UFA_PACK_SOURCE` | no | leave empty: the app then uses the release named by `engine/pin.json`. Otherwise the address of the pack file, one that opens without a key (see "The engine pack") |
| `UFA_PACK_TOKEN` | only while the onboarding repository is private (it was public on 23 December 2026) | SECRET. A GitHub key that can only read the onboarding repository. Type it in Vercel and in GitHub (see "The engine pack") |
| `UFA_ENGINE_COMMAND_URL` | no | leave empty: the app then finds its engine at its own address |
| `CAF_SIGNIN_URL` | yes | the address of Convert & Flow's own sign-in page, starting with https |
| `CAF_API_URL` | no | leave empty: the app then asks Convert & Flow at its own public address which account a sign-in belongs to |
| `BLACKCEO_SUPPORT_ACCOUNTS` | yes | who may open the admin console: the "User UID" of each person from Supabase (Authentication, Users), with commas between them. Empty means nobody. See "BlackCEO support accounts" below |
| `BLACKCEO_SUPPORT_IDS` | yes | who may open the Health page beside the people in `BLACKCEO_SUPPORT_ACCOUNTS`, who can always open it: the same kind of list, for a person who signs in as a member of a company |
| `FUNNEL_STUDIO_PAUSED` | no | the stop switch. Leave empty. Type `1` and redeploy to stop all new work for every company; remove it and redeploy to start again |
| `TEST_SUPABASE_DB_URL` | yes, in GitHub | SECRET. GitHub environment `test`: the Test project's database address (Supabase, Connect, Session pooler, port 5432) |
| `LIVE_SUPABASE_DB_URL` | yes, in GitHub | SECRET. GitHub environment `live` only: the Live project's database address, same place |

`LIVE_SUPABASE_DB_URL` is the one name that exists only in Live; a preview
build that holds it is refused.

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

## BlackCEO support accounts

A support account opens only the admin console, `/admin`. That is where a
company and its pairing code are made. It belongs to no company and sees no
client screen.

**Making the first one** (and every later one). Do it once in Test and once in
Live:

1. In Supabase, open Authentication, then Users, then Add user. Make a user
   with the person's own work email and mark the email as confirmed. Supabase
   will not save the user without a password: type a long random one (30
   characters or more), and do not keep it or give it to anyone. The app never
   asks for it; it sends a code by email.
2. Open that user and copy the "User UID".
3. In Vercel, add the UID to `BLACKCEO_SUPPORT_ACCOUNTS` (commas between
   several) and redeploy.
4. The same day, the person opens the app's address with `/sign-in` after it,
   types the email and then the code from the email. The first time, the app
   shows a picture to scan with an authenticator app on the phone, and the same
   key as text. The person types the 6 numbers the authenticator app shows, and
   `/admin` opens. Do not leave this for later: until it is done, the email
   inbox alone is enough to set it up.

Every later sign-in asks for the emailed code and then the 6 numbers. A sign-in
lasts as long as Supabase's access token, one hour unless that was changed.
Three wrong codes lock that email for an hour. In Supabase, authenticator apps
("TOTP" under Authentication, Multi-Factor) must stay on; they are on unless
somebody turns them off.

A Google button on the sign-in page signs in an existing account whose email
matches the Google account. A new Google account is refused by the Before User
Created hook and gets no app session; the emailed code remains for everyone else.

**Someone loses their phone.** The app has no way around the second step, on
purpose. Another named person who can open the Supabase project, or its owner,
first checks by voice or in person that it is really them. Then, in Supabase:
Authentication, Users, that user, "Remove MFA factors". At the next sign-in the
app shows a new picture to scan. If the phone was stolen, also do the next
paragraph first, and put the name back afterwards.

**Someone leaves.** Take the UID out of `BLACKCEO_SUPPORT_ACCOUNTS` and out of
`BLACKCEO_SUPPORT_IDS`, and redeploy. The app reads the list again at every
request, so from the moment the new deployment is live the door is shut, even
for somebody still signed in. Then delete the user in Supabase.

## Checks on every pull request

Every check file in `.github/workflows/` runs on a pull request into `main`
(and on pushes to `main`), and none is marked may fail: no job or step in any
workflow sets `continue-on-error`.

| Workflow | What it runs |
| --- | --- |
| `checks.yml` | one job: web unit tests (`npm run test:unit`), the pipeline tests (`supabase/config`) and the engine's Python tests (`engine/tests`), the production build (`npm run build`), and the phase's one browser test (`apps/web/tests/browser/funnel-studio.spec.ts` through `playwright.config.ts`, on Chromium installed in the job) |
| `walls.yml` (F94) | the throwaway PostgreSQL migration apply, the company-wall test, the store unit test, and the app's stores called on a real database (`apps/web/tests/database`) |
| `secret-search.yml` | the secret search over the added lines of the pull request |
| `engine-pin.yml` (F95, added with that piece) | the engine-pin check; it carries the same pull-request trigger and no may-fail marking. It has the throwaway database and the pinned pack, so the `F95` and `JOIN` tests that `checks.yml` lists as skipped all run here, and so does the walk door, app, door on the pinned engine (`F93-A3` in `apps/web/tests/database`) |

`checks.yml` carries the browser-test step from the start, so no later piece
edits it. The check-only pull request is the only thing that starts these
workflows: pushing a feature branch starts none. `release.yml` is not a
pull-request check and never runs on one; see below.

`supabase/config/test_pipeline.py` reads every workflow file and fails when a
check file lacks a pull-request trigger, when a pull-request trigger filters
by path, or when any workflow sets `continue-on-error` (F110-A4). When F95
adds `engine-pin.yml`, the same test covers it automatically.

## Putting a build on Test

The project `funnel-studio` deploys the branch `ufa-app/build` to the Test
address by itself, as a Preview. Its "Ignored Build Step" skips every other
branch and every Production deployment; change that rule when Live is set up.
Vercel blocks a push whose last commit has an author with no GitHub account it
knows. Then a named person sends the files of that commit as a **Preview**
deployment, with "include files outside the root directory" on, and points the
Test address at it.

## The secret search

`.github/workflows/secret-search.yml` checks out the change with full history
and runs `python3 -I supabase/config/secret_search.py --base <base> --head
<head>`. The scanner reads `git diff --unified=0 base...head` and checks every
**added** line; a key that is only removed does not fail the check.

It fails on anything shaped like a key: private-key blocks, cloud access key
ids, GitHub and GitLab tokens, Slack, Stripe, SendGrid, npm, PyPI and Hugging
Face tokens, model-provider keys (`sk-` shapes), Google API keys and OAuth
secrets, Supabase secret and access keys, Telegram bot tokens, JWT-shaped
strings, and any value of 32 characters or more with letters and digits given
to a name that contains secret, token, password or a kind of key (API, private,
service role), also in JSON, in backticks, after a TypeScript type, or as a
`??` or `||` fallback on the same line. Findings name only the file, the line and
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
  `TEST_SUPABASE_DB_URL`, using `supabase/config/apply-migrations.sh`. Then it
  applies `supabase/config/test-clock.sql`, which only Test gets.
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

**Not possible yet on this repository.** GitHub offers required reviewers on a
private repository only on its Enterprise plan; on Free, Pro and Team they
exist for public repositories only, and this repository is private on Pro.
Without a reviewer GitHub does not wait for anybody, so `approve-live` asks
GitHub whether `live` has one and fails when it does not: **Release applies
nothing to Live until Trevor chooses** a plan that has required reviewers for
private repositories, or another approval step in its place.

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

## The clock on Test

Vercel wakes `/api/keeper` every minute on the Production deployment only. On
Test, the Test database does it instead, with Supabase's own Cron and `pg_net`:
`supabase/config/test-clock.sql` makes one job there, `ufa-test-keeper`, that
calls the Test address every minute with the Test `CRON_SECRET`. Nobody has to
be at a keyboard. Live never gets this file: there Vercel is the clock.

Type this once, in the **Test** project in Supabase, under Integrations, Vault,
"Add new secret":

| Name | Secret |
| --- | --- |
| `test_app_address` | the Test address, the same as `APP_ADDRESS` in Preview |
| `test_cron_secret` | the same value as `CRON_SECRET` in Preview |

The file holds no key. GitHub applies it to Test on every merge to `main`. For
the first time, before anything is merged, paste the file into the Test
project's SQL Editor and press Run. Running it twice does no harm.

- **To check it:** `/health` on the Test address shows the keeper as beating
  within two minutes. In Supabase, Integrations, Cron shows each run. A failed
  run means `test_app_address` is missing. If the runs succeed and the keeper
  still does not beat, run `select status_code, error_msg from net._http_response
  order by id desc limit 5` in the SQL Editor: 401 means the two copies of the
  secret differ; 503 means a setting is missing in Vercel. "Timeout" is normal
  while the keeper works on a job: the database stops waiting after ten seconds
  and the keeper works on.
- **When the Test `CRON_SECRET` changes:** change `test_cron_secret` as well.
- **To stop it:** `select cron.unschedule('ufa-test-keeper')`. The next merge
  starts it again.

Two other ways were left out. Vercel's newer Schedules can run on Preview, but
they are in Beta and start up to 15 minutes late. GitHub's timer runs every five
minutes at best.

## The engine pack

The app never holds the engine's code. Each Vercel build fetches the pack that
`engine/pin.json` names, checks it, and puts it beside the engine function
(`apps/web/scripts/prepare-engine.mjs`). The running app fetches nothing. The
worker image gets its pack once, when a person builds it. With no pack to fetch,
the Vercel build stops with an error; the version already running stays.

**Before the first deploy, publish the pack once (technical person).** In the
onboarding repository, with the `commit` and the `version` from
`engine/pin.json`:

```
git tag ufa-pack-v<version> <commit>
git push origin ufa-pack-v<version>
```

GitHub's `ufa-pack` workflow then builds the pack and puts it on that release.
The commit must hold the repair of that workflow from OPUS-TESTCLOCK-ONB; from
an older commit the last step fails, because it does not know its repository.
Once the workflow is on `main` there, a new pack can also be published from
Actions, `ufa-pack`, Run workflow, with "publish_release" on. The app looks for
that release (`ufa-pack-` and the first 12 letters of the commit) first.

**While the onboarding repository is public**, nothing has to be typed.

**If it is made private**, make a fine-grained key in GitHub (Settings,
Developer settings): only the `openclaw-onboarding` repository, only
"Contents: Read-only". Type it as `UFA_PACK_TOKEN` in two places:

1. Vercel, Preview and Production, marked Sensitive. Then redeploy.
2. GitHub, the `funnel-studio` repository, Settings, Secrets and variables,
   Actions, "New repository secret". The `engine-pin` check builds the pinned
   pack from its source and needs the key to read it.

The key is sent to GitHub's own API only, never to the address the file comes
from and never to an address typed in `UFA_PACK_SOURCE`.

**For the worker image**, on the computer with Docker:

```
python3 engine/fetch_pack.py --dest <new folder outside the repository>
engine/image/build.sh <that folder> <image name>
```

**With no Docker** (this is how Test got its image on 23 December 2026): GitHub's
`worker-image` workflow builds the same image after each change in `engine/` on
`ufa-app/build`, and keeps it three days as the file `worker-image` on that run.
A named person downloads it, puts it in Vercel's registry
(`vcr.vercel.com/<team>/funnel-studio/ufa-worker:<first 12 letters of the pin's
commit>`, with any tool that can copy an OCI file to a registry), waits until
Vercel shows the image as Ready, types `ufa-worker:<those letters>` as
`UFA_SANDBOX_IMAGE`, and redeploys. When `engine/pin.json` moves, the pack and
the image move together.

While the repository is private, first run `read -rs UFA_PACK_TOKEN && export
UFA_PACK_TOKEN` in the same window and paste the key: it is not shown and not
kept in the history.

## What Trevor sets up (names and choices only)

The steps, in order and in plain words, are in `docs/FUNNEL-STUDIO-HANDOFF.md`,
section 10. For the pipeline itself they come down to this:

1. In GitHub, one environment `test` and one environment `live`. Set a
   required reviewer for `live` (Trevor, or a person Trevor names). This is
   what makes the named approval step wait for a person.
2. In GitHub, the environment secret `TEST_SUPABASE_DB_URL` on `test` and
   `LIVE_SUPABASE_DB_URL` on `live`. The pipeline reads one other secret, and
   only while the onboarding repository is private: `UFA_PACK_TOKEN`.
3. In Vercel, the settings in the table above. Never put
   `LIVE_SUPABASE_DB_URL` in Vercel.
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
