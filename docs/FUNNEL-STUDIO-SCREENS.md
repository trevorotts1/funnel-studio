# Funnel Studio: the screens S0 to S11, part by part (F93)

What is built for every screen S0 to S11, and for each part whether it is
**as shown on the call** or **our design**. The marks follow
`Ultimate-Funnel.screen-inventory.md` and `Ultimate-Funnel.spec.md` ("The
screens", "What is different from the call, and why"). Every built part is
listed with the piece that owns it; every part seen on the call is listed, and
any that is not built here has a written reason.

This document says what the source contains at this revision. The app is
switched off for every company and is not released to clients. **Feel**
(spacing, density, motion) has no machine test: the one browser test proves
width, sideways scrolling, keyboard reach and focus rings; Trevor's own look
beside the sketch page and the inventory is the only judge of feel.

## How to read the two marks

- **as shown on the call**: the part was seen on the recording (inventory time)
  or is the named place matched to it, with our own words per "Our names in
  their places".
- **our design**: the part was never seen, or the call left its behaviour
  unknown; the spec assigns it to a piece here. Nothing here claims to copy
  another product's words, icons, pictures or code.

## S0 — The frame (F65)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Dark look, deep blue-black background, lighter panels, hairline borders, rounded corners, one accent | Built | as shown on the call | F65 | Colours come only from the one token file; the accent is BlackCEO gold, not another product's colour. |
| Three columns at most: menu, screen, docked agent; panels floating with a gap | Built | as shown on the call | F65, F75 | The conversation replaces the docked agent with the chat list beside the menu. |
| Density: body 13, labels 11, home heading 32, list rows 32, panels 8 apart, home box 740, conversation 900 at most, chat list 290, wide menu 180, rail 44, docked agent at least 320 | Built | as shown on the call | F65 | Tokens in `components/ui/tokens.ts`. |
| Motion: current-step mark, outline cards that fill in, loading card, starter fade, Accept spinner, hover outline, sideways card row; all stop for reduced motion | Built | as shown on the call | F65, F74, F76, F77, F79, F81 | Motion values are tokens; reduced motion is honoured. |
| Light look | Built | our design | F65 | Light was not seen on the call; chosen in Settings or the account chip. |
| Phone form: menu drawer, columns as tabs, no sideways scroll | Built | our design | F65, F73, F75, F80 | The call was on a desktop; phone was not seen. |
| States: signed out (bare shell, no data), not turned on for this company, loading, part not folded in (greyed) | Built | our design | F65 | "Funnel Studio is not turned on for your company yet." and "Not found" at other addresses. |

Feel: no machine test; Trevor's look is the judge.

## S1 — The menu (F65, F91)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Thin icon rail with an arrow to widen; wide menu with mark and arrow to narrow | Built | as shown on the call | F65 | The same list draws both; choice remembered per person. |
| Top entry "Your agent", outlined when open | Built | as shown on the call | F65 | Our word for the shared place. |
| Four groups Know, Traffic, Funnels, Workspace and thirteen entries in order: Team, Ideas, Alerts; Ads; Results, Pages, Quizzes, Tests, Leads; Brain, Settings, Help | Built | as shown on the call | F65 | Words and icons are ours; group and entry places match the call. |
| Dot on Alerts when there is a new one | Built | as shown on the call | F65 | Shown when the session record sets `alerts_dot`. |
| Setup pill "Setup 3 of 8" | Built | as shown on the call | F65, F91 | The pill was seen; its checklist is our design (below). |
| Setup checklist behind the pill: eight steps from stored records, leading to the place or a sentence, gone at 8 of 8 | Built | our design | F91 | The pill was never opened on the call. |
| Account chip with owner initial, name and company | Built | as shown on the call | F65 | Ours shows the company and "Back to Command Center" only for a paired Command Center. |
| Account menu contents (look choice, back to Command Center) | Built | our design | F65 | Chip was never opened on the call. |
| Phone: drawer opened by one button | Built | our design | F65 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S2 — Chat list (F73)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Column between menu and conversation: header "Chats", plus for new chat, search box | Built | as shown on the call | F73 | Search filters titles as typed. |
| Chats under Today, Last 30 days, Older; open chat tinted; working dot; title cut with ellipsis | Built | as shown on the call | F73 | State and the working dot are also named for screen readers, not colour alone. |
| Three-dot row menu on hover and focus | Built | our design | F73 | The button was seen; its contents (Rename, Hide, Open its campaign) are our design. |
| States: no chats yet, no match in search, loading | Built | our design | F73 | Plain lines. |
| Phone: its own tab | Built | our design | F73 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S3 — Home (F74, F78)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Centred heading "What are we making today?" | Built | as shown on the call | F74 | Heading place matched; words ours. |
| Big box: plus to attach, Link tools with linked-tool icons, model chip, mode chip, send button (grey when empty) | Built | as shown on the call | F74 | Ours names the two chips the model chip and mode chip; modes "Do it for me" and "Let me drive". |
| Strip under the box about linking tools, dismissible and stays dismissed | Built | as shown on the call | F74 | Dismissed choice is kept in the page's storage. |
| "Starters" with "1 of 2" and arrow; six starter cards, three across, two rows, with tool icons, title and two grey lines | Built | as shown on the call | F74 | Starters come from one list file. |
| Choosing a starter: cards change to that starter's ways to start, back arrow replaces Starters, box fills with a ready sentence, removable tag | Built | as shown on the call | F74 | Nothing sends until the owner presses send. |
| Six ways to make a page: from one of my ads; from a campaign; from a web page I like; from a design in Figma; from a page I already have; from a short brief | Built | as shown on the call | F74 | Figma card says what the import brings in and, unlinked, offers the attach-a-picture/PDF route. |
| Second page of starters (up to six more) | Built | our design | F74 | Page two was not shown on the call. |
| First-campaign line for a company with no campaign | Built | our design | F74 | The app writes no campaign record itself. |
| States: a starter whose tool is not linked says "link it first" and leads to Connections | Built | our design | F74 | Refusal is shown before anything is asked. |
| Phone: one column, cards two across | Built | our design | F74 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S3a — The ad picker (F78)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Window over dimmed screen: title row with platform icons, refresh and X; search box; switch All, On, Paused; account, campaign and kind drop-downs | Built | as shown on the call | F78 | Ours is told "Pick ads"; every list comes from this company's stored records. |
| Grid of five columns of ad pictures/stills, tick circle, platform, state, name; four numbers on hover or focus with reconciliation date | Built | as shown on the call | F78 | Never calls an ad platform; "no numbers yet" where no reconciled number exists. |
| Cancel and Use; chosen ad's name enters the sentence as a chip | Built | as shown on the call | F78 | Nothing sends until send is pressed. |
| Phone: grid two columns; focus trapped, closes on Escape, focus returns | Built | our design | F78 | Phone form was not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S4 — The conversation (F75, F77, F79)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Owner message as a tinted bubble on the right with age and edit pencil; web address as a chip; open page's name as a tag above it | Built | as shown on the call | F75 | Editing sends the old turn unchanged and stores a new message. |
| "Done in 24 steps" line that opens; step names and status under a working turn | Built | as shown on the call | F76 | Built from stored step events only. |
| Large pictures with white caption, hover Open larger, download button, size | Built | as shown on the call | F66, F77 | One picture card per picture the agent made. |
| Agent's words: plain text, bold lead-ins, lists, numbered next steps, honest closing line; page name in a sentence as a chip | Built | as shown on the call | F75, F77 | Drawn from stored paragraphs and records only. |
| Row of page cards that scrolls sideways: picture, name, Open; outline card while a thing is being made; card of the open page marked | Built | as shown on the call | F77 | Row scrolls by button, keyboard and touch; state is in words. |
| Table of versions with a page picture on hover | Built | as shown on the call | F77 | Drawn from the stored table; rows carry the page chip. |
| Copy and download buttons on a table (SEEN 23:45) | Not built | as shown on the call | — | Written reason: the saved part list gives the table to F75/F77 as a table card with page chips but assigns no copy or download control to any piece; recorded here as a gap, not silently dropped. |
| Under each answer: copy, thumbs up, thumbs down, age | Built | as shown on the call | F75, F77 | One stored mark per turn and person. |
| Two small links between turns (seen, never pressed) | Built | our design | F75 | "New chat from here" and "Undo the work after this"; ours lists revisions after the turn and queues undo only after confirmation. |
| Changes bar above the bottom box when the agent has changed things: arrow, count, Discard, green Accept with spinner, count falling | Built | as shown on the call | F79 | Accept keeps drafts at once; anything going live shows one confirmation sheet first. |
| Bottom box with next step in grey and Tab hint | Built | as shown on the call | F74, F75 | Tab accepts the offered sentence. |
| States: empty (home), agent unreachable (message kept, reason in words), failed turn (reason in words, message kept) | Built | our design | F75 | Nothing is lost. |
| Phone: conversation as a tab; cards one and a half across | Built | our design | F75, F77 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S5 — Working, steps and questions (F76, F78)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| "Working, step 6", finished step names openable, short status sentences, small animated mark beside current step | Built | as shown on the call | F76 | Count equals the stored step events; mark stops for reduced motion. |
| Bottom box says "Add to the queue"; send becomes a stop button | Built | as shown on the call | F75, F74 | Queued messages survive a reload; stop asks once; stopped card shows what stopped, finished and could not be stopped. |
| Outline card for a thing being made: name, Building then Editing, Open button; open card marked "open now" | Built | as shown on the call | F77 | Ours uses "open now" for the call's "Viewing". |
| Question card: question, grey why line, numbered full-width choices with one already chosen, custom answer line, arrows and "3 of 3", Next then Submit, fold arrow and X | Built | as shown on the call | F78 | Answer is sent as one stored owner message; closing leaves the question open. |
| Several questions in turn, each answered as one stored message | Built | as shown on the call | F78 | Closing or folding answers nothing. |
| Changes bar climbing during work | Built | as shown on the call | F79 | Count comes from stored changes. |

Feel: no machine test; Trevor's look is the judge.

## S6 — The page editor (F80, F81, F82, F83)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Opening loading card "Opening your page" | Built | as shown on the call | F80 | A page that cannot load says why and offers Back. |
| Top bar left: back; page settings cog; checks button; page chooser with version name and tag; saved mark | Built | as shown on the call | F80, F83 | Cog shows the page's stored name and address; checks button shows stored measured checks and look lines; tags Original, Test, Waiting for yes. |
| Page chooser opened: lists versions, current ticked | Built | as shown on the call | F83 | Every version has exactly one tag; Version B's stored idea, reason and result shown, blank if none stored. |
| Centre: desktop, tablet, phone buttons; Edit and Preview modes | Built | as shown on the call | F80 | Tablet 820, phone 390 inside a drawn phone outline; Preview removes toolbars and blocks form sends. |
| Right: undo, redo, history buttons; "Ask to publish" for a draft | Built | as shown on the call | F80, F83 | Undo/redo/history behaviour is specified in F83 (call never pressed them). |
| Page fills middle; hover outlines a block with our label (Section, Heading, Text, List item, Picture, Button, Form); click selects | Built | as shown on the call | F80, F81 | Labels from the block map; selection script lives only in the preview copy. |
| Section toolbar: up, down, change, delete, more (copy, hide, show) | Built | as shown on the call | F82 | "Change" opens the docked agent with a Point and tell chip; "more" contents are our design (icons never pressed for certain). |
| "New section" button between sections | Built | as shown on the call | F82 | Our design for what follows: ask the agent to write one here, or copy the section above. |
| Picture toolbar: show/hide, corner, fit, opacity, swap picture, previous/next picture arrows, close | Built | as shown on the call | F82 | Fit values and the two arrows are our design; values were not changed on the call. |
| Typing in place on clicked words, with text bar: size, bold, italic, underline, strike-through, alignment, colour, link | Built | as shown on the call | F81, F68 | Each control sends one fixed style command; Escape restores old words; a refused change shows reason and current text. |
| Form field bar (SEEN at phone width as two icons) | Built | our design | F82 | Ours changes label or hint words; adding, removing or reordering fields is asked of the agent. |
| Docked agent beside the page; same conversation; open page marked; "Point and tell" in its box; three header icons | Built | as shown on the call | F75, F81 | "Point and tell" is our design; the button was seen, never pressed. |
| States: loading, cannot load, page not made here (picture + Open in Convert & Flow, no edit controls), refused change, older version viewed | Built | our design | F80, F82, F83 | Refusal words come from the engine; an older version is marked and Restore asks once. |
| Phone: page and agent as two tabs; bars dock inside the screen edge | Built | our design | F80, F82 | Tablet button hidden on a phone. |

Feel: no machine test; Trevor's look is the judge.

## S7 — Brain (F86, F87, F112)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Title and four tabs Connections, Skills, Knowledge, Memory in order, accent underline on the open tab; agent stays docked | Built | as shown on the call | F86 | Tabs reachable by keyboard; tabs scroll sideways on a phone. |
| Connections: search row and list of tools with icon, name, state; button on each row | Built | as shown on the call | F86 | Ours lists only the tools this product can use, each with its true state in words (Linked, Not linked, Needs attention). |
| Connections empty state | Built | as shown on the call | F86 | "Nothing is linked yet." with one button. |
| Brain Connections list of the first seven tools (Convert & Flow, Ad accounts, Google Tag Manager, Media tools, Calendar links, Payment links, Figma) | Built | our design | F86 | The call's dozen outside products are replaced by tools we can actually use. |
| Memory: two blocks About me and Company rules, each with title, grey line, "Add a note" button and empty state | Built | as shown on the call | F86 | Notes are owner-only, up to 500 characters, company-scoped. |
| Memory that learns by itself (CLAIMED) | Built as our design | our design | F86 | The agent may only suggest a note; it is saved only when the owner accepts. |
| Skills tab: read-only list of abilities with Ready, Not set up or Needs attention and "Try it" | Built | our design | F87 | On the call this tab showed only a spinner; contents are our design. |
| Knowledge tab: offer, audiences, brand on file; files added through the uploader and removable | Built | our design | F87 | On the call this tab showed only a spinner; contents are our design. |
| Connections window: your model, Convert & Flow, browser | Built | our design | F112 | The earlier cloud design's window; key paste goes straight to Vault and is never shown again. |
| Phone: tabs scroll sideways; columns stack | Built | our design | F86 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S8 — Results (F88, F89)

**State in this build branch:** the Results page and the Add tile window are
**not built in this build branch at this revision**: F88 passed its own check
on branch `F88-1` and its part line (`screen:results`, `/results`) has not yet
been folded into `ufa-app/build`. The menu entry Results is therefore greyed
with "coming in this build". F89's Add tile window is present in the source
and waits for the host that F88 supplies. Every part below is listed so no seen
part is missing.

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Top row: title, dashboard drop-down, Arrange/Edit; Filter, 1 day/7 days/30 days switch, Dates/Custom | Built on `F88-1`, not folded here | as shown on the call | F88 | Ours uses "Arrange" for Edit; every period and filter change re-asks F71 for every tile together. |
| Seven starting tiles: visitors, sign-ups, sign-up rate; top funnels, top sources, top ad networks; wide trend by day | Built on `F88-1`, not folded here | as shown on the call | F88 | On the call every tile was empty; the numbers and their source and reconciliation time are our design from F71. |
| Arrange: dotted grid, drag and resize, tile menu (Change what it shows, Remove), bottom bar Add tile, reset, "Not saved yet", Cancel, Save | Built on `F88-1`, not folded here | as shown on the call | F88 | Tile menu is our design; nothing is saved until Save; Cancel restores exactly. |
| "Add tile" window: pick from catalogue or ask in words; preview with F71's real numbers; Add places it in Arrange | Built (F89), host not folded | our design | F89 | A tile made by asking was CLAIMED on the call, not shown. |
| Phone: tiles stack; Arrange offers move up and move down | Built on `F88-1`, not folded here | our design | F88 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S9 — Quiz step view (F84)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Editor frame with Steps column: heading, New step, Frame row, one card per step with number, name, picture, change button, menu; last step labelled "Last step"; open step outlined | Built | as shown on the call | F84 | Ours uses Frame for Wrapper and New step for Add step; the open step is at full size in the middle. |
| Preview mode answers from first step to last, names the audience page at the end; nothing sent | Built | as shown on the call | F84 | Every path walkable; placeholder words cannot be offered for publishing. |
| Top bar as S6, plus Discard, "Ask to publish" (the call's Publish), three-dot button, no page chooser | Built | as shown on the call | F84 | Three-dot contents (Open its campaign, Open in Convert & Flow) are our design. |
| Third mode button opens the map | Built | as shown on the call | F84, F85 | The map is built as S10 below. |
| Phone: steps become a sideways row above the step | Built | our design | F84 | Not seen on the call. |

Feel: no machine test; Trevor's look is the judge.

## S10 — Funnel map (F85)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Boxes left to right with number, name, small picture, state; dotted lines with a dot at each end | Built | as shown on the call | F85 | Boxes and connections come from F70's map; a box with no picture says so. |
| A line's label: "Always" or the answer that leads there | Built | our design | F85 | Every line on the call read "Default"; branch by answer was not seen. Lines are computed, never drawn by hand. |
| Bottom left: zoom in, zoom out, lock, fit; bottom right: small overview | Built | as shown on the call | F85 | Uses the open-source map library named in the scaffold. |
| Full same boxes and connections as a plain list for screen readers and small screens | Built | our design | F85 | Phone hides the overview and puts the list under it. |
| Clicking a box opens that step or page | Built | as shown on the call | F85 | The map stores nothing and changes nothing. |

Feel: no machine test; Trevor's look is the judge.

## S11 — The other menu screens (F90, F91)

None of these screens was opened on the call: their menu entries and names were
seen, their contents never. Every part below is **our design**.

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Pages list: grid of page cards with search and campaign/state filter; Open leads to the editor | Built | our design | F90 | From F77's page card and stored records. |
| Quizzes list: the same for quiz drafts | Built | our design | F90 | Opening leads to the quiz view. |
| Tests list: one row per registered test with both versions, state in words and the engine's decision line | Built | our design | F90 | No chart of its own; state and line are the engine's words. |
| Leads list: sign-ups counted once, newest first with campaign, version, source; link to Convert & Flow; no name, email or phone stored or shown | Built | our design | F90 | The app keeps counts and Convert & Flow ids only. |
| Ads screen: company's ads by campaign with state and reconciled numbers | Built | our design | F91 | From stored ad records; never calls an ad platform. |
| Alerts screen: named alerts newest first with what happened and what to do | Built | our design | F91 | In the engine's words. |
| Ideas screen: next-best-change recommendations with reason and a button that puts them in the conversation | Built | our design | F91 | Nothing sends by itself. |
| Team screen: the app's own agent and linked doors, read only | Built | our design | F91 | No switch. |
| Settings screen: look, menu width, default way of working, hidden chats, dismissed tips; no model, key or billing value | Built | our design | F91 | Hosts "Who looked" (F109) and "Today's limits" (F111). |
| Help screen: how the app works and what it never does without a yes | Built | our design | F91 | Short plain page. |
| Search, filter, loading and empty states on all four lists | Built | our design | F90 | Phone and keyboard supported. |

Feel: no machine test; Trevor's look is the judge.

## Icons, colours, words and what is not built

- **Icons and mark** are ours (lucide-react and one inline brand mark); no icon
  file, picture, logo or wordmark of another product is in the repository.
- **Colours** come only from the one token file: BlackCEO's accent, green only
  for saved and accept, amber only for Test and Waiting for yes. Light look is
  our addition.
- **Words** follow "Our names in their places": your agent, Know/Traffic/
  Funnels/Workspace, Team/Ideas/Alerts, Ads, Results/Pages/Quizzes/Tests/Leads,
  Brain/Settings/Help, Setup 1 of 8, "What are we making today?", model chip
  and mode chip, Original/Test/Waiting for yes, Section/Heading/Text/List item/
  Picture/Button/Form, New section, Point and tell, Done in 24 steps, Add a
  note, Company rules, Add tile, Frame, Last step, New step, Open.
- **Seen part not built:** only the table's copy and download buttons (S4
  above), with its written reason. Every other part seen in the 57-row
  inventory is built or is noted here as not folded into this branch (S8
  Results, and the board strip below).

## Other parts built for the app (not one of S0 to S11)

| Part | Built? | Mark | Piece | Notes |
| --- | --- | --- | --- | --- |
| Board strip on a campaign (stages and states from the same events as the board; Open on the board) | Built on branch `F113-1`, not yet folded into this build branch | our design | F113 | The cloud board strip; not a screen of the call. |
| Connections window | Built | our design | F112 | Hosted through the Brain slot when folded in. |
| Private preview route, locked frame, 60-second file links | Built | our design | F108, F80 | A private preview for the signed-in owner only; never a visitor page. |
| Sign-in page, framed entry, direct email code | Built | our design | F96 | The app's own address and the frame in Command Center. |
| Admin console: companies, pairing codes, switch on/off, freeze, caps, log | Built | our design | F109 | BlackCEO accounts only, with a second sign-in step. |
| Health page and runbook | Built | our design | F111 | BlackCEO support only; no client alert. |
