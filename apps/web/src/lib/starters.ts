// F74 — the home screen's starters, ways to start, and the big box's rules (S3).
//
// Six starters sit on page one and six more on page two (ours: the second page
// was not shown on the call). Every starter and every way to start names the
// phase one commands it leads to; a tool that is not linked sends the owner to
// Connections instead of failing later. The box is built once in
// components/composer and used again as the bottom box of the conversation
// and the docked agent (F75's composer slot).
//
// Nothing here sends a message on its own: choosing a starter or a way only
// fills the box, and the send button is the one path that starts a chat.

import { messageWithAdReferences } from './ads';
import { ID_PATTERN } from './contract/common';
import { PARTS, foldedSlots, type ScreenPart } from './parts';

export type WorkingMode = 'do_it_for_me' | 'drive_it_myself';

export type ToolKind =
  | 'convert_and_flow'
  | 'ad_accounts'
  | 'google_tag_manager'
  | 'media_tools'
  | 'calendar_links'
  | 'payment_links'
  | 'figma'
  | 'model'
  | 'browser';

export type LinkedTools = Partial<Record<ToolKind, boolean>>;

// F99's connection report entry (F64's connection-report shape): a name and a
// state only, never a key. No model name is written anywhere in this piece.
export type ModelConnection = {
  connection_id: string;
  connection_name: string;
  kind: '9router_style' | 'provider_style';
  healthy: boolean;
  chosen: boolean;
  last_passed_at: string | null;
};

// The phase one actions and own actions that exist in the engine's registry
// (actions.json and the dispatcher's own actions). A starter or way names only
// names from this list.
export const PHASE_ONE_COMMANDS = [
  'ads.choose',
  'ads.draft',
  'ads.launch',
  'ads.propose',
  'ads.read_delivery',
  'ads.write',
  'approval.act',
  'approval.ask',
  'campaign.go',
  'campaign.open_workspace',
  'campaign.send_link',
  'campaign.set_mode',
  'campaign.stop',
  'conversation.assign',
  'convert_flow.form_step',
  'convert_flow.split_read',
  'convert_flow.split_step',
  'destination.save',
  'follow_up.draft',
  'follow_up.restore',
  'follow_up.turn_on',
  'follow_up.write',
  'form.build',
  'form.prerequisites',
  'full_funnel.start',
  'offer.read_profile',
  'offer.scan_page',
  'page.add_question',
  'page.build',
  'page.build_version_b',
  'page.change_by_asking',
  'page.change_text',
  'page.check',
  'page.install',
  'page.publish',
  'page.put_back',
  'page.restore',
  'page.undo',
  'page_set.build',
  'picture.collect',
  'picture.make',
  'picture.store',
  'recipe.keep',
  'recipe.use',
  'records.read',
  'records.write',
  'report.send',
  'split.finish',
  'split.read_numbers',
  'split.start',
  'test.register',
] as const;

export type PhaseOneCommandName = (typeof PHASE_ONE_COMMANDS)[number];

export const HOME_HEADING = 'What are we making today?';
export const FIRST_CAMPAIGN_LINE = 'Start your first campaign here.';
export const STARTERS_LABEL = 'Starters';
export const STARTER_PAGE_COUNT = 2;
export const LINK_TOOLS_LABEL = 'Link tools';
export const LINK_TOOLS_STRIP =
  'Link your tools so the agent can build, check and install your pages.';
export const LINK_TOOLS_STRIP_KEY = 'fs_home_link_tools_dismissed_v1';
export const LINK_IT_FIRST = 'link it first';
export const FIGMA_ATTACH_NOTE =
  'Attach a picture or a PDF of the design with the plus button.';
export const CONNECTIONS_HREF = '/brain?tab=connections';
// The Brain screen (F86) owns /brain; the integrator's parts list says whether
// it is folded in yet. Until then, controls that lead to Connections are greyed.
export function brainFolded(parts: readonly ScreenPart[] = PARTS): boolean {
  return foldedSlots(parts).has('screen:brain');
}
export const CHATS_ROUTE = '/api/chats';
export const MESSAGE_ROUTE = '/api/message';
export const MODE_COMMAND = 'campaign.set_mode';
export const SEND_LABEL = 'Send';
export const NO_MODEL_LINKED = 'No model linked';
export const CHOOSE_MODEL = 'Choose a model';
export const REMOVE_STARTER_LABEL = 'Remove';
export const BACK_TO_STARTERS_LABEL = 'Back to starters';
export const STRIP_DISMISS_LABEL = 'Dismiss linking tip';
export const ATTACH_LABEL = 'Attach a file or picture';

