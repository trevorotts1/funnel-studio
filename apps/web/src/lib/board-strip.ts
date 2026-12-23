// F113 — the board strip (S-BRD). A campaign's stages with the state of each,
// read from stored stage events, in the board's own words. It writes nothing.
//
// The rules mirror phase one's board writer (K01, funnel-board.ts in Command
// Center) for the same stored step events:
//   working            -> In Progress
//   checking           -> Review (K01's testing lane)
//   waiting_on_owner   -> Blocked "we need something from you"
//   failed             -> Blocked "we need something from you" when the event
//                         names an approval, else Blocked "our side"
//   done               -> Done when the result_ref can be opened, else In Progress
//   cancelled          -> open stage cards are archived, done cards stay
// A replayed event_id changes nothing, a stage card exists only once a valid
// event names it, and a cancelled campaign ignores later events. Out-of-order
// repair by time belongs to Command Center's read model (F55); the app strip
// follows the board's arrival order, which F105 delivers as stored seq order.

export type BoardStageKey = 'plan' | 'ads' | 'pictures' | 'pages' | 'follow-up';
export type BoardStageState = 'working' | 'checking' | 'waiting_on_owner' | 'failed' | 'done' | 'cancelled';
export type BoardLane = 'in_progress' | 'review' | 'blocked' | 'done';

export const BOARD_STAGES = [
  { key: 'plan', title: 'Plan' },
  { key: 'ads', title: 'Ads' },
  { key: 'pictures', title: 'Pictures' },
  { key: 'pages', title: 'Pages' },
  { key: 'follow-up', title: 'Follow-up and tracking' },
] as const;

export const BOARD_STAGE_STATES: readonly BoardStageState[] = [
  'working',
  'checking',
  'waiting_on_owner',
  'failed',
  'done',
  'cancelled',
];

export const BOARD_LANE_LABELS: Record<BoardLane, string> = {
  in_progress: 'In Progress',
  review: 'Review',
  blocked: 'Blocked',
  done: 'Done',
};

export const OWNER_BLOCK_LINE = 'we need something from you';
export const SYSTEM_BLOCK_LINE = 'our side';
export const BOARD_STRIP_UNCONNECTED_LINE = 'The board is not connected.';

export type BoardStripEvent = Record<string, unknown>;
export type ResultExists = (resultRef: string) => boolean;

export type BoardStripStage = {
  stage: BoardStageKey;
  title: string;
  state: BoardLane;
  label: string;
  detail: string | null;
  archived: boolean;
  stage_state: BoardStageState;
  event_id: string;
};

export type BoardStripDerivation = {
  stages: BoardStripStage[];
  cancelled: boolean;
};

export type BoardStripDeriveOptions = {
  campaign_run_id?: string;
  resultReachable?: ResultExists;
};

export type BoardStripModel = {
  campaign_run_id: string;
  stages: BoardStripStage[];
  cancelled: boolean;
  board_url: string | null;
  board_connected: boolean;
};

export type BoardStripModelOptions = {
  campaign_run_id: string;
  paired_board_url?: string | null;
  resultReachable?: ResultExists;
};

const HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?([/?#][^\s]*)?$/;
const WORKSPACE_PATH = /^(?![/~])(?!(.*\/)?\.\.(\/|$))[^\\:\r\n]{1,400}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

type StepFields = {
  event_type: string;
  event_id: string;
  run_id: string;
  stage: string;
  stage_state: string;
  approval_id: string;
  result_ref: string;
  seq: number | null;
};

// Reads one stored event whether it is phase one's flat step event, a raw
// stored row (event JSON in text), or F105's flattened LiveEvent (event JSON
// in body). Pieces of another shape return null.
function stepFields(raw: unknown): StepFields | null {
  if (!isRecord(raw)) return null;
  let body: Record<string, unknown> = {};
  if (isRecord(raw.body)) body = raw.body;
  else if (typeof raw.text === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw.text);
      if (isRecord(parsed)) body = parsed;
    } catch {
      // An unreadable stored text is not a step event.
    }
  } else if (isRecord(raw.text)) {
    body = raw.text;
  }
  const pick = (key: string): string => text(raw[key]) || text(body[key]);
  const kind = pick('kind');
  let eventType = text(body.event_type) || text(raw.event_type);
  if (!eventType && kind === 'step_event') eventType = 'step';
  if (eventType === 'step_event') eventType = 'step';
  const seqRaw = raw.seq ?? body.seq;
  const seqNumber = typeof seqRaw === 'number' ? seqRaw : typeof seqRaw === 'string' && seqRaw.trim() !== '' ? Number(seqRaw) : NaN;
  const seq = Number.isFinite(seqNumber) ? seqNumber : null;
  return {
    event_type: eventType,
    event_id: pick('event_id'),
    run_id: pick('run_id'),
    stage: pick('stage'),
    stage_state: pick('stage_state'),
    approval_id: pick('approval_id'),
    result_ref: pick('result_ref'),
    seq,
  };
}

function storedOrder(events: readonly unknown[]): StepFields[] {
  const parsed: Array<{ fields: StepFields; index: number }> = [];
  events.forEach((raw, index) => {
    const fields = stepFields(raw);
    if (fields) parsed.push({ fields, index });
  });
  if (parsed.length > 0 && parsed.every((item) => item.fields.seq !== null)) {
    parsed.sort((a, b) => (a.fields.seq as number) - (b.fields.seq as number) || a.index - b.index);
  }
  return parsed.map((item) => item.fields);
}

