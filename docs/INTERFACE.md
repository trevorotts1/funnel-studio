# Funnel Studio: the secure interface (doors, F97)

**Design 7, C05.** One small API, version 1, six calls: OpenClaw, Command Center
and claude-nine can ask the app to do things through it. The app works with none
of them: the app's own screens and its own keeper never call a door, and no door
needs a box, a gateway or Command Center to be present.

The frozen call shapes live in `docs/CONTRACT.md` section 6 and in
`apps/web/src/lib/contract/cloud.ts` (`interfaceCallSchema`,
`INTERFACE_CALLS`). This document fixes the transport, the answers, the
refusals and the limits around those shapes. Nothing here changes the contract.

## Where it lives

| File | What it does |
| --- | --- |
| `apps/web/src/app/api/v1/doors/route.ts` | `POST /api/v1/doors`: the one door endpoint for all six calls |
| `apps/web/src/app/api/v1/open/route.ts` | `GET /api/v1/open?link=...`: the one-use, ten-minute open link's target |
| `apps/web/src/lib/doors.ts` | the handler, signing check, rate limit, the six calls, stores and the open-link trade |
| `apps/web/tests/unit/doors.test.ts` | the unit tests for every acceptance row of F97 |
| `docs/INTERFACE.md` | this document |

`POST /api/v1/doors` is the only door route. There is no other route under
`apps/web/src/app/api/v1/` that takes a call. No call decides an approval: the
six names are the whole list (`start_chat`, `read_chat`, `answer_question`,
`owner_link`, `read_events`, `transfer_campaign`), and a signed body naming any
other call, `decide_approval` included, is refused with `door_call_malformed`.
The owner's yes is given only by the signed-in owner in the app (F107) or
through the Command Center approvals mirror (F121) with a fresh owner pass.

## Transport: the signed call

Every door call is a `POST` with a JSON body in the frozen shape and three
signature headers. The body is never trusted without them.

| Header | Value |
| --- | --- |
| `x-ufa-door-box` | the paired box's id (`paired_boxes.id`) |
| `x-ufa-door-time` | the call's time, UTC to the second: `YYYY-MM-DDTHH:MM:SSZ` |
| `x-ufa-door-signature` | the box's Ed25519 signature, base64url (no padding) |

**What is signed.** The UTF-8 bytes of the canonical JSON of

```
{ "box_id": <x-ufa-door-box>, "timestamp": <x-ufa-door-time>, "call": <the request body> }
```

with object keys sorted, no spaces and no NaN: the same canonical rule as the
engine's `records.canonical` (`canonicalJson` in `apps/web/src/lib/contract/common.ts`,
`doorSigningText` in `doors.ts`). The signature is made by the paired box's
private key; the app checks it against the public half kept in `paired_boxes`
for that box (F96's `parseEd25519PublicKey` and `verifyEd25519Signature`). The
private half never leaves the box and is never sent to the app.

**The time window.** A call is good for **five minutes**: it is refused when
`now - timestamp` is more than 5 minutes (300,000 ms). A timestamp up to 60
seconds in the future is tolerated for clock drift; further ahead is refused.
Exactly at the edge of the window is still inside it.

**The company.** The company is always the company the paired box belongs to
(`paired_boxes.company_id`). A body that carries `company_id` is refused with
`door_company_from_pairing` before anything else is read. A chat id, campaign
id or event id of another company is answered as not found or refused, and
nothing is written.

**Call body.** Every call body carries `version: 1`, `call`, `request_key` and
`door` (`chat`, `app`, `claude-nine` or `schedule`) and its own fields below. A
zod `strictObject` is used throughout: an unknown field, a wrong version, a
missing field or an extra value is refused with `door_call_malformed` (400).

The body the box sends is unsigned only in the sense that the signature rides in
the headers; it covers every byte of the canonical body, so changing any field
after signing makes the check fail with `door_wrong_signature`.

## The six calls

| Call | Fields besides the base four | What it does |
| --- | --- | --- |
| `start_chat` | `chat_id` (or `null` to start one), `words`, `page_ref` (or `null`) | starts or continues a chat: stores one owner turn with `origin_tag: studio:<chat id>` and queues one `turn` job for the agent |
| `read_chat` | `chat_id` | reads the chat's state, its latest owner and agent words, its cards and its waiting question |
| `answer_question` | `chat_id`, `question_id`, `answer`, `choice_index` (or `null`) | answers the one waiting question of that chat: stores one owner turn, clears the waiting question and queues one `turn` job |
| `owner_link` | none | returns the owner's open link: one-use, good for ten minutes |
| `read_events` | `after` (event id or `null`), `run_id` (or `null`) | returns the company's events after that point, in stored order |
| `transfer_campaign` | `direction` (`import` or `export`), `run_id`, `move_file` (a move file on import, `null` on export) | exports a company's campaigns as a move file, imports a box-to-app move file, or gives the campaigns back to the box |

### start_chat and answer_question: one request key, one chat, one job

`start_chat` with `chat_id: null` creates one chat and one owner turn and queues
one `turn` job, all keyed by the request key:

- the new chat's id is derived from the company and the request key (a UUID
  shape), so two calls at the same moment with one key can never create two
  chats;