export const TOOL_LABELS: Record<ToolKind, string> = {
  convert_and_flow: 'Convert & Flow',
  ad_accounts: 'Ad accounts',
  google_tag_manager: 'Google Tag Manager',
  media_tools: 'Media tools',
  calendar_links: 'Calendar links',
  payment_links: 'Payment links',
  figma: 'Figma',
  model: 'Your model',
  browser: 'Browser',
};

export const LINKED_TOOL_ORDER: readonly ToolKind[] = [
  'model',
  'convert_and_flow',
  'ad_accounts',
  'google_tag_manager',
  'media_tools',
  'figma',
  'calendar_links',
  'payment_links',
  'browser',
];

export const MODE_LABELS: Record<WorkingMode, string> = {
  do_it_for_me: 'Do it for me',
  drive_it_myself: 'Let me drive',
};

export const MODE_OPTIONS: readonly WorkingMode[] = ['do_it_for_me', 'drive_it_myself'];

export type WayToStart = {
  id: string;
  title: string;
  lines: readonly [string, string];
  commands: readonly PhaseOneCommandName[];
  ready_sentence: string;
  tools: readonly ToolKind[];
  requires_tool?: ToolKind;
  opens_ad_picker?: boolean;
  ad_ready_sentence?: string;
};

export type Starter = {
  id: string;
  title: string;
  lines: readonly [string, string];
  commands: readonly PhaseOneCommandName[];
  ready_sentence: string;
  tools: readonly ToolKind[];
  requires_tool?: ToolKind;
  ways: readonly WayToStart[];
};

