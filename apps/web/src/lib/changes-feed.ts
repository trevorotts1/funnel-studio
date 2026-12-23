// The stored feed behind the changes bar (F79). Server only.
//
// The list comes from the engine's page revisions: each revision's stored
// history note (page_history: time, maker, words) or, for a page the agent
// built, which has no note, its page card in this chat's events. The mark of
// the last accept or discard is kept in the person's app preferences, and an
// undo is one page.undo command to the engine.

import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import {
  ChangesError,
  changeMakerSchema,
  changeMarkerSchema,
  pageChangeHref,
  splitPageId,
  utcSeconds,
  type ChangeRecord,
  type ChangesFeed,
} from './changes';
import { objectRefSchema, idSchema, lineSchema, timeSchema } from './contract/common';
import { callEngine } from './engine';
import { readEngineRecords } from './engine-records';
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

const approvalRowSchema = z.object({
  approval_id: idSchema,
  status: z.string(),
  request: z.object({ kind: z.string(), object: objectRefSchema }),
});

// By chat: the mark, the revisions this bar's own undos make, and, for each one
// the engine could not make at once, the heavy job that makes it and the lines
// that went with it. An undo writes a new page revision, which must not come
// back as a new change.
const undoJobSchema = z.object({ job_id: idSchema, change_ids: z.array(idSchema) });
const marksSchema = z.record(
  z.string(),
  z.object({
    marker: changeMarkerSchema.nullable(),
    undone: z.array(idSchema),
    jobs: z.record(z.string(), undoJobSchema).default({}),
  }),
);
type Marks = z.infer<typeof marksSchema>;
const NO_MARK: Marks[string] = { marker: null, undone: [], jobs: {} };

const jobRowSchema = z.object({ id: idSchema, state: z.string() });
const JOB_OVER = ['done', 'failed', 'stopped'];

const changeId = (page: string, revision: number): string => `${page}:r${revision}`;

// The remembered revisions an undo really wrote. A queued undo can be refused
// later, and then another change takes the number it was going to have.
function ownUndos(mark: Marks[string], notes: readonly unknown[]): Set<string> {
  const remembered = new Set(mark.undone);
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
function settle(mark: Marks[string], chatId: string, over: Marks[string]['jobs'], restored: ReadonlySet<string>): Marks[string] {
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

export function engineChangesFeed(client: SupabaseClient, thread: Pick<ThreadDeps, 'store' | 'events'>): ChangesFeed {
  async function readMarks(session: StoreSession): Promise<Marks> {
    const { data, error } = await client
      .from('screen_prefs')
      .select('change_marks')
      .eq('company_id', session.companyId)
      .eq('user_id', session.userId)
      .maybeSingle();
    if (error) throw new Error('the change marks could not be read');
    return marksSchema.parse((data as { change_marks?: unknown } | null)?.change_marks ?? {});
  }

  // shortcut: read then write, so two chats marked by one person in the same instant keep only one mark; use a database function if that is ever seen.
  async function saveMark(session: StoreSession, chatId: string, change: (mark: Marks[string]) => Marks[string]) {
    const marks = await readMarks(session);
    const { error } = await client.from('screen_prefs').upsert(
      {
        company_id: session.companyId,
        user_id: session.userId,
        change_marks: { ...marks, [chatId]: change(marks[chatId] ?? NO_MARK) },
      },
      { onConflict: 'company_id,user_id' },
    );
    if (error) throw new Error('the change mark could not be saved');
  }

  // The undo jobs that are not open any more; one whose row is gone is over too.
  async function overUndos(session: StoreSession, mark: Marks[string]): Promise<Marks[string]['jobs']> {
    const kept = Object.entries(mark.jobs);
    if (kept.length === 0) return {};
    const { data, error } = await client
      .from('jobs')
      .select('id, state')
      .eq('company_id', session.companyId)
      .in('id', kept.map(([, job]) => job.job_id));
    if (error) throw new Error('the undo jobs could not be read');
    const open = z.array(jobRowSchema).parse(data ?? []).filter((job) => !JOB_OVER.includes(job.state));
    return Object.fromEntries(kept.filter(([, job]) => !open.some((row) => row.id === job.job_id)));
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

      const mark = (await readMarks(session))[chatId] ?? NO_MARK;
      // Jobs are read before the notes: a job seen as over has already written its revision.
      const over = await overUndos(session, mark);
      const [notes, approvals] = await Promise.all([
        readEngineRecords(session, ['page_history']),
        client.from('approvals').select('approval_id, status, request').eq('company_id', companyId).in('run_id', [...runs]),
      ]);
      if (approvals.error) throw new Error('approvals could not be read');
      const publishAsks = z
        .array(approvalRowSchema)
        .parse(approvals.data ?? [])
        .filter(({ request }) => request.kind === 'publish' && request.object.kind === 'page');

      const changes = new Map<string, ChangeRecord>();
      const undone = ownUndos(mark, notes);
      if (Object.keys(over).length > 0) await saveMark(session, chatId, (kept) => settle(kept, chatId, over, undone));
      function add(page: string, revision: number, at: string, by: ChangeRecord['by'], what: string) {
        const id = changeId(page, revision);
        const parts = splitPageId(page);
        if (!parts || changes.has(id) || undone.has(id)) return;
        // Publishing one revision takes every change up to it live.
        const asks = publishAsks.filter(
          ({ request: { object } }) => object.id === page && (object.revision ?? revision) >= revision,
        );
        changes.set(id, {
          change_id: id,
          company_id: companyId,
          chat_id: chatId,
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
          approval_id: (asks.find((ask) => ask.status === 'pending') ?? asks[0])?.approval_id ?? null,
        });
      }

      for (const raw of notes) {
        const { run_id, body } = noteSchema.parse(raw);
        if (runs.has(run_id)) {
          add(`${run_id}:${body.page_key}:${body.version}`, body.revision, body.at, body.by, body.description);
        }
      }
      // Every edit by the owner leaves a note, so a revision with only a card is the agent's.
      for (const card of cards) add(card.record.id, card.record.revision, card.occurred_at, 'agent', card.title);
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
      const mark = (await readMarks(session))[chatId] ?? NO_MARK;
      // Jobs are read before the page: a job seen as over has already written its revision.
      const over = await overUndos(session, mark);
      const [pages, bindings, notes] = await Promise.all([
        readEngineRecords(session, ['page_revision']),
        readEngineRecords(session, ['binding']),
        readEngineRecords(session, ['page_history']),
      ]);
      const stored = pages.find((record) => record.record_id === page);
      if (!stored) throw new ChangesError('change_not_found', 404, 'That page is not stored any more.');
      const current = pageRecordSchema.parse(stored);
      const next = changeId(page, current.revision + 1);
      if (mark.jobs[next] && !over[next]) {
        throw new ChangesError('decision_conflict', 409, 'The earlier undo of this page is still being done. Try again when it is finished.');
      }
      // A newer revision is refused, unless it is this bar's own earlier undo or
      // a line the person already undid here, whose job then failed.
      const currentId = changeId(page, current.revision);
      const known = ownUndos(mark, notes).has(currentId) || mark.marker?.cleared_change_ids.includes(currentId);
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