- the turn is stored with `request_key` and unique per company, and `origin_tag`
  is `studio:<chat id>`;
- the job (`kind: "turn"`) is queued through F98's `createJob`, unique per
  company and request key, with `chat_id` set and a small payload
  `{ door_call, door, turn_id, page_ref }` (or `{ door_call, door, turn_id,
  question_id, choice_index }` for an answer). No secret and no owner words are
  copied into the job row; the words stay on the turn.

Sending the same words again with the same request key returns the first answer
(the same `chat_id`, `turn_id` and `job_id`) and writes nothing new. A second
call with the same key and a different body is refused with
`door_request_key_reused` (409). The check works across every process and
restart because it lives in the unique rows of `turns` and `jobs`, not in
process memory.

Continuing an existing chat (`chat_id` not null) adds one owner turn and queues
one `turn` job for that chat; a chat id of another company answers
`door_chat_not_found` (404) and writes nothing.

`answer_question` answers only the question actually waiting on that chat: a
wrong question id or a chat with no waiting question is refused with
`door_question_not_waiting` (409); a `choice_index` outside the offered choices
is refused with `door_choice_out_of_range` (400). A right answer stores the
owner's words as one turn, sets the chat to working, clears the waiting
question and queues one `turn` job. The waiting question is read from the
company's latest waiting job on that chat (`waiting_on: "owner"`,
`payload.waiting_question { question_id, choices }`, written by the turn runner
when a turn stops at a question).

### read_chat

Reads only the caller's company's chat. It answers with:

- `chat`: the frozen `chat` shape (`chat_id`, `company_id`, `title`, `state`,
  `last_activity_at`, `hidden`, `campaign_run_ids`, `created_at`);
- `latest_owner_words`: the owner's last stored turn, or `null`;
- `latest_agent_words`: what the agent said in the newest turn it spoke in: its
  stored message events whose `origin.ref` is exactly `studio:<chat id>`, in
  stored order, then the prompt of the question it asked, with an empty line
  between them. A linked campaign is not needed. `null` only when the agent has
  said nothing in this chat;
- `latest_turn_id`: the chat's last stored turn, or `null`;
- `cards`: the stored card events of the campaigns linked to this chat whose
  `origin.ref` is exactly `studio:<chat id>`, in stored order. A question the
  agent asks is not among them: it is stored as a named event of `event_type`
  `question`, and arrives in `latest_agent_words` and `waiting_question`;
- `waiting_question`: `{ question_id, choices }` or `null`.

A chat id of another company answers `door_chat_not_found` (404).

### owner_link and the open-link target

`owner_link` returns a link to the app's own address:

```
{ "link": "https://<app>/api/v1/open?link=<token>", "link_id": "ol_...",
  "expires_at": "YYYY-MM-DDTHH:MM:SSZ", "one_use": true, "expires_in_seconds": 600 }
```