const PAGE_ONE: readonly Starter[] = [
  {
    id: 'plan_my_next_move',
    title: 'Plan my next move',
    lines: ['See where the campaign stands today.', 'Get one next step you can act on.'],
    commands: ['offer.read_profile', 'campaign.go'],
    ready_sentence: 'Look at where my campaign stands and tell me what to do next.',
    tools: ['model', 'convert_and_flow'],
    ways: [
      {
        id: 'next_step_from_numbers',
        title: 'From the numbers so far',
        lines: ['Read the latest reconciled figures.', 'Pick the one step that moves them.'],
        commands: ['campaign.go'],
        ready_sentence: 'Look at the numbers so far and pick my next step.',
        tools: ['model', 'convert_and_flow'],
      },
      {
        id: 'next_step_from_offer',
        title: 'From my offer on file',
        lines: ['Read the offer and audiences on file.', 'Suggest a plan that fits them.'],
        commands: ['offer.read_profile'],
        ready_sentence: 'Read my offer on file and suggest a plan for my next move.',
        tools: ['model', 'convert_and_flow'],
      },
      {
        id: 'full_funnel_plan',
        title: 'From a full funnel plan',
        lines: ['Lay out the pages, ads and follow-ups.', 'Start where the funnel is strongest.'],
        commands: ['full_funnel.start'],
        ready_sentence: 'Start a full funnel plan for my next move.',
        tools: ['model', 'convert_and_flow'],
      },
    ],
  },
  {
    id: 'make_page',
    title: 'Make a page',
    lines: ['Turn a promise into a landing page.', 'You choose the starting point.'],
    commands: ['page.build'],
    ready_sentence: 'Make me a page.',
    tools: ['model', 'convert_and_flow', 'figma'],
    ways: [
      {
        id: 'from_ad',
        title: 'From one of my ads',
        lines: ["Pick an ad from this company's records.", "The page repeats the ad's own promise."],
        commands: ['page.build'],
        ready_sentence: 'Make a page from one of my ads.',
        tools: ['ad_accounts', 'model'],
        requires_tool: 'ad_accounts',
        opens_ad_picker: true,
        ad_ready_sentence: 'Make a page from my ad "{ad}".',
      },
      {
        id: 'from_campaign',
        title: 'From a campaign',
        lines: ['Use a campaign already on file.', 'The page joins its funnel.'],
        commands: ['page.build'],
        ready_sentence: 'Make a page for my campaign.',
        tools: ['convert_and_flow', 'model'],
      },
      {
        id: 'from_web_page',
        title: 'From a web page I like',
        lines: ['The engine reads its section order.', 'The new page is written fresh for you.'],
        commands: ['offer.scan_page', 'page.build'],
        ready_sentence: 'Make a page like this one: ',
        tools: ['model', 'convert_and_flow'],
      },
      {
        id: 'from_figma',
        title: 'From a design in Figma',
        lines: ["Bring one frame's picture, words and colours.", 'The agent then builds the page for you.'],
        commands: ['page.build'],
        ready_sentence: 'Make a page from this Figma design: ',
        tools: ['figma', 'model'],
        requires_tool: 'figma',
      },
      {
        id: 'from_existing_page',
        title: 'From a page I already have',
        lines: ["Start from a page of this company's.", 'Keep its sections as the starting point.'],
        commands: ['page.build'],
        ready_sentence: 'Make a new page from one I already have.',
        tools: ['convert_and_flow', 'model'],
        requires_tool: 'convert_and_flow',
      },
      {
        id: 'from_brief',
        title: 'From a short brief',
        lines: ['Describe the page in a few words.', 'The agent writes the first draft.'],
        commands: ['page.build'],
        ready_sentence: 'Make a page from this short brief: ',
        tools: ['model'],
      },
    ],
  },
  {
    id: 'make_quiz',
    title: 'Make a quiz',
    lines: ['Ask a few questions that pick a page.', 'Every path ends with a clear next step.'],
    commands: ['page_set.build'],
    ready_sentence: 'Make me a quiz that picks the right page for each visitor.',
    tools: ['model', 'convert_and_flow'],
    ways: [
      {
        id: 'quiz_from_brief',
        title: 'From a short brief',
        lines: ['Say what the quiz should find out.', 'The agent drafts the questions.'],
        commands: ['page_set.build'],
        ready_sentence: 'Make a quiz from this short brief: ',
        tools: ['model'],
      },
      {
        id: 'quiz_to_pick_page',
        title: 'To pick a page for each visitor',
        lines: ["Match answers to this campaign's pages.", 'Every path ends at a page.'],
        commands: ['page_set.build'],
        ready_sentence: 'Make a quiz that sends each visitor to the right page.',
        tools: ['model', 'convert_and_flow'],
      },
    ],
  },
  {
    id: 'raise_signups',
    title: 'Raise my sign-ups',
    lines: ['Find what holds sign-ups back.', 'Try one clear change and measure it.'],
    commands: ['page.change_by_asking'],
    ready_sentence: 'Help me raise my sign-ups.',
    tools: ['convert_and_flow', 'google_tag_manager'],
    ways: [
      {
        id: 'improve_page_words',
        title: 'Improve my page words',
        lines: ['Ask for clearer words on the page.', 'Keep the rest of the page as it is.'],
        commands: ['page.change_by_asking'],
        ready_sentence: 'Improve the words on my page to raise my sign-ups.',
        tools: ['model', 'convert_and_flow'],
      },
      {
        id: 'test_new_version',
        title: 'Test a new version',
        lines: ['Make one changed version of a page.', 'Record the test before visitors arrive.'],
        commands: ['page.build_version_b', 'test.register'],
        ready_sentence: 'Make a new version of my page and set up a test.',
        tools: ['convert_and_flow', 'model'],
        requires_tool: 'convert_and_flow',
      },
      {
        id: 'tighten_form',
        title: 'Tighten my form',
        lines: ["Check the form's labels and fields.", 'Ask for the fewest fields that work.'],
        commands: ['form.prerequisites'],
        ready_sentence: 'Check my form and tell me how to make it easier to finish.',
        tools: ['convert_and_flow'],
      },
    ],
  },
  {
    id: 'see_what_worked',
    title: 'See what worked',
    lines: ['Read the numbers from the last period.', 'See which page and ads did best.'],
    commands: ['report.send', 'split.read_numbers'],
    ready_sentence: 'Show me what worked.',
    tools: ['convert_and_flow'],
    requires_tool: 'convert_and_flow',
    ways: [
      {
        id: 'test_numbers',
        title: 'From my running test',
        lines: ["Read both versions' visits and sign-ups.", 'No number is guessed.'],
        commands: ['split.read_numbers'],
        ready_sentence: 'Show me the numbers from my running test.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
      {
        id: 'ad_delivery',
        title: 'From my ads',
        lines: ['Read delivery numbers per ad.', 'Say when they were last reconciled.'],
        commands: ['ads.read_delivery'],
        ready_sentence: 'Show me which ads delivered.',
        tools: ['ad_accounts', 'convert_and_flow'],
        requires_tool: 'ad_accounts',
      },
      {
        id: 'period_report',
        title: 'As a report',
        lines: ['Send one report for a fixed period.', 'Read it here when it is ready.'],
        commands: ['report.send'],
        ready_sentence: 'Send me a report on what worked.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
    ],
  },
  {
    id: 'match_page_to_ad',
    title: 'Match a page to an ad',
    lines: ["Compare an ad's words with a page.", 'Make the page repeat the promise.'],
    commands: ['page.build'],
    ready_sentence: 'Match a page to one of my ads.',
    tools: ['ad_accounts', 'model'],
    requires_tool: 'ad_accounts',
    ways: [
      {
        id: 'match_to_ad',
        title: 'Match a page to an ad',
        lines: ['Pick the ad to repeat.', 'The page keeps its promise word for word.'],
        commands: ['page.build'],
        ready_sentence: 'Match a page to one of my ads.',
        tools: ['ad_accounts', 'model'],
        requires_tool: 'ad_accounts',
      },
      {
        id: 'scan_reference_page',
        title: 'Use a page I like as a guide',
        lines: ['Read its section order only.', 'Nothing is copied from it.'],
        commands: ['offer.scan_page', 'page.build'],
        ready_sentence: 'Use this page as a guide: ',
        tools: ['model'],
      },
    ],
  },
];

const PAGE_TWO: readonly Starter[] = [
  {
    id: 'write_my_ads',
    title: 'Write my ads',
    lines: ['Shape ad ideas from the offer.', 'Write the words in your brand voice.'],
    commands: ['ads.propose', 'ads.write'],
    ready_sentence: 'Write ads for my campaign.',
    tools: ['ad_accounts', 'model'],
    requires_tool: 'ad_accounts',
    ways: [
      {
        id: 'ad_ideas',
        title: 'Give me ad ideas',
        lines: ['Propose angles for the offer.', 'Choose one before words are written.'],
        commands: ['ads.propose'],
        ready_sentence: 'Give me ad ideas for my campaign.',
        tools: ['ad_accounts', 'model'],
        requires_tool: 'ad_accounts',
      },
      {
        id: 'ad_words',
        title: 'Write the ad words',
        lines: ['Write the words for one chosen ad.', 'Use the approved offer wording.'],
        commands: ['ads.write'],
        ready_sentence: 'Write the words for my ads.',
        tools: ['ad_accounts', 'model'],
        requires_tool: 'ad_accounts',
      },
    ],
  },
  {
    id: 'make_picture',
    title: 'Make a picture',
    lines: ['Order a picture for a page or ad.', 'It waits for your yes before it is paid for.'],
    commands: ['picture.make'],
    ready_sentence: 'Make a picture for my page.',
    tools: ['media_tools', 'model'],
    requires_tool: 'media_tools',
    ways: [
      {
        id: 'new_picture',
        title: 'Make a new picture',
        lines: ['Describe the picture you want.', 'A paid order waits for your yes.'],
        commands: ['picture.make'],
        ready_sentence: 'Make a new picture for my page.',
        tools: ['media_tools', 'model'],
        requires_tool: 'media_tools',
      },
      {
        id: 'save_picture',
        title: 'Save a picture I have',
        lines: ["Keep it in this company's library.", 'Use it again on a page.'],
        commands: ['picture.store'],
        ready_sentence: 'Save this picture to my library.',
        tools: ['media_tools'],
        requires_tool: 'media_tools',
      },
    ],
  },
  {
    id: 'set_up_followups',
    title: 'Set up follow-ups',
    lines: ['Draft a follow-up for new leads.', 'It sends only after you say yes.'],
    commands: ['follow_up.write', 'follow_up.draft'],
    ready_sentence: 'Set up a follow-up for my leads.',
    tools: ['convert_and_flow', 'model'],
    ways: [
      {
        id: 'write_followup',
        title: 'Write a follow-up',
        lines: ['Write the words that help a lead act.', 'Keep it short and honest.'],
        commands: ['follow_up.write'],
        ready_sentence: 'Write a follow-up for my leads.',
        tools: ['model'],
      },
      {
        id: 'draft_followup',
        title: 'Draft a follow-up to check',
        lines: ['Prepare one follow-up for review.', 'Nothing goes out without your yes.'],
        commands: ['follow_up.draft'],
        ready_sentence: 'Draft a follow-up for me to check.',
        tools: ['model', 'convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
    ],
  },
  {
    id: 'plan_my_offer',
    title: 'Plan my offer',
    lines: ['Put the offer and audiences on file.', 'See what the page should promise.'],
    commands: ['offer.read_profile'],
    ready_sentence: 'Read my offer and put it on file.',
    tools: ['model', 'convert_and_flow'],
    ways: [
      {
        id: 'read_offer',
        title: 'Read my offer',
        lines: ['Summarise the offer you can find.', 'Keep every fact with its source.'],
        commands: ['offer.read_profile'],
        ready_sentence: 'Read my offer and tell me what is on file.',
        tools: ['model'],
      },
      {
        id: 'scan_offer_page',
        title: 'Scan my page',
        lines: ['Find the offer facts on my site.', 'Ask me to confirm what it finds.'],
        commands: ['offer.scan_page'],
        ready_sentence: 'Scan my page for my offer and audiences.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
    ],
  },
  {
    id: 'check_my_tracking',
    title: 'Check my tracking',
    lines: ['Read the tags and records on file.', 'See what is ready and what is missing.'],
    commands: ['records.read'],
    ready_sentence: 'Check my tracking setup.',
    tools: ['google_tag_manager', 'convert_and_flow'],
    requires_tool: 'google_tag_manager',
    ways: [
      {
        id: 'read_records',
        title: 'Read my tracking records',
        lines: ['Show every stored record once.', 'Name anything missing.'],
        commands: ['records.read'],
        ready_sentence: 'Read my tracking records and tell me what is missing.',
        tools: ['google_tag_manager'],
        requires_tool: 'google_tag_manager',
      },
      {
        id: 'check_form_fields',
        title: 'Check my form fields',
        lines: ['See whether the form can be built.', 'Name what it still needs.'],
        commands: ['form.prerequisites'],
        ready_sentence: 'Check my form prerequisites.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
    ],
  },
  {
    id: 'send_me_a_report',
    title: 'Send me a report',
    lines: ['Pick a fixed period and send it.', 'Every number names its source.'],
    commands: ['report.send'],
    ready_sentence: 'Send me a report on how my funnel is doing.',
    tools: ['convert_and_flow'],
    requires_tool: 'convert_and_flow',
    ways: [
      {
        id: 'send_report',
        title: 'Send a report now',
        lines: ['One report for a fixed period.', 'Read it here when it arrives.'],
        commands: ['report.send'],
        ready_sentence: 'Send me a report on how my funnel is doing.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
      {
        id: 'read_test_numbers',
        title: 'Read test numbers first',
        lines: ["Show the running test's visits and sign-ups.", 'Decide what to do next.'],
        commands: ['split.read_numbers'],
        ready_sentence: 'Read the numbers from my running test first.',
        tools: ['convert_and_flow'],
        requires_tool: 'convert_and_flow',
      },
    ],
  },
];

export const STARTER_PAGES: readonly (readonly Starter[])[] = [PAGE_ONE, PAGE_TWO];
export const ALL_STARTERS: readonly Starter[] = [...PAGE_ONE, ...PAGE_TWO];

export function startersOnPage(page: number): readonly Starter[] {
  const safe = Number.isFinite(page) ? Math.max(0, Math.min(STARTER_PAGES.length - 1, Math.floor(page))) : 0;
  return STARTER_PAGES[safe];
}

export function findStarter(id: string | null | undefined): Starter | null {
  if (!id) return null;
  return ALL_STARTERS.find((starter) => starter.id === id) ?? null;
}

export function findWay(starter: Starter | null, wayId: string | null | undefined): WayToStart | null {
  if (!starter || !wayId) return null;
  return starter.ways.find((way) => way.id === wayId) ?? null;
}

export function starterBlocked(starter: Starter, linkedTools: LinkedTools = {}): boolean {
  return Boolean(starter.requires_tool && linkedTools[starter.requires_tool] !== true);
}

export function wayBlocked(way: WayToStart, linkedTools: LinkedTools = {}): boolean {
  return Boolean(way.requires_tool && linkedTools[way.requires_tool] !== true);
}

export function linkedToolKinds(linkedTools: LinkedTools = {}): ToolKind[] {
  return LINKED_TOOL_ORDER.filter((kind) => linkedTools[kind] === true);
}

// ---------------------------------------------------------------------------
// Home state: starters, ways, the ready sentence and the removable tag.
// ---------------------------------------------------------------------------

export type HomeState = {
  text: string;
  ready_applied: boolean;
  selected_starter_id: string | null;
  selected_way_id: string | null;
  ad_name: string | null;
  ad_id: string | null;
  ad_picker_open: boolean;
  page: number;
  strip_dismissed: boolean;
};

export type HomeAction =
  | { type: 'select_starter'; id: string }
  | { type: 'select_way'; id: string }
  | { type: 'edit_text'; text: string }
  | { type: 'back' }
  | { type: 'remove_tag' }
  | { type: 'next_page' }
  | { type: 'prev_page' }
  | { type: 'dismiss_strip' }
  | { type: 'close_ad_picker' }
  | { type: 'pick_ad'; name: string; ad_id?: string }
  | { type: 'remove_ad' };

export function initialHomeState(initial: Partial<HomeState> = {}): HomeState {
  return {
    text: '',
    ready_applied: false,
    selected_starter_id: null,
    selected_way_id: null,
    ad_name: null,
    ad_id: null,
    ad_picker_open: false,
    page: 0,
    strip_dismissed: false,
    ...initial,
  };
}

function clearSelection(state: HomeState): HomeState {
  // Removing the tag or pressing back clears only an untouched ready sentence.
  // Words the owner typed stay exactly as they are.
  return {
    ...state,
    text: state.ready_applied ? '' : state.text,
    ready_applied: false,
    selected_starter_id: null,
    selected_way_id: null,
    ad_name: null,
    ad_id: null,
    ad_picker_open: false,
  };
}

// Words the owner typed are never replaced by a ready sentence.
function withReady(state: HomeState, sentence: string): Pick<HomeState, 'text' | 'ready_applied'> {
  return state.ready_applied || state.text.trim() === ''
    ? { text: sentence, ready_applied: true }
    : { text: state.text, ready_applied: false };
}

function adSentence(way: WayToStart | null, name: string): string {
  const template = way?.ad_ready_sentence ?? 'Make a page from my ad "{ad}".';
  return template.replace('{ad}', name);
}

export function homeReducer(state: HomeState, action: HomeAction): HomeState {
  switch (action.type) {
    case 'select_starter': {
      const starter = findStarter(action.id);
      if (!starter) return state;
      return {
        ...state,
        ...withReady(state, starter.ready_sentence),
        selected_starter_id: starter.id,
        selected_way_id: null,
        ad_name: null,
        ad_id: null,
        ad_picker_open: false,
      };
    }
    case 'select_way': {
      const starter = findStarter(state.selected_starter_id);
      const way = findWay(starter, action.id);
      if (!way) return state;
      return {
        ...state,
        ...withReady(state, way.ready_sentence),
        selected_way_id: way.id,
        ad_name: null,
        ad_id: null,
        ad_picker_open: way.opens_ad_picker === true,
      };
    }
    case 'edit_text':
      return { ...state, text: action.text, ready_applied: false };
    case 'back':
    case 'remove_tag':
      return clearSelection(state);
    case 'next_page':
      return { ...state, page: Math.min(STARTER_PAGES.length - 1, state.page + 1) };
    case 'prev_page':
      return { ...state, page: Math.max(0, state.page - 1) };
    case 'dismiss_strip':
      return { ...state, strip_dismissed: true };
    case 'close_ad_picker':
      return { ...state, ad_picker_open: false };
    case 'pick_ad': {
      const name = action.name.trim();
      if (!name) return { ...state, ad_picker_open: false };
      const way = findWay(findStarter(state.selected_starter_id), state.selected_way_id);
      return {
        ...state,
        ...withReady(state, adSentence(way, name)),
        ad_name: name,
        ad_id: action.ad_id ?? null,
        ad_picker_open: false,
      };
    }
    case 'remove_ad': {
      const starter = findStarter(state.selected_starter_id);
      const way = findWay(starter, state.selected_way_id);
      return {
        ...state,
        text: way && state.ready_applied ? way.ready_sentence : state.text,
        ad_name: null,
        ad_id: null,
      };
    }
    default:
      return state;
  }
}

export function selectedStarter(state: HomeState): Starter | null {
  return findStarter(state.selected_starter_id);
}

export function selectedWay(state: HomeState): WayToStart | null {
  return findWay(selectedStarter(state), state.selected_way_id);
}

// ---------------------------------------------------------------------------
// Chips: the stored working mode and the company's own model connections.
// ---------------------------------------------------------------------------

export type PhaseOneCommand = {
  action: string;
  inputs: Record<string, unknown>;
  run_id?: string;
};

export function modeLabel(mode: WorkingMode | string | null | undefined): string {
  return mode === 'drive_it_myself' ? MODE_LABELS.drive_it_myself : MODE_LABELS.do_it_for_me;
}

export function normalizeMode(value: unknown): WorkingMode {
  return value === 'drive_it_myself' ? 'drive_it_myself' : 'do_it_for_me';
}

// The mode chip changes the stored way of working only through phase one's
// campaign.set_mode command (actions.json). F74 never writes the mode itself.
export function modeCommand(mode: WorkingMode, runId?: string | null): PhaseOneCommand {
  const command: PhaseOneCommand = { action: MODE_COMMAND, inputs: { working_mode: mode } };
  if (runId) command.run_id = runId;
  return command;
}

export function refusalMessage(answer: unknown): string | null {
  if (!answer || typeof answer !== 'object') return null;
  const record = answer as Record<string, unknown>;
  if (record.ok === false) {
    return typeof record.message === 'string' && record.message.length > 0
      ? record.message
      : 'That did not work.';
  }
  if (record.state === 'refused' || record.state === 'failed') {
    return typeof record.message === 'string' && record.message.length > 0
      ? record.message
      : 'That did not work.';
  }
  return null;
}

export type ModeChangeDeps = {
  working_mode: WorkingMode;
  campaign_run_id?: string | null;
  run_command?: (command: PhaseOneCommand) => Promise<unknown> | unknown;
};

export type ModeChangeResult = {
  ok: boolean;
  message: string | null;
  command: PhaseOneCommand | null;
};

export async function requestModeChange(
  next: WorkingMode,
  deps: ModeChangeDeps,
): Promise<ModeChangeResult> {
  if (next === deps.working_mode) return { ok: true, message: null, command: null };
  if (!deps.run_command) {
    return { ok: false, message: 'Switching ways of working needs the campaign.', command: null };
  }
  const command = modeCommand(next, deps.campaign_run_id);
  try {
    const answer = await deps.run_command(command);
    const refused = refusalMessage(answer);
    return { ok: refused === null, message: refused, command };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error && error.message ? error.message : 'That did not change.',
      command,
    };
  }
}

export type ModelChoiceView = {
  connection_id: string;
  connection_name: string;
  kind_label: string;
  healthy: boolean;
  chosen: boolean;
};

export function modelChoices(connections: readonly ModelConnection[] = []): ModelChoiceView[] {
  return connections.map((connection) => ({
    connection_id: connection.connection_id,
    connection_name: connection.connection_name,
    kind_label: connection.kind === '9router_style' ? '9Router-style connection' : 'Provider connection',
    healthy: connection.healthy,
    chosen: connection.chosen,
  }));
}

export function modelChipLabel(connections: readonly ModelConnection[] = []): string {
  if (connections.length === 0) return NO_MODEL_LINKED;
  const chosen = connections.find((connection) => connection.chosen);
  return chosen ? chosen.connection_name : CHOOSE_MODEL;
}

// ---------------------------------------------------------------------------
// Sending from the big box: create one chat, store and forward, open it.
// ---------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HomeSendDeps = {
  createChat: (input: { first_message: string }) => Promise<{ chat_id: string }>;
  sendMessage: (input: {
    chat_id: string;
    text: string;
    page_ref: string | null;
    request_key: string;
  }) => Promise<void>;
  navigate: (href: string) => void;
};

export type SendMessageInput = {
  chat_id: string | null;
  text: string;
  page_ref?: string | null;
  request_key: string;
  ad_id?: string | null;
};

export type SendOutcome =
  | { ok: true; chat_id: string; href: string }
  | { ok: false; message: string; chat_id: string | null };

export function chatHref(chatId: string): string {
  return `/c/${encodeURIComponent(chatId)}`;
}

export function newRequestKey(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoLike && typeof cryptoLike.randomUUID === 'function') {
    return `home_${cryptoLike.randomUUID()}`;
  }
  return `home_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const data = (await response.json()) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function responseMessage(data: Record<string, unknown> | null, fallback: string): string {
  return data && typeof data.message === 'string' && data.message.length > 0 ? data.message : fallback;
}

// The two routes F74 calls: F73's chats route makes the one chat (named from
// the first message), and F75's message route stores the turn and queues its
// job before forwarding it. F74 never forwards to an agent directly.
// The caller passes apiFetch (F96 fix 3): it sets credentials and the framed
// session header.
export function makeHomeSendClient(
  fetchImpl: FetchLike,
): Pick<HomeSendDeps, 'createChat' | 'sendMessage'> {
  return {
    async createChat({ first_message }) {
      const response = await fetchImpl(CHATS_ROUTE, {
        method: 'POST',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ first_message }),
      });
      const data = await readJsonObject(response);
      if (!response.ok || data?.ok !== true) {
        throw new Error(responseMessage(data, 'The chat could not be started.'));
      }
      const chat = data.chat;
      const chatId =
        chat && typeof chat === 'object' && !Array.isArray(chat)
          ? (chat as Record<string, unknown>).chat_id
          : null;
      if (typeof chatId !== 'string' || !ID_PATTERN.test(chatId)) {
        throw new Error('The chat could not be started.');
      }
      return { chat_id: chatId };
    },

    async sendMessage(input) {
      const response = await fetchImpl(MESSAGE_ROUTE, {
        method: 'POST',
        cache: 'no-store',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
      const data = await readJsonObject(response);
      if (!response.ok || data?.ok === false) {
        throw new Error(responseMessage(data, 'The message could not be sent.'));
      }
    },
  };
}

export async function sendHomeMessage(
  input: SendMessageInput,
  deps: HomeSendDeps,
): Promise<SendOutcome> {
  const text = typeof input.text === 'string' ? input.text : '';
  if (text.trim().length === 0) {
    return { ok: false, message: 'Type a message first.', chat_id: input.chat_id };
  }
  let chatId = input.chat_id;
  try {
    if (!chatId) {
      const chat = await deps.createChat({ first_message: text });
      if (!chat || typeof chat.chat_id !== 'string' || !ID_PATTERN.test(chat.chat_id)) {
        return { ok: false, message: 'The chat could not be started.', chat_id: null };
      }
      chatId = chat.chat_id;
    }
    await deps.sendMessage({
      chat_id: chatId,
      text: input.ad_id ? messageWithAdReferences(text, [{ ad_id: input.ad_id }]) : text,
      page_ref: input.page_ref ?? null,
      request_key: input.request_key,
    });
    const href = chatHref(chatId);
    deps.navigate(href);
    return { ok: true, chat_id: chatId, href };
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error && error.message ? error.message : 'The message could not be sent.',
      chat_id: chatId,
    };
  }
}

export type SimpleStorage = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
};

// shortcut: dismissed tip lives in localStorage until F91 writes screen_prefs.dismissed_tips; move it there then.
export function readStripDismissed(storage?: SimpleStorage | null): boolean {
  try {
    return storage?.getItem(LINK_TOOLS_STRIP_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeStripDismissed(storage?: SimpleStorage | null): void {
  try {
    storage?.setItem(LINK_TOOLS_STRIP_KEY, '1');
  } catch {
    // A framed page may block storage; the tip stays dismissed for this visit.
  }
}

export function safeWindowStorage(): SimpleStorage | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    return null;
  }
  return null;
}
