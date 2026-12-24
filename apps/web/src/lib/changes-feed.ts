// The stored feed behind the changes bar (F79). Server only.
//
// The list comes from the engine's page revisions: each revision's stored
// history note (page_history: time, maker, words) or, for a page the agent
// built, which has no note, its page card in this chat's events; and from the
// stored quizzes, registered tests and pictures of the same campaigns. The mark
// of the last accept or discard is kept on the chat, one for the whole company,
// and an undo is one page.undo command to the engine.

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { ApprovalsError, decideApproval, type ApprovalsDeps } from './approvals';
import {
  ChangesError,
  changeMakerSchema,
  changeMarkerSchema,
  experimentHref,
  pageChangeHref,
  pictureHref,
  quizHref,
  splitPageId,
  utcSeconds,
  type ApprovalDecider,
  type ChangeRecord,
  type ChangesFeed,
} from './changes';
import { objectRefSchema, idSchema, lineSchema, timeSchema } from './contract/common';
import { callEngine } from './engine';
import { readEngineRecords } from './engine-records';
import { readAllRows } from './engine-store';
import { StoreRefusal, type StoreSession } from './store';
import type { ThreadDeps } from './thread';

const revisionSchema = z.number().int().min(1);

const noteSchema = z.object({
  run_id: idSchema,
  body: z.object({
    page_key: idSchema,
    version: z.enum(['A', 'B']),
    revision: revisionSchema,
    at: timeSchema,
    by: changeMakerSchema,
    change_kind: z.string(),
    description: lineSchema,
  }),
});

const pageCardSchema = z.object({
  event_type: z.literal('card'),
  run_id: idSchema,
  occurred_at: timeSchema,
  title: lineSchema,
  record: z.object({ kind: z.literal('page'), id: idSchema, revision: revisionSchema }),
});

const pageRecordSchema = z.object({
  workspace_id: idSchema,
  location_id: idSchema,
  run_id: idSchema,
  record_id: idSchema,
  revision: revisionSchema,
});

// The engine's other things made in a campaign, each with the time it was made.
const quizRecordSchema = z.object({
  run_id: idSchema,
  record_id: idSchema,
  body: z.object({
    title: lineSchema,
    built_at: timeSchema,
    page_revision: z.object({ record_id: idSchema }),
  }),
});

const testPlanSchema = z.object({
  run_id: idSchema,
  record_id: idSchema,
  body: z.object({ experiment_id: idSchema, page_key: idSchema, frozen_at: timeSchema }),
});

const pictureRecordSchema = z.object({
  run_id: idSchema,
  record_id: idSchema,
  body: z.object({
    picture: z.object({ media_id: idSchema }).nullable(), // null: the upload was never verified, so there is no picture
    media: z.object({ name: z.string().nullish() }).nullish(),
    stored_at: timeSchema,
  }),
});

const approvalRowSchema = z.object({
  approval_id: idSchema,
  status: z.string(),
  request: z.object({ kind: z.string(), object: objectRefSchema }),
});

// Of one chat: the mark, the revisions this bar's own undos make, and, for each
// one the engine could not make at once, the heavy job that makes it and the
// lines that went with it. An undo writes a new page revision, which must not
// come back as a new change.
const undoJobSchema = z.object({ job_id: idSchema, change_ids: z.array(idSchema) });
const markSchema = z.object({
  marker: changeMarkerSchema.nullable().default(null),
  undone: z.array(idSchema).default([]),
  jobs: z.record(z.string(), undoJobSchema).default({}),
});
type Mark = z.infer<typeof markSchema>;
type Marks = Record<string, Mark>; // by chat id, for the whole company: two chats can work on one campaign
const NO_MARK: Mark = { marker: null, undone: [], jobs: {} };

const jobRowSchema = z.object({ id: idSchema, state: z.string() });
const JOB_OVER = ['done', 'failed', 'stopped'];

const changeId = (page: string, revision: number): string => `${page}:r${revision}`;

// Whether another chat of the company already accepted, discarded or undid this change.
function settledElsewhere(marks: Marks, chatId: string, change: ChangeRecord): boolean {
  return Object.entries(marks).some(([id, { marker }]) => {
    if (id === chatId || !marker || marker.put_back_change_ids?.includes(change.change_id)) return false;
    return (marker.item_seqs?.[change.item_id] ?? 0) >= change.seq || marker.cleared_change_ids.includes(change.change_id);
  });
}

// The remembered revisions an undo really wrote. A queued undo can be refused
// later, and then another change takes the number it was going to have.
function ownUndos(marks: Marks, notes: readonly unknown[]): Set<string> {
  const remembered = new Set(Object.values(marks).flatMap((mark) => mark.undone));
  return new Set(
    notes.flatMap((raw) => {
      const { run_id, body } = noteSchema.parse(raw);
      const id = changeId(`${run_id}:${body.page_key}:${body.version}`, body.revision);
      return body.change_kind === 'restore' && remembered.has(id) ? [id] : [];
    }),
  );
}