It is **one-use** and good for **ten minutes**. The token is an HMAC-SHA256
keyed hash of `ufa-owner-link-token:1:<company id>:<box id>:<request key>`
using the server-only random secret `UFA_OWNER_LINK_SECRET` (a setting name; no
value is stored in this repository). With the same request key and secret a
repeat returns the same link; changing the secret changes every link. The token
cannot be worked out from the company id, the box id and the request key alone.
When `UFA_OWNER_LINK_SECRET` is missing or empty, `owner_link` answers 503
`door_unavailable` and issues no link; the other five calls do not need it.
Only a SHA-256 hash of the token is stored, in the existing one-time code table
under its own hash prefix (`ownerLinkHash`, never a pairing code's hash),
together with the company, the box, the creation time and the expiry. The raw
token is never stored.

`GET /api/v1/open?link=<token>` trades the link, once, for one session of the
company's owner through F96's session issuer, sets the one first-party
`ufa_session` cookie (`Path=/; HttpOnly; Secure; SameSite=Lax`, no `Domain`) and
answers `303` to `/` (Design 1: Telegram opens the link as a top page, where a
first-party cookie works). A link that was used, is older than ten minutes, or
is unknown answers 401 (`door_link_used`, `door_link_expired`,
`door_link_unknown`) and sets no cookie. The link never appears in a log.

### read_events

Events are the engine's stored events, ordered by the store's own `seq`
(ascending), filtered to the caller's company (`client_id = company_id`):

- `after: null` starts at the first event of the company;
- `after: <event_id>` returns only events after that event; the point itself is
  not repeated;
- `run_id` filters to one campaign, or `null` for every campaign;
- an `after` point that is not an event of the caller's company (including
  another company's event) is refused with `door_after_not_found` (400);
- asking again with the same point returns the same events in the same order:
  the read never marks anything sent and consumes nothing. When new events
  arrive they join the end, after the same point.

The answer carries `events` (each the engine's stored event object, unchanged)
and `next_after` (the last returned event id, or the point given when none
followed).

### transfer_campaign

A move file is F64's `move-file` shape of `docs/CONTRACT.md` section 6
(`moveFileSchema`, `moveFileDigest`):

- `export` returns one move file `from: "app"`, `to: "box"` for the caller's
  company, holding every stored campaign of that company that the app's engine
  store holds for it (canonical JSON text rows of `records` with
  `kind = 'campaign'`, latest revision per `run_id`), sorted by `run_id`. The
  requested `run_id` must be one of them (`door_campaign_not_found`, 404
  otherwise), or `none` for the whole company. `stays` counts the `pages` and
  `quizzes` the file has no place for. An export changes nothing. The digest is the lowercase SHA-256 hex of the canonical JSON of
  the file without `digest`.
- `import` of a file `from: "box"`, `to: "app"` moves campaigns in. Its `company_id`
  is the caller's company
  (`door_move_file_company`, 403 otherwise). Every campaign record must name a
  valid `run_id`, and any record that names a `client_id` must name the
  caller's company. The digest is recomputed: a mismatch is refused with
  `door_move_file_digest` (400). The requested `run_id` must be in the file,
  unless the file is empty: a box with no campaign sends an empty file.
  Importing writes every revision of each campaign from 1 (the engine takes no
  gap), the newest one unchanged, with the `campaign_move` stamp that says it
  moved to the app, in one statement. Then it marks the company
  (`companies.campaigns_moved_at` and `campaigns_move_digest`), which `/admin`
  asks for before it turns the app on. The same file again answers yes and
  writes nothing. Another file that names a campaign the app already holds with
  other content is refused with `door_campaign_differs` (409) and overwrites
  nothing; a company that went back to its box brings newer revisions.
- `import` of the app's own file, `from: "app"`, `to: "box"`, is the way back: the
  box holds these campaigns and asks the app to stop writing them. The engine
  stamps every campaign and the company "moved to the box" in one transaction,
  and the company is switched off and counts as not moved in. If a campaign
  changed since the export, or work is queued or running, the answer is
  `door_move_back_refused` (409) and the app writes as before. Sent again after
  a lost answer it says yes again.

No door ever moves a campaign to a different company, and no door reads or
writes another company's campaigns.

## Answers and refusals

Every 200 answer is JSON with `ok: true`, `call`, `request_key`, `door`,
`company_id` (from the pairing), the call's own fields, and two keeper fields:

```
"keeper_running": true | false,
"notice": null | "The keeper is stopped right now. Your work is queued and will start when the keeper runs again."
```

Every refusal is JSON with `ok: false`, `refusal` (a stable code), `message` (a
plain line in our words) and nothing of another company's data. `Cache-Control:
no-store` is set on every answer, and no door answer sets a cookie except the
open-link trade's 303.

| Refusal | Status | When |
| --- | --- | --- |
| `door_unsigned` | 401 | one of the three signature headers is missing |
| `door_time_invalid` | 400 | the call time is not a UTC time to the second |
| `door_too_old` | 401 | the call is older than its five-minute time window |
| `door_not_yet_valid` | 401 | the call time is more than 60 seconds in the future |
| `door_box_not_paired` | 403 | the box id is unknown, revoked or holds no usable key |
| `door_wrong_signature` | 401 | the signature is not valid for this body, time and box (an unpaired key included) |
| `door_company_from_pairing` | 400 | the body carries `company_id` |
| `door_call_malformed` | 400 | the body is not one of the six version 1 calls |
| `slow_down` | 429 | over the rate limit; `Retry-After` says how many seconds |
| `door_request_key_reused` | 409 | the same request key arrived with a different body |
| `door_chat_not_found` | 404 | the chat is not in the caller's company |
| `door_question_not_waiting` | 409 | that question is not waiting in that chat |
| `door_choice_out_of_range` | 400 | `choice_index` is not one of the offered choices |
| `door_after_not_found` | 400 | the `after` point is not an event of the caller's company |
| `door_campaign_not_found` | 404 | the campaign is not in the caller's company's store or move file |
| `door_move_file_missing` | 400 | an import carried no move file |
| `door_move_file_company` | 403 | the move file or a record names another company |
| `door_move_back_refused` | 409 | the app may not give the campaigns back now; `message` says why |
| `door_move_file_digest` | 400 | the move file digest does not match its contents |
| `door_move_file_malformed` | 400 | a campaign record in the move file has no valid `run_id` |
| `door_link_unknown`, `door_link_used`, `door_link_expired` | 401 | the open link is unknown, used before, or older than ten minutes |
| `door_link_refused` | 403 | the owner's session could not be built |
| `door_unavailable` | 503 / 500 | settings (including `UFA_OWNER_LINK_SECRET` for `owner_link`) or the session issuer are absent, the engine's tables are not ready yet (the message says so), or the app could not answer |

## Rate limit: 20 calls a minute per server copy

The count lives in the memory of one running server copy and is per company
and per door within that copy; running copies do not share a count. The
per-copy limit is **20 calls a minute**, in a sliding 60-second window. It is
lowered from Design 9's 60 calls a minute ("Per company and per door: DEFAULT
60 calls a minute to the interface") because the count is not shared across
copies: up to three running copies stay within 60, and with more copies the
total across them is the number of copies times 20.

A call over the limit from the same company and door inside the minute in one
copy is refused with HTTP `429`, refusal `slow_down`, a `Retry-After` header and
the plain line:

> Slow down: too many calls from this door this minute. Nothing was lost; try again shortly.

The limit is checked after the signature and contract checks and before any
call runs, so an over-limit call reads nothing and writes nothing: no half-made
chat, turn, job, link or import. The caller may send the same request again
with the same request key once the minute opens, and it is then handled once;
nothing is lost. Another door and another company each have their own count
within a server copy.

## With the keeper stopped

Jobs wait for F98's keeper. When the keeper is not running the doors do not
pretend work has started: every answer still carries `keeper_running: false`
and the plain notice in words:

> The keeper is stopped right now. Your work is queued and will start when the keeper runs again.

`start_chat` and `answer_question` still store the turn and still queue the
`turn` job (`state: "queued"`); `owner_link` still issues its link;
`read_chat`, `read_events` and `transfer_campaign` still answer normally. No
call fails and nothing is half done. With the keeper running the notice is
`null`.

The doors read the keeper's state through `DoorsDeps.keeperStatus` (production
wiring can inject F111's health source). Until that source is wired,
`defaultKeeperStatus` reads the company's own `jobs` rows: a running job with a
fresh heartbeat, a row touched in the last two minutes, or no jobs at all means
the keeper is not reported stopped; work waiting with nothing touched for over
two minutes is reported stopped.

## Using the doors from other pieces

- **F117 / F96**: pairing stores the box's public key and address; the doors
  only read that key (`getPairedBox`) and never a private key.
- **F115 / F120 / F122**: forward one of the six calls to `POST /api/v1/doors`
  with the caller's original `request_key` unchanged and the three signature
  headers made with the box's private key over the canonical text above; never
  add a `company_id` to the body and never forward a call that decides an
  approval (there is none).
- **F119**: pull `read_events` with the stored point as `after`; store new
  events before moving the point; the same point returns the same events.
- **F75 / F100 / F98**: the queued `turn` jobs carry `door_call` and `turn_id`
  in their payload; the owner's words are on the turn row, with
  `origin_tag: studio:<chat id>`, and the header line is added when the turn is
  handed to the agent, never stored.
- **F107**: approvals are decided only by the signed-in owner in the app; no
  door call reaches an approval decision.

## What F97 does not do, and what is not proven

- No live call is made by any test: all tests use in-memory stand-ins for boxes,
  chats, turns, jobs, events, campaigns and the session issuer, and a stand-in
  clock. No test reaches Vercel, Supabase, Convert & Flow or a browser.
- The production adapter (`SupabaseDoorStore`, `getDoorsDeps`) uses the
  server-key Supabase client for the company taken from the pairing and scopes
  every query by that company. Its unit tests run against a recording stand-in
  client; its behaviour against the real database, the real keeper and the
  real engine's `events` and `records` tables is not proven here; that is
  Trevor's live testing.
- The doors add no table and no migration. They use F64's `chats`, `turns`,
  `chat_campaign_links`, `pairing_codes` (one-time codes, under the owner-link
  hash prefix) and memberships, F98's `jobs`, and the engine store's `events`
  and `records` tables. The move file's `records` rows and the events rows are
  written and read exactly as phase one's store keeps them (`client_id` is the
  app's `company_id`).
