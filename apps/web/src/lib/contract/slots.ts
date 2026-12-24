import { z } from 'zod';
import { lineSchema, pieceIdSchema } from './common';

// The part slots (docs/CONTRACT.md section 5): where each screen piece mounts
// in the frame (F65), and every part one piece draws from or hosts for another.
// A piece draws another piece's part through its slot and tests against a
// stand-in, so it never imports the other piece's code and never waits for its
// branch.

export const slotPropSchema = z.strictObject({
  prop: z.string().regex(/^[a-z][a-z0-9_]*$/),
  type: z.string().min(1).max(120),
  description: lineSchema,
});

export const partSlotSchema = z.strictObject({
  slot: z.string().regex(/^[a-z][a-z0-9:-]*$/),
  host: pieceIdSchema,
  piece: pieceIdSchema,
  mount: lineSchema,
  props: z.array(slotPropSchema),
});

export const partSlotsSchema = z
  .array(partSlotSchema)
  .refine((slots) => new Set(slots.map((slot) => slot.slot)).size === slots.length, {
    message: 'slot names are unique',
  });

export type PartSlot = z.infer<typeof partSlotSchema>;

function p(prop: string, type: string, description: string) {
  return { prop, type, description };
}

export const PART_SLOTS: PartSlot[] = [
  // The frame (F65) mounts every screen piece and the parts it carries.
  { slot: 'chat-list', host: 'F65', piece: 'F73', mount: 'frame, column between the menu and the conversation on chat screens (S2, S4)',
    props: [p('active_chat_id', 'string | null', 'the open chat; null on a new chat')] },
  { slot: 'screen:home', host: 'F65', piece: 'F74', mount: 'frame screen column at /', props: [] },
  { slot: 'screen:conversation', host: 'F65', piece: 'F75', mount: 'frame screen column at /c/:chatId',
    props: [
      p('chat_id', 'id', 'the chat shown'),
      p('page_ref', 'id | null', 'the page open when the message was sent'),
    ] },
  { slot: 'screen:editor', host: 'F65', piece: 'F80', mount: 'frame screen column at /p/:campaign/:page',
    props: [p('page_ref', 'id', 'the page addressed by campaign, page and revision')] },
  { slot: 'screen:quiz', host: 'F65', piece: 'F84', mount: 'frame screen column at /q/:quiz',
    props: [p('quiz_id', 'id', 'the quiz draft shown')] },
  { slot: 'screen:brain', host: 'F65', piece: 'F86', mount: 'frame screen column at /brain', props: [] },
  { slot: 'screen:results', host: 'F65', piece: 'F88', mount: 'frame screen column at /results', props: [] },
  { slot: 'screen:pages', host: 'F65', piece: 'F90', mount: 'frame screen column at /pages', props: [] },
  { slot: 'screen:quizzes', host: 'F65', piece: 'F90', mount: 'frame screen column at /quizzes', props: [] },
  { slot: 'screen:tests', host: 'F65', piece: 'F90', mount: 'frame screen column at /tests', props: [] },
  { slot: 'screen:leads', host: 'F65', piece: 'F90', mount: 'frame screen column at /leads', props: [] },
  { slot: 'screen:ads', host: 'F65', piece: 'F91', mount: 'frame screen column at /ads', props: [] },
  { slot: 'screen:alerts', host: 'F65', piece: 'F91', mount: 'frame screen column at /alerts', props: [] },
  { slot: 'screen:ideas', host: 'F65', piece: 'F91', mount: 'frame screen column at /ideas', props: [] },
  { slot: 'screen:team', host: 'F65', piece: 'F91', mount: 'frame screen column at /team', props: [] },
  { slot: 'screen:settings', host: 'F65', piece: 'F91', mount: 'frame screen column at /settings', props: [] },
  { slot: 'screen:help', host: 'F65', piece: 'F91', mount: 'frame screen column at /help', props: [] },
  { slot: 'docked-agent', host: 'F65', piece: 'F75', mount: 'frame, right column on S6 to S11',
    props: [
      p('chat_id', 'id | null', 'the chat docked; null before the first message'),
      p('page_ref', 'id | null', 'the page open on screen'),
    ] },
  { slot: 'setup-pill', host: 'F65', piece: 'F91', mount: 'menu bottom above the account chip (S1)', props: [] },
  { slot: 'board-strip', host: 'F65', piece: 'F113', mount: 'frame, above the screen when a campaign is open',
    props: [
      p('campaign_run_id', 'id', 'the campaign open'),
      p('paired_board_url', 'string | null', 'the paired Command Center address; null when unpaired'),
    ] },

  // F75's conversation (full width and docked) takes these parts.
  { slot: 'composer', host: 'F75', piece: 'F74', mount: 'bottom box of the conversation and of the docked agent (S4)',
    props: [
      p('chat_id', 'id | null', 'the chat the box sends into; null before the first message'),
      p('page_ref', 'id | null', 'the page open on screen when the message is sent'),
      p('working_mode', 'working mode', 'the stored way of working for the mode chip'),
    ] },
  { slot: 'thread-steps', host: 'F75', piece: 'F76', mount: 'inside an agent turn and above the bottom box (S5)',
    props: [
      p('chat_id', 'id', 'the chat shown'),
      p('origin_tag', 'origin tag', 'studio:<chat id> of this chat'),
      p('turn_id', 'id', 'the turn being worked'),
    ] },
  { slot: 'thread-cards', host: 'F75', piece: 'F77', mount: 'inside an agent turn (S4)',
    props: [
      p('chat_id', 'id', 'the chat shown'),
      p('turn_id', 'id', 'the turn whose cards are drawn'),
      p('open_page_ref', 'id | null', 'the page open on screen, marked open now'),
    ] },
  { slot: 'question-card', host: 'F75', piece: 'F78', mount: 'panel above the bottom box (S5)',
    props: [
      p('chat_id', 'id', 'the chat asked'),
      p('question_id', 'id', 'the waiting question'),
    ] },
  { slot: 'changes-bar', host: 'F75', piece: 'F79', mount: 'bar above the bottom box in S4 and the docked agent',
    props: [
      p('chat_id', 'id', 'the chat shown'),
      p('page_ref', 'id | null', 'the page open on screen'),
    ] },
  { slot: 'thread-page-chip', host: 'F75', piece: 'F77', mount: 'inside agent words and table cells in S4',
    props: [p('page_ref', 'id', 'the page named by the chip')] },

  // F74's home box opens the ad picker.
  { slot: 'ad-picker', host: 'F74', piece: 'F78', mount: 'window over the home box (S3a)',
    props: [p('open', 'boolean', 'whether the picker window is open')] },

  // F80's editor frame takes selecting, section/picture bars and version parts.
  { slot: 'editor-selection', host: 'F80', piece: 'F81', mount: 'inside the preview copy and over the page (S6)',
    props: [
      p('page_ref', 'id', 'the page open'),
      p('revision', 'number', 'the revision shown'),
      p('block_map', 'BlockMap', 'the block map of that revision'),
    ] },
  { slot: 'editor-blocks', host: 'F80', piece: 'F82', mount: 'over the selected block: section bar, picture bar and add button (S6)',
    props: [
      p('page_ref', 'id', 'the page open'),
      p('revision', 'number', 'the revision shown'),
      p('block_map', 'BlockMap', 'the block map of that revision'),
      p('selected_block_id', 'string | null', 'the block selected; null when none'),
    ] },
  { slot: 'editor-page-chooser', host: 'F80', piece: 'F83', mount: 'top bar left, the page chooser slot (S6)',
    props: [
      p('page_ref', 'id', 'the page open'),
      p('revision', 'number', 'the revision shown'),
    ] },
  { slot: 'editor-saved-mark', host: 'F80', piece: 'F83', mount: 'top bar left, the saved mark (S6)',
    props: [
      p('page_ref', 'id', 'the page open'),
      p('revision', 'number', 'the revision shown'),
    ] },
  { slot: 'editor-history', host: 'F80', piece: 'F83', mount: 'top bar right, undo, redo and history slot (S6)',
    props: [
      p('page_ref', 'id', 'the page open'),
      p('revision', 'number', 'the revision shown'),
    ] },

  // F84's quiz view takes the editor frame and the map.
  { slot: 'editor-frame', host: 'F84', piece: 'F80', mount: 'quiz view middle panel (S9)',
    props: [
      p('page_ref', 'id', 'the preview page of the open step'),
      p('revision', 'number', 'the draft revision shown'),
      p('quiz_id', 'id', 'the quiz draft'),
    ] },
  { slot: 'map-view', host: 'F84', piece: 'F85', mount: 'third mode of the quiz view (S10)',
    props: [p('target', '{ target_kind, target_id }', 'the quiz, page set or campaign to draw')] },

  // F86's Brain takes the Skills/Knowledge tabs and the Connections window.
  { slot: 'brain-skills-knowledge', host: 'F86', piece: 'F87', mount: 'Skills and Knowledge tabs (S7)',
    props: [p('active_tab', '"skills" | "knowledge"', 'the open tab')] },
  { slot: 'connect-window', host: 'F86', piece: 'F112', mount: 'window opened from a Connections row (S7)',
    props: [
      p('open', 'boolean', 'whether the window is open'),
      p('focus', '"model" | "convert_and_flow" | "browser"', 'which connection to open on'),
      p('on_close', 'function', 'tells the screen the window was closed, so it can be opened again'),
    ] },

  // F88's Results opens the Add tile window.
  { slot: 'add-tile', host: 'F88', piece: 'F89', mount: 'window opened by Add tile (S8)',
    props: [p('dashboard_name', 'string', 'the dashboard an added tile joins')] },

  // F90's lists draw F77's page card.
  { slot: 'page-card', host: 'F90', piece: 'F77', mount: 'each page card in the Pages and Quizzes lists (S11)',
    props: [
      p('page_ref', 'id', 'the page shown'),
      p('show_open', 'boolean', 'whether the Open button is shown'),
    ] },

  // F91's Settings hosts "Who looked" and today's limits; its lists use F90's list part.
  { slot: 'who-looked', host: 'F91', piece: 'F109', mount: 'Settings screen, Who looked section (S11)', props: [] },
  { slot: 'today-limits', host: 'F91', piece: 'F111', mount: 'Settings screen, today\'s limits section (S11)', props: [] },
  { slot: 'funnels-list', host: 'F91', piece: 'F90', mount: 'list screens where F90\'s list part is folded in (S11)',
    props: [
      p('list_kind', 'string', 'which list the screen asks for'),
      p('rows', 'list of row records', 'the stored rows the screen supplies'),
    ] },
];