// K01's result rule: an https address, or a workspace path whose file exists
// and is not empty. The app cannot reach Command Center's workspace folder, so
// a well-formed workspace path counts as opened unless the host supplies a
// resultExists check.
export function resultRefReachable(ref: unknown, exists?: ResultExists): boolean {
  const value = text(ref);
  if (!value) return false;
  if (HTTPS_URL.test(value)) return true;
  if (!WORKSPACE_PATH.test(value)) return false;
  if (!exists) return true; // shortcut: format only; pass resultExists when the host can check the file.
  try {
    return exists(value) === true;
  } catch {
    return false;
  }
}

function laneFor(stageState: BoardStageState, approvalId: string, resultRef: string, exists?: ResultExists): {
  state: BoardLane;
  detail: string | null;
} {
  switch (stageState) {
    case 'working':
      return { state: 'in_progress', detail: null };
    case 'checking':
      return { state: 'review', detail: null };
    case 'waiting_on_owner':
      return { state: 'blocked', detail: OWNER_BLOCK_LINE };
    case 'failed':
      return { state: 'blocked', detail: approvalId ? OWNER_BLOCK_LINE : SYSTEM_BLOCK_LINE };
    case 'done':
      return resultRefReachable(resultRef, exists)
        ? { state: 'done', detail: null }
        : { state: 'in_progress', detail: null };
    default:
      return { state: 'in_progress', detail: null };
  }
}

export function deriveBoardStrip(
  events: readonly unknown[],
  options: BoardStripDeriveOptions = {},
): BoardStripDerivation {
  const wantedRun = text(options.campaign_run_id);
  const cards = new Map<BoardStageKey, BoardStripStage>();
  const seen = new Set<string>();
  let started = false;
  let cancelled = false;

  for (const fields of storedOrder(events)) {
    if (fields.event_type !== 'step') continue;
    if (!fields.event_id || !fields.run_id) continue;
    if (wantedRun && fields.run_id !== wantedRun) continue;
    const definition = BOARD_STAGES.find((stage) => stage.key === fields.stage);
    if (!definition) continue;
    if (!(BOARD_STAGE_STATES as readonly string[]).includes(fields.stage_state)) continue;
    if (seen.has(fields.event_id)) continue;
    seen.add(fields.event_id);

    // K01 ignores every event after the main card was archived by a cancel.
    if (cancelled) continue;

    if (fields.stage_state === 'cancelled') {
      // A cancel before any card exists archives nothing and starts nothing.
      if (started) {
        cancelled = true;
        for (const card of cards.values()) {
          if (card.state !== 'done') card.archived = true;
        }
      }
      continue;
    }

    started = true;
    const lane = laneFor(
      fields.stage_state as BoardStageState,
      fields.approval_id,
      fields.result_ref,
      options.resultReachable,
    );
    const existing = cards.get(definition.key);
    if (existing) {
      existing.state = lane.state;
      existing.label = BOARD_LANE_LABELS[lane.state];
      existing.detail = lane.detail;
      existing.stage_state = fields.stage_state as BoardStageState;
      existing.event_id = fields.event_id;
    } else {
      cards.set(definition.key, {
        stage: definition.key,
        title: definition.title,
        state: lane.state,
        label: BOARD_LANE_LABELS[lane.state],
        detail: lane.detail,
        archived: false,
        stage_state: fields.stage_state as BoardStageState,
        event_id: fields.event_id,
      });
    }
  }

  return {
    stages: BOARD_STAGES.flatMap((stage) => {
      const card = cards.get(stage.key);
      return card ? [card] : [];
    }),
    cancelled,
  };
}

// "Open on the board" leads to the paired Command Center. The board is the
// Kanban board at /tasks/all; a paired address that already names a page (for
// example /tasks/all or /funnel-studio) is kept as given. An unpaired, empty or
// non-https address gives null, so no link is shown.
export function boardUrlFor(pairedBoardUrl: unknown, campaignRunId: unknown): string | null {
  const base = text(pairedBoardUrl);
  const runId = text(campaignRunId);
  if (!base || !runId || !HTTPS_URL.test(base)) return null;
  let url: URL;
  try {
    url = new URL(base);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.pathname === '/' || url.pathname === '') url.pathname = '/tasks/all';
  url.searchParams.set('campaign', runId);
  return url.toString();
}

export function buildBoardStripModel(
  events: readonly unknown[],
  options: BoardStripModelOptions,
): BoardStripModel {
  const campaignRunId = text(options.campaign_run_id);
  const { stages, cancelled } = deriveBoardStrip(events, {
    campaign_run_id: campaignRunId,
    resultReachable: options.resultReachable,
  });
  const boardUrl = boardUrlFor(options.paired_board_url, campaignRunId);
  return {
    campaign_run_id: campaignRunId,
    stages,
    cancelled,
    board_url: boardUrl,
    board_connected: boardUrl !== null,
  };
}

// The query a screen hands F105's live feed: this campaign's step events only.
export function boardStripEventQuery(campaignRunId: string): { run_id: string; event_types: readonly ['step'] } {
  return { run_id: campaignRunId, event_types: ['step'] as const };
}