// Takes the finished undo jobs off the mark. One that wrote no restore did not
// put its page back, so its lines are listed again.
function settle(mark: Mark, chatId: string, over: Mark['jobs'], restored: ReadonlySet<string>): Mark {
  const jobs = { ...mark.jobs };
  const failed: string[] = [];
  const putBack = new Set(mark.marker?.put_back_change_ids ?? []);
  for (const [made, job] of Object.entries(over)) {
    if (jobs[made]?.job_id !== job.job_id) continue; // a newer undo took its place and holds its lines
    delete jobs[made];
    if (restored.has(made)) continue;
    failed.push(made);
    job.change_ids.forEach((id) => putBack.add(id));
  }
  if (failed.length === 0) return { ...mark, jobs };
  const marker = mark.marker ?? {
    chat_id: chatId,
    through_seq: 0,
    cleared_change_ids: [],
    at: utcSeconds(new Date()),
    action: 'undo_line' as const,
    request_key: null,
  };
  return {
    marker: { ...marker, put_back_change_ids: [...putBack] },
    undone: mark.undone.filter((id) => !failed.includes(id)),
    jobs,
  };
}

// The bar's yes or no, made by F107's one decision: it refuses a request that ran
// out, sets the approved action going, wakes the turn that asked and stores the event.
export function decideThroughApprovals(
  getDeps: () => Pick<ApprovalsDeps, 'store' | 'runApprovedAction' | 'approvalEvents'> | null,
): ApprovalDecider {
  return async (session, input) => {
    const deps = getDeps();
    if (!deps) throw new ChangesError('approval_unavailable', 503, 'Approvals are not available right now.');
    try {
      const { approval } = await decideApproval({
        store: deps.store,
        companyId: session.companyId,
        approvalId: input.approval_id,
        decision: input.decision,
        actor: { kind: session.role, id: session.userId },
        decidedIn: 'app',
        now: new Date(input.decided_at),
        runApprovedAction: deps.runApprovedAction,
        events: deps.approvalEvents,
      });
      return approval;
    } catch (error) {
      if (!(error instanceof ApprovalsError)) throw error;
      const { code } = error;
      const same = code === 'approval_expired' || code === 'action_failed' || code === 'owner_only';
      throw new ChangesError(same ? code : 'approval_unavailable', error.status, error.message);
    }
  };
}

