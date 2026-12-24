# Funnel Studio — the app contract (F64)

**Version 1.0, frozen by F64.** Every shape in this document exists as a zod
schema under `apps/web/src/lib/contract/` (exported from `index.ts`) and has one
sample file under `apps/web/tests/fixtures/`. After F64 is accepted, this
contract changes only by an added optional field, through one serial lane.
The engine's own event and card shapes are not repeated here: they come with the
pinned pack (F95).

## Conventions

- JSON field names are `snake_case`, to match the engine's frozen contracts and
  the SQL columns. Do not camel-case them on the wire.
- Ids are opaque: `^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$`. Never a person's name,
  an email address or a phone number.
- Times are UTC to the second: `YYYY-MM-DDTHH:MM:SSZ`. Dates are `YYYY-MM-DD`.
- `company_id` is the app's name for the engine's `client_id`. A company is
  always taken from the signed-in session or the paired box, never from a
  request body.
- No shape, table or sample has a field for a secret value, a person's name or
  a contact detail. Secrets are only ever kept as names in Supabase Vault (F104).
  A paired box row holds a public key and an address, never a private key.
- A zod object is strict: an unknown field is refused.
- Working modes are the engine's stored values: `do_it_for_me` ("Do it for me")
  and `drive_it_myself` ("Let me drive").
- Doors are the engine's values: `chat`, `app`, `claude-nine`, `schedule`.

## The shapes and their sample files

| Shape | Sample file | What it is |
| --- | --- | --- |
| `origin-tag` | `origin-tag.json` | the text `studio:<chat id>` put on a turn and copied onto its events |
| `header-line` | `header-line.json` | the fixed first line put in front of a turn handed to the agent |
| `app-command` | `app-command.json` | one app command: its name and its input |
| `block-map` | `block-map.json` | one page revision's ordered blocks and their character offsets |
| `picture-card` | `picture-card.json` | payload of the `picture` card kind |
| `stopped-card` | `stopped-card.json` | payload of the `stopped` card kind |
| `history-list` | `history-list.json` | payload of the `history_list` card kind |
| `versions-list` | `versions-list.json` | payload of the `versions_list` card kind |
| `map` | `map.json` | payload of the `map` card kind |
| `links` | `links.json` | payload of the `links` card kind |
| `tile-data` | `tile-data.json` | payload of the `tile_data` card kind |
| `tile-request` | `tile-request.json` | payload of the `tile_request` card kind |
| `quiz-steps` | `quiz-steps.json` | payload of the `quiz_steps` card kind |
| `design` | `design.json` | the design reference and the payload of the `design` card kind |
| `part-slots` | `part-slots.json` | every part slot: where a piece mounts and who supplies the part |
| `chat` | `chat.json` | a chat record |
| `turn` | `turn.json` | one stored turn of a chat |
| `job-state` | `job-state.json` | one job row and its state |
| `connection-report` | `connection-report.json` | the model, Convert & Flow and browser connection states |
| `approval` | `approval.json` | one approval request, its decision and what goes live |
| `interface-call` | `interface-call.json` | one of the six signed interface calls |
| `pass` | `pass.json` | the short signed pass a paired box writes for one owner |
| `move-file` | `move-file.json` | one company's campaigns exported for a move, with a digest |
| `connection-tools` | `connection-tools.json` | the list of tools the Connections screens show |

## 1. Origin tag and header line

**Origin tag.** The text `studio:<chat id>` (`origin-tag`). The app puts it on
every turn and command from a chat. When it reaches the engine (F66), the
command's optional `origin` is `{ "door": "app", "ref": "studio:<chat id>" }`,
and the engine copies it onto every step and card event it emits for that work.
`originTagForChat(chatId)` builds it and `originTagSchema` checks it.

**Header line.** One shape (`header-line`), one sample file
(`header-line.json`). It is the one fixed first line the app puts in front of
every turn handed to the agent and never shows the owner:

```
origin=<origin tag> | campaign=<run id or no campaign yet> | mode=<working mode> | Use Skill 86 for this campaign.
```

- `origin_tag`: `studio:<chat id>`.
- `campaign_run_id`: the run id of the campaign the chat is working on, or
  `null`, which renders as the exact words `no campaign yet`.
- `working_mode`: `do_it_for_me` or `drive_it_myself`.
- `fixed_words`: exactly `Use Skill 86 for this campaign.`

`renderHeaderLine(header)` gives the one line; `parseHeaderLine(line)` gives the
shape back or throws. A header line never contains a line break.

F75 adds the header line exactly once to the turn handed to the agent. It is
never stored as part of the owner's words and is never drawn on any screen.
F92 teaches the agent to read it: `origin` is the tag to pass on every command,
`campaign` is the campaign in hand (or there is none yet, so the agent starts
one with the engine's own commands), and `mode` is the stored way of working.

## 2. App commands

One shape (`app-command`): `{ "name": <command name>, "input": <that command's
input> }`, one sample file (`app-command.json`). The list of commands and their
inputs lives in `commands.ts` (`APP_COMMANDS`, `appCommandSchema`); every one
has `needs_model: false`.

**Every input that changes a page carries `page`, `revision` and `block_id`:**
`page` is the stored page id (for example `run-a:solo:A`), `revision` is the
revision the command was made against, and `block_id` is a block id from that
revision's block map. Undo, redo and restore change the whole page and name it
with `block_id: "page"` (`PAGE_BLOCK_ID`). A command made against an older
revision is refused by the engine with the current revision, and nothing is
written.

| Command | Plain words | Piece | Changes a page | Input fields |
| --- | --- | --- | --- | --- |
| `campaign.stop` | stop | F66 | no | `run_id` |
| `page.block_map` | block map | F67 | no | `page`, `revision` |
| `page.move_section_up` | move section up | F67 | yes | `page`, `revision`, `block_id` |
| `page.move_section_down` | move section down | F67 | yes | `page`, `revision`, `block_id` |
| `page.copy_section` | copy section | F67 | yes | `page`, `revision`, `block_id` |
| `page.hide_section` | hide section | F67 | yes | `page`, `revision`, `block_id` |
| `page.show_section` | show section | F67 | yes | `page`, `revision`, `block_id` |
| `page.delete_section` | delete section | F67 | yes | `page`, `revision`, `block_id` |
| `page.set_style` | set style | F68 | yes | `page`, `revision`, `block_id`, `property`, `value` |
| `page.swap_picture` | swap picture | F68 | yes | `page`, `revision`, `block_id`, `media_ref` |
| `page.history` | history list | F69 | no | `page` |
| `page.versions` | versions list | F69 | no | `page` |
| `page.undo_revision` | undo | F69 | yes | `page`, `revision`, `block_id: "page"` |
| `page.redo_revision` | redo | F69 | yes | `page`, `revision`, `block_id: "page"` |
| `page.restore_revision` | restore | F69 | yes | `page`, `revision`, `block_id: "page"`, `target_revision` |
| `map.read` | map | F70 | no | `target` (`target_kind`, `target_id`) |
| `tile.data` | tile data | F71 | no | `measure`, `grouping`, `period`, `filters` |
| `tile.request` | tile request | F71 | no | `title`, `measure`, `grouping`, `period`, `filters` |
| `quiz.step_pages` | quiz steps | F72 | no | `page`, `revision` |
| `quiz.change_text` | change quiz words | F72 | yes | `page`, `revision`, `block_id`, `offset`, `old_words`, `new_words` |
| `quiz.add_step` | add quiz step | F72 | yes | `page`, `revision`, `block_id` |
| `quiz.remove_step` | remove quiz step | F72 | yes | `page`, `revision`, `block_id` |
| `quiz.move_step_up` | move quiz step up | F72 | yes | `page`, `revision`, `block_id` |
| `quiz.move_step_down` | move quiz step down | F72 | yes | `page`, `revision`, `block_id` |
| `design.import` | import design | F106 | no | `link` (an https link to one Figma frame) |
| `design.link_state` | design link state | F106 | no | none |

**Section commands (F67).** `page.block_map` returns the `block-map` of one
revision. The six changing commands take the section's `block_id`; move up and
move down refuse at the ends; delete refuses the only form or the only way
forward; copy inserts straight after; hide and show keep the section.

**Style commands (F68).** `page.set_style` takes one `property` from this fixed
list with its allowed values. A property or value not here is refused:

| Property | Allowed values |
| --- | --- |
| `corner` | integer 0 to 48 (picture corner radius in pixels) |
| `fit` | `fill the box` or `fit inside it` |
| `opacity` | integer 10 to 100 |
| `visible` | `true` or `false` (show or hide) |
| `text_size` | `xs`, `sm`, `md`, `lg`, `xl` or `2xl` (a step on the page's own scale) |
| `bold`, `italic`, `underline`, `strike_through` | `true` or `false` |
| `alignment` | `left`, `centre` or `right` |
| `colour` | a 6-digit hex colour from the page's own palette or the brand's stored colours |
| `link` | a page of this campaign, a stored booking or checkout address, or an owner-typed address that passes the engine's F21 link check |

`page.swap_picture` takes a `media_ref` (an opaque media-library id) and keeps
the old picture's size box and description text.

**History commands (F69).** `page.history` returns `history-list` (newest
first); `page.versions` returns `versions-list` (each version tagged
`original`, `test` or `waiting_for_yes`, and whether it is live);
`page.undo_revision`, `page.redo_revision` and `page.restore_revision`
(`target_revision`) each write a new revision and never delete one.

**Map data (F70).** `map.read` takes `target`: `{ target_kind:
"quiz" | "page_set" | "campaign", target_id }` and returns the `map` payload,
recomputed from stored records each time.

**Numbers (F71).** The catalogue is fixed: measures `visitors`, `sign_ups`,
`sign_up_rate`, `bookings`, `attendance`, `sales`, `cost_per_result`;
groupings `funnel`, `audience`, `page_version`, `source`, `ad_network`, `ad`,
`day`. A `period` is `{ "kind": "days", "days": 1 | 7 | 30 }` or `{ "kind":
"range", "start": "YYYY-MM-DD", "end": "YYYY-MM-DD" }`. `filters` is `{
"campaign_id": id | null, "source": line | null, "ad_network": line | null }`.
`tile.data` returns the `tile-data` payload; `tile.request` checks a request
against the catalogue and returns `tile-request` or refuses with the list of
what is available.

**Quiz step commands (F72).** `page` names the quiz draft, `revision` the draft
revision, `block_id` the step or text block. `quiz.step_pages` returns the
`quiz-steps` payload (frame and every step preview with its block map).
`quiz.change_text` changes words of a question, answer, button or frame at
`offset` from the block map. `quiz.add_step` copies the look of its neighbour
(`block_id`) and inserts the new step after it with placeholder words.
`quiz.remove_step`, `quiz.move_step_up` and `quiz.move_step_down` re-check
every path; a change that leaves an answer with no way forward, or a path that
ends nowhere, is refused and nothing is written.

**Stop (F66).** `campaign.stop` stops one run after its current step and emits
one `stopped` card.

**Design import (F106).** `design.import` takes the owner's link to one Figma
frame; `design.link_state` answers linked or not linked and nothing else. With
no token `design.import` answers "not linked" and makes no call. With an origin
it emits one `design` card.

**Phase one's own commands used beside these.** Plain-page word changes use
phase one's `page.change_text` (F39) with the offset taken from the block map
(F81). The mode chip uses `campaign.set_mode`; "Ask to publish" uses
`approval.ask`.

## 3. The block map

One shape (`block-map`), one sample file (`block-map.json`). For one page
revision it lists every block once, ordered by `start` offset, with its
`parent_id` (`null` for a top-level block) and the character offsets `start`
(inclusive) and `end` (exclusive) that cut the stored HTML file exactly.
Offsets are compared against the stored file on the engine side (F67).

| Block kind | Our word (F81-A2) |
| --- | --- |
| `section` | Section |
| `heading` | Heading |
| `text` | Text |
| `list_item` | List item |
| `picture` | Picture |
| `button` | Button |
| `form` | Form |

## 4. The new card kinds

The engine's own event and card shapes come with the pinned pack (F95) and are
not repeated here. These are the eleven new card kinds the app adds; each card
event's `card_kind` names one of them and its content is the payload below
(`cards.ts`: `APP_CARD_KINDS`, `APP_CARD_PAYLOAD_SCHEMAS`, `isAppCardKind`).
An unknown kind is still shown as plain text, never dropped and never guessed.

| Card kind | Payload shape | Piece | Notes |
| --- | --- | --- | --- |
| `picture` | `picture-card` | F66 | one card per picture the agent made: media ref, caption, width, height, bytes |
| `stopped` | `stopped-card` | F66 | what was stopped, what had already finished, what could not be stopped |
| `block_map` | `block-map` | F67 | the block map of one revision |
| `history_list` | `history-list` | F69 | every revision newest first, with time, maker and one-line description |
| `versions_list` | `versions-list` | F69 | every version of a page with its one tag and whether it is live |
| `map` | `map` | F70 | boxes with number, name, picture ref (or null) and state, and labelled connections |
| `links` | `links` | F70 | one line per ad set with its audience tag and stored link |
| `tile_data` | `tile-data` | F71 | rows with value or "not counted", comparison, source, last reconciliation time |
| `tile_request` | `tile-request` | F71 | a checked request: title, measure, grouping, period, filters |
| `quiz_steps` | `quiz-steps` | F72 | the quiz frame and every step preview with its block map |
| `design` | `design` | F106 | the imported frame's picture, text layers, colours, font names, pictures and what was not brought in |

`design.not_brought` lists, in our words: a working layout, font files,
components, prototype links, effects, hidden layers.

## 5. The part slots

One shape (`part-slots`), one sample file (`part-slots.json`), built from
`PART_SLOTS` in `slots.ts`. Each entry says: the slot name, the host piece that
draws the slot, the piece that fills it, where it mounts (in the frame F65 or
inside another piece), and the props it is given.

- The frame (F65) mounts every screen piece at its route: F74 home, F75
  conversation, F80 editor, F84 quiz view, F86 Brain, F88 Results, F90's four
  lists and F91's six pages. It also carries F73's chat list, F75's docked
  agent, F91's setup pill and F113's board strip.
- F75's conversation takes F74's composer box, F76's steps, F77's cards and
  page chip, F78's question card and F79's changes bar.
- F74's home box opens F78's ad picker.
- F80's editor frame takes F81's selection, F82's section and picture bars, and
  F83's page chooser, saved mark and history controls.
- F84's quiz view takes F80's editor frame and F85's map.
- F86's Brain takes F87's Skills and Knowledge tabs and F112's Connections
  window.
- F88's Results opens F89's Add tile window.
- F90's lists draw F77's page card.
- F91's Settings hosts F109's "Who looked" and F111's "Today's limits"; its
  lists use F90's list part where it is folded in.

A piece draws another piece's part through its slot and tests against a
stand-in, so it never imports that piece's code and never waits for its branch.
The integrator's parts list (`apps/web/src/lib/parts.ts`) is separate and is
written only by the integrator.

## 6. The cloud shapes

**`chat`** (`chat.json`): `chat_id`, `company_id`, `title`, `state`
(`idle | working | waiting`), `last_activity_at`, `hidden`, `campaign_run_ids`,
`created_at`.

**`turn`** (`turn.json`): `turn_id`, `company_id`, `chat_id`, `seq` (1, 2, ...),
`role` (`owner | agent`), `text`, `page_ref` (or null), `request_key` (or
null), `edited_from_id` (or null), `origin_tag` (must equal
`studio:<chat_id>`), `created_at`. The header line is never stored in `text`.

**`job-state`** (`job-state.json`): `job_id`, `company_id`, `kind`
(`turn | light | heavy`), `state` (`queued | running | waiting | done |
failed | stopped`), `waiting_on` (`owner | model | approval | sign-in`, present
only while `state` is `waiting`), `reason`, `lease_expires_at`,
`heartbeat_at`, `attempts`, `request_key`, `chat_id`, `run_id`, `created_at`,
`updated_at`.

**`connection-report`** (`connection-report.json`): `checked_at`,
`model_connections` (each: `connection_id`, `connection_name`, `kind`
`9router_style | provider_style`, `healthy`, `chosen`, `last_passed_at`; at
most one chosen), `convert_and_flow` (`state` `linked | not_linked |
needs_attention`, `last_worked_at`, `note`), `browser` (`lane` is always
`cloud_browser`). No key or secret value ever appears in it.

**`approval`** (`approval.json`): `approval_id`, `company_id`, `location_id`,
`run_id`, `request` (`kind` one of phase one's seven approval kinds, `action`,
`object`, `plan` (one line, up to 2500 characters), `audience`, `amount` or null, `expires_at`, `undo`; a
`plan_build` request for a follow-up also carries `plan_answers`: `publish` is
`DRAFT`, `reentry` is `ONCE` or `ALLOW-MULTIPLE`),
`status` (`pending | approved | changes_requested | revoked | superseded |
expired`), `decided_by` (`{ "kind": "owner", "id": <owner id> }` or null),
`decided_at`, `decided_in` (`chat | command_center | terminal | app` or null),
`publish_detail`. Only an owner decision can decide; the app can ask, never
say yes. A decided approval names the owner, the time and the place; a pending
one carries none. The keeper closes a pending approval as `expired` about a
minute after `expires_at`: the turn that asked is told and goes on, and nothing
is carried out. A `publish` approval carries `publish_detail`: each page's
id, name, live address (null while it is not known yet, never the draft
preview link) and split, and each version's name, look result in words
(`passed`, `round 2 of 3`, `blocked`, `not looked at`), failed look lines,
phone-width (`narrow_picture_ref`) and desktop-width (`wide_picture_ref`)
picture refs and measured checks. No other kind carries `publish_detail`.

**`interface-call`** (`interface-call.json`): the six calls of the secure
interface (Design 7), version 1. Every call body carries `version: 1`,
`call`, `request_key`, `door` and its own fields. The call is signed at the
transport with the paired box's private key (F97); the company always comes
from the pairing, never from the body; a repeat with the same `request_key`
returns the first answer. No call can decide an approval.

| Call | Does | Fields |
| --- | --- | --- |
| `start_chat` | start or continue a chat with words | `chat_id` (or null to start one), `words`, `page_ref` (or null) |
| `read_chat` | read a chat's state, latest words, cards and waiting question | `chat_id` |
| `answer_question` | answer a waiting question | `chat_id`, `question_id`, `answer`, `choice_index` (or null) |
| `owner_link` | get the owner's open link | none |
| `read_events` | read events after a point | `after` (event id or null), `run_id` (or null) |
| `transfer_campaign` | import or export a campaign | `direction` (`import | export`), `run_id`, `move_file` (a move file on import, null on export) |

**`pass`** (`pass.json`): `company_id`, `owner_id`, `pass_id`, `issued_at`,
`expires_at` (exactly 60 seconds after `issued_at`), `audience` (the app's
address only), `box_id` (the paired box whose public key checks the signature)
and `signature`. The signature is made by the box's private key over the UTF-8
canonical JSON of the pass without `signature` (sorted keys, no spaces, the
same canonical rule as the engine's `records.canonical`). A pass is one use:
its `pass_id` is recorded once in `used_passes`. `owner_id` is Command Center's
own id for its owner; it is signed but is never a database key here. The person
signed in is the box's `owner_user_id`, set from the owner email typed when the
pairing code was made.

**`move-file`** (`move-file.json`): `version: 1`, `from` and `to` (the two
different sides, `box` and `app`), `company_id`, `exported_at`, `campaigns`
(the engine's stored campaign records carried unchanged) and `digest`. The
digest is the lowercase SHA-256 hex of the UTF-8 bytes of the canonical JSON of
the file without its `digest` field (object keys sorted, no spaces, no NaN; the
same rule as the engine's `records.canonical`). The server-side helper is
`moveFileDigest` in `digest.ts`.

**`connection-tools`** (`connection-tools.json`): the list of tools the
Connections screens show, built from `CONNECTION_TOOLS` in `cloud.ts`. Each
tool has `tool_id`, `tool_name`, `kind`, `shown_on` (`brain_connections`,
`connections_window`), `state_source` (where its true state comes from),
`links_through` (the Connections window or a ready sentence for the agent) and
a description. The nine tools are Convert & Flow, Ad accounts, Google Tag
Manager, Media tools, Calendar links, Payment links, Figma, Your model and
Browser. The Brain Connections list (F86) shows the first seven; the
Connections window (F112) shows Your model, Convert & Flow and Browser.

## 7. The tables

`supabase/migrations/0001_core.sql` creates the app's own tables. Every table
has `company_id`, has row rules switched on (`enable row level security`), and
has a company isolation policy comparing `company_id` with
`public.app_company_id()` (the company in the signed-in session's
`app_metadata` claim), all in the same file. The file is safe to apply twice:
every statement is idempotent and the second run changes nothing. No table has
a column for a secret value, a person's name or a contact detail.

| Table | Holds |
| --- | --- |
| `companies` | one row per company: `company_name`, `app_on` (false for every company until Trevor switches it on) |
| `memberships` | `company_id`, `user_id`, `role` (`owner` or `member`) |
| `paired_boxes` | a paired Command Center box: `public_key`, `box_address`, `owner_user_id` (the person its passes sign in), times; never a private key |
| `pairing_codes` | `code_hash` (the code itself is never stored), `expires_at` (ten minutes at most), `used_at`, `owner_user_id` (copied to the box it pairs) |
| `used_passes` | `pass_id` (unique, so a pass trades once), `box_id`, `owner_id`, times |
| `chats` | `title`, `state`, `last_activity_at`, `hidden` |
| `turns` | `chat_id`, `seq`, `role`, `text`, `page_ref`, `request_key`, `edited_from_id`, `origin_tag` |
| `chat_campaign_links` | which `run_id`s a chat is linked to |
| `dashboards` | `dashboard_name`, `layout` (jsonb) and `tiles` (jsonb) |
| `notes` | `scope` (`me` or `company`), `text` (1 to 500 characters), `author_id` |
| `screen_prefs` | app preferences: `look` (`dark` or `light`), `menu_width` (`rail` or `wide`), `dismissed_tips`, `setup_progress_seen` |
| `answer_marks` | one mark per turn and person: `turn_id`, `user_id`, `mark` (`up` or `down`) |
| `knowledge_files` | `kind` (`offer`, `audience`, `brand`, `file`), `file_name`, `storage_path`, `mime_type`, `bytes`, `removed_at` |
| `queued_messages` | queued messages in order: `chat_id`, `text`, `page_ref`, `request_key`, `consumed_at`, `turn_id` |

The engine's own tables (campaigns, commands, results, events, leases,
revisions, experiments, outcomes) are created by the pinned engine's store
through the cloud connection (F95); this file creates none of them.

## 8. What this piece does not do

F64 makes no screen, no route, no model call and no call to the engine. It
holds only the contract, the tables and the empty scaffold. The app stays
switched off for every company. No test in this piece opens a browser, reads a
secret or reaches any live service. No later piece edits
`apps/web/package.json` or `apps/web/package-lock.json`.

## 9. Libraries and licences

Every library the app uses is listed once in `apps/web/package.json` and its
licence is recorded in `README.md` ("New software"). No later piece adds or
removes one.