export function engineChangesFeed(client: SupabaseClient, thread: Pick<ThreadDeps, 'store' | 'events'>): ChangesFeed {
  async function readMarks(session: StoreSession): Promise<Marks> {
    const { data, error } = await readAllRows((from, to) =>
      client
        .from('chats')
        .select('id, change_mark')
        .eq('company_id', session.companyId)
        .order('id', { ascending: true })
        .range(from, to),
    );
    if (error) throw new Error('the change marks could not be read');
    return Object.fromEntries(
      (data as { id: string; change_mark?: unknown }[]).map((row) => [row.id, markSchema.parse(row.change_mark ?? {})]),
    );
  }

  // shortcut: read then write, so two marks on one chat in the same instant keep only one; use a database function if that is ever seen.
  async function saveMark(session: StoreSession, chatId: string, change: (mark: Mark) => Mark): Promise<Mark> {
    const mark = change((await readMarks(session))[chatId] ?? NO_MARK);
    const { data, error } = await client
      .from('chats')
      .update({ change_mark: mark })
      .eq('company_id', session.companyId)
      .eq('id', chatId)
      .select('id')
      .maybeSingle();
    if (error || !data) throw new Error('the change mark could not be saved');
    return mark;
  }

  // By chat, the undo jobs that are not open any more; one whose row is gone is over too.
  async function overUndos(session: StoreSession, marks: Marks): Promise<Record<string, Mark['jobs']>> {
    const ids = Object.values(marks).flatMap((mark) => Object.values(mark.jobs).map((job) => job.job_id));
    if (ids.length === 0) return {};
    const { data, error } = await client
      .from('jobs')
      .select('id, state')
      .eq('company_id', session.companyId)
      .in('id', ids);
    if (error) throw new Error('the undo jobs could not be read');
    const open = z.array(jobRowSchema).parse(data ?? []).filter((job) => !JOB_OVER.includes(job.state));
    return Object.fromEntries(
      Object.entries(marks).map(([chatId, mark]) => [
        chatId,
        Object.fromEntries(Object.entries(mark.jobs).filter(([, job]) => !open.some((row) => row.id === job.job_id))),
      ]),
    );
  }

  function refuseSupport(session: StoreSession): void {
    if (session.role === 'support') throw new StoreRefusal('support sessions are read-only for changes', 'chat');
  }

  return {
    async listChanges(session, chatId) {
      const { companyId } = session;
      const [links, events] = await Promise.all([
        thread.store.listLinks(chatId, companyId),
        thread.events ? thread.events.listEvents(companyId, chatId) : [],
      ]);
      const cards = events.flatMap((event) => pageCardSchema.safeParse(event).data ?? []);
      const runs = new Set([...links, ...cards].map((item) => item.run_id));
      if (runs.size === 0) return [];

      const marks = await readMarks(session);
      // Jobs are read before the notes: a job seen as over has already written its revision.
      const over = await overUndos(session, marks);
      const [notes, quizzes, tests, pictures, approvals] = await Promise.all([
        readEngineRecords(session, ['page_history']),
        readEngineRecords(session, ['quiz']),
        readEngineRecords(session, ['experiment_plan']),
        readEngineRecords(session, ['media_upload']),
        client.from('approvals').select('approval_id, status, request').eq('company_id', companyId).in('run_id', [...runs]),
      ]);
      if (approvals.error) throw new Error('approvals could not be read');
      const asks = z.array(approvalRowSchema).parse(approvals.data ?? []);
      // The request that takes this object live: publishing one page revision takes every change up to it live.
      function liveAsk(kind: 'publish' | 'traffic_routing', object: string, revision: number): string | null {
        const found = asks.filter(
          ({ request }) =>
            request.kind === kind &&
            request.object.kind === (kind === 'publish' ? 'page' : 'experiment') &&
            request.object.id === object &&
            (request.object.revision ?? revision) >= revision,
        );
        // A yes already given wins: a later request must not bring its changes back.
        const by = (status: string) => found.find((ask) => ask.status === status);
        return (by('approved') ?? by('pending') ?? found[0])?.approval_id ?? null;
      }

      const changes = new Map<string, ChangeRecord>();
      const undone = ownUndos(marks, notes);
      for (const [id, jobs] of Object.entries(over)) {
        if (Object.keys(jobs).length > 0) marks[id] = await saveMark(session, id, (kept) => settle(kept, id, jobs, undone));
      }
      function put(change: Omit<ChangeRecord, 'company_id' | 'chat_id'>) {
        const record = { ...change, company_id: companyId, chat_id: chatId };
        if (!settledElsewhere(marks, chatId, record)) changes.set(record.change_id, record);
      }
      function add(page: string, revision: number, at: string, by: ChangeRecord['by'], what: string) {
        const id = changeId(page, revision);
        const parts = splitPageId(page);
        if (!parts || changes.has(id) || undone.has(id)) return;
        put({
          change_id: id,
          // Stored times are whole seconds, so the revision orders one page's changes inside a second.
          seq: Date.parse(at) + Math.min(revision, 999),
          at,
          by,
          item_kind: 'page',
          item_id: page,
          item_name: `${parts.page_key}, version ${parts.version}`,
          what,
          href: pageChangeHref(page, revision),
          page,
          revision,
          undo_point: revision > 1 ? revision - 1 : null,
          approval_id: liveAsk('publish', page, revision),
        });
      }
      // The agent's own: nothing but a page has revisions to go back to.
      function addMade(
        made: { run_id: string; record_id: string },
        at: string,
        change: Pick<ChangeRecord, 'item_kind' | 'item_id' | 'item_name' | 'what' | 'href' | 'approval_id'>,
      ) {
        if (!runs.has(made.run_id)) return;
        const seq = Date.parse(at);
        put({ change_id: made.record_id, seq, at, by: 'agent', page: null, revision: null, undo_point: null, ...change });
      }

      for (const raw of notes) {
        const { run_id, body } = noteSchema.parse(raw);
        if (runs.has(run_id)) {
          add(`${run_id}:${body.page_key}:${body.version}`, body.revision, body.at, body.by, body.description);
        }
      }
      // Every edit by the owner leaves a note, so a revision with only a card is the agent's.
      for (const card of cards) add(card.record.id, card.record.revision, card.occurred_at, 'agent', card.title);
      // A quiz is one line for its draft: every later change of it is a change of its page, listed above.
      for (const raw of quizzes) {
        const quiz = quizRecordSchema.parse(raw);
        addMade(quiz, quiz.body.built_at, {
          item_kind: 'quiz',
          item_id: quiz.record_id,
          item_name: quiz.body.title,
          what: 'Drafted the quiz',
          href: quizHref(quiz.record_id),
          approval_id: liveAsk('publish', quiz.body.page_revision.record_id, 1),
        });
      }
      for (const raw of tests) {
        const { body, ...plan } = testPlanSchema.parse(raw);
        addMade(plan, body.frozen_at, {
          item_kind: 'experiment',
          item_id: body.experiment_id,
          item_name: `Test on ${body.page_key}`,
          what: 'Set up the test',
          href: experimentHref(body.experiment_id),
          approval_id: liveAsk('traffic_routing', body.experiment_id, 1),
        });
      }
      for (const raw of pictures) {
        const { body, ...upload } = pictureRecordSchema.parse(raw);
        if (!body.picture) continue;
        addMade(upload, body.stored_at, {
          item_kind: 'picture',
          item_id: body.picture.media_id,
          item_name: lineSchema.safeParse(body.media?.name).data ?? 'Picture',
          what: 'Made the picture',
          href: pictureHref(chatId, body.picture.media_id),
          approval_id: null,
        });
      }
      return [...changes.values()];
    },

    async getMarker(session, chatId) {
      return ((await readMarks(session))[chatId] ?? NO_MARK).marker;
    },

    async saveMarker(session, marker) {
      refuseSupport(session);
      await saveMark(session, marker.chat_id, (mark) => ({ ...mark, marker }));
      return marker;
    },

    // What listChanges left on the mark is still open.
    async undoIsOpen(session, chatId) {
      return Object.keys(((await readMarks(session))[chatId] ?? NO_MARK).jobs).length > 0;
    },

    async queueUndo(session, command, changeIds) {
      refuseSupport(session);
      const page = command.target.id;
      const chatId = command.origin.ref.replace(/^studio:/, '');
      const marks = await readMarks(session);
      // Jobs are read before the page: a job seen as over has already written its revision.
      const over = await overUndos(session, marks);
      const [pages, bindings, notes] = await Promise.all([
        readEngineRecords(session, ['page_revision']),
        readEngineRecords(session, ['binding']),
        readEngineRecords(session, ['page_history']),
      ]);
      const stored = pages.find((record) => record.record_id === page);
      if (!stored) throw new ChangesError('change_not_found', 404, 'That page is not stored any more.');
      const current = pageRecordSchema.parse(stored);
      const next = changeId(page, current.revision + 1);
      if (Object.entries(marks).some(([id, mark]) => mark.jobs[next] && !over[id][next])) {
        throw new ChangesError('decision_conflict', 409, 'The earlier undo of this page is still being done. Try again when it is finished.');
      }
      // A newer revision is refused, unless it is this bar's own earlier undo or
      // a line somebody already undid, whose job then failed.
      const currentId = changeId(page, current.revision);
      const known =
        ownUndos(marks, notes).has(currentId) ||
        Object.values(marks).some(({ marker }) => marker?.cleared_change_ids.includes(currentId));
      if (current.revision !== command.inputs.revision && !known) {
        throw new ChangesError('decision_conflict', 409, 'The page has changed since you last saw it. Look at it again first.');
      }
      const accounts = bindings.filter((binding) => binding.location_id === current.location_id);
      const result = (await callEngine('command', {
        company_id: session.companyId,
        command: {
          schema_version: '1.0',
          client_id: session.companyId,
          workspace_id: current.workspace_id,
          location_id: current.location_id,
          run_id: current.run_id,
          command_id: `cmd_${randomUUID()}`,
          request_key: `cmd_${randomUUID()}`,
          source_channel: 'command_line',
          principal: { kind: 'owner', id: session.userId },
          binding_id: accounts.length === 1 ? accounts[0].binding_id : 'not-found', // the engine's own word for it
          action: command.action,
          target: command.target,
          expected_revision: current.revision,
          inputs: { ...command.inputs, revision: current.revision },
          approval_refs: [],
          origin: command.origin,
        },
      })) as { state?: unknown; message?: unknown; details?: { revision?: unknown; job_id?: unknown } } | null;
      // In the cloud the page check runs in a heavy job, so the usual answer is 'running'.
      if (result?.state !== 'done' && result?.state !== 'running') {
        const why = typeof result?.message === 'string' ? result.message : 'The page could not be put back right now.';
        throw new ChangesError('changes_unavailable', 409, why);
      }
      // A queued undo names no revision yet: it writes exactly the next one or is refused as stale.
      const running = result.state === 'running';
      const made = running ? next : changeId(page, revisionSchema.parse(result.details?.revision));
      const jobId = running ? idSchema.parse(result.details?.job_id) : null;
      await saveMark(session, chatId, (kept) => ({
        ...kept,
        undone: [...new Set([...kept.undone, made])],
        jobs: jobId
          ? {
              ...kept.jobs,
              // An earlier undo that failed unseen would have made the same revision: its lines stay with this one.
              [made]: { job_id: jobId, change_ids: [...new Set([...(kept.jobs[made]?.change_ids ?? []), ...changeIds])] },
            }
          : kept.jobs,
      }));
    },
  };
}
