// The files the engine kept for a company: a page's HTML and pictures, a quiz
// step's preview and a page's stored checks (Design 8, F108). They are found
// through the company's own stored records and read from its own run folder in
// the private company-files bucket. The company is always the session's.

import type { SupabaseClient } from '@supabase/supabase-js';
import { ID_PATTERN } from './contract/common';
import { ENGINE_SCHEMA } from './engine-store';

export type EngineRecordBody = { run_id: string; body: Record<string, unknown> };

export interface EngineFiles {
  // The stored record at one revision, or its newest when none is named.
  record(companyId: string, kind: string, recordId: string, revision?: number): Promise<EngineRecordBody | null>;
  // The stored picture a media library id names (picture cards, imported designs).
  media(companyId: string, mediaId: string): Promise<EngineRecordBody | null>;
  file(path: string): Promise<Uint8Array | null>;
}

const PICTURE_REF = /^(.+):r([1-9]\d{0,8}):(live_|placed_)?(phone|desktop)$/;

type View = 'phone' | 'desktop';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The opaque reference of one stored page picture: <page record id>:r<revision>:<view>,
// as the engine's own map names it; live_<view> is the picture taken of the installed
// draft. engine/host/approvals/bridge.py makes the same references. placed_<view> is the picture of a page
// that was placed and not made here (the engine's placed_picture record, F80-A5).
export function pagePictureRef(
  recordId: string,
  revision: unknown,
  pictures: unknown,
  view: View,
  taken: '' | 'live_' | 'placed_' = '',
): string | null {
  if (!Array.isArray(pictures) || !Number.isInteger(revision)) return null;
  if (!pictures.some((picture) => isRecord(picture) && picture.view === view && typeof picture.file === 'string')) return null;
  const ref = `${recordId}:r${revision}:${taken}${view}`;
  return ID_PATTERN.test(ref) ? ref : null;
}

// The engine names a kept file runs/<company>/<run>/<path>, with + for a colon.
// Its place in the bucket is built from the session's company and the record's run.
export function engineFileKey(companyId: string, runId: string, file: unknown): string | null {
  if (typeof file !== 'string' || !ID_PATTERN.test(companyId) || !ID_PATTERN.test(runId)) return null;
  const folder = `runs/${companyId.replaceAll(':', '+')}/${runId.replaceAll(':', '+')}/`;
  if (!file.startsWith(folder) || file.includes('\\') || file.includes('\u0000')) return null;
  const inside = file.slice(folder.length);
  if (inside.split('/').some((part) => part === '' || part === '.' || part === '..')) return null;
  if (runId.includes('..') || companyId.includes('..')) return null;
  return `companies/${companyId}/runs/${runId}/${inside}`;
}

// The run file a finished stage names as its result; an https result is no file of ours.
export function doneResultRef(event: Record<string, unknown>): string | null {
  const { event_type, stage_state, result_ref } = event;
  return event_type === 'step' && stage_state === 'done' && typeof result_ref === 'string' && result_ref.startsWith('runs/')
    ? result_ref
    : null;
}

// That file's bytes, or null when it is missing or empty (K01's rule for a result that cannot be opened).
export async function readResultFile(
  files: { get(path: string): Promise<Uint8Array | null> },
  companyId: string,
  runId: string,
  ref: string,
): Promise<Uint8Array | null> {
  const key = engineFileKey(companyId, runId, ref);
  const bytes = key ? await files.get(key) : null;
  return bytes && bytes.length > 0 ? bytes : null;
}

async function keptFile(engine: EngineFiles, companyId: string, runId: string, file: unknown): Promise<Uint8Array | null> {
  const key = engineFileKey(companyId, runId, file);
  return key ? engine.file(key) : null;
}

async function readMediaPicture(engine: EngineFiles, companyId: string, mediaId: string): Promise<Uint8Array | null> {
  const found = await engine.media(companyId, mediaId);
  const picture = found?.body.picture;
  if (!found || found.body.state !== 'complete' || !isRecord(picture) || picture.media_id !== mediaId) return null;
  // The engine names the file with its run folder, or inside it (engine/host/toolbox/pack.py, _inside).
  const file = String(picture.file);
  const folder = `runs/${companyId}/${found.run_id}/`.replaceAll(':', '+');
  return keptFile(engine, companyId, found.run_id, file.startsWith('runs/') ? file : folder + file);
}

export async function readEnginePicture(engine: EngineFiles, companyId: string, ref: string): Promise<Uint8Array | null> {
  const [, page, revision, taken, view] = PICTURE_REF.exec(ref) ?? [];
  if (!page) return readMediaPicture(engine, companyId, ref);
  const found = taken === 'live_'
    ? await engine.record(companyId, 'skill06_install', `${page}:r${revision}`)
    : await engine.record(companyId, taken ? 'placed_picture' : 'page_revision', page, Number(revision));
  const pictures = found && Array.isArray(found.body.pictures) ? found.body.pictures : [];
  const picture = pictures.find((entry) => isRecord(entry) && entry.view === view);
  return found && picture ? keptFile(engine, companyId, found.run_id, picture.file) : null;
}

function pageRecordId(campaign: string, page: string): string {
  return page.startsWith(`${campaign}:`) ? page : `${campaign}:${page}`;
}

// The engine's own name for a preview folder (studio/quizview/render.py, safe_part).
const quizPart = (text: string) => text.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 60);

// The stored HTML of a page revision, or of a quiz's frame or one of its steps (<quiz>:frame, <quiz>:<step>).
export async function readEnginePage(
  engine: EngineFiles,
  companyId: string,
  campaign: string,
  page: string,
  revision: number,
): Promise<Uint8Array | null> {
  const recordId = pageRecordId(campaign, page);
  const stored = await engine.record(companyId, 'page_revision', recordId, revision);
  if (stored) return keptFile(engine, companyId, stored.run_id, stored.body.html_file);
  const cut = recordId.lastIndexOf(':');
  const quizId = recordId.slice(0, cut);
  const quiz = await engine.record(companyId, 'quiz', quizId);
  if (!quiz) return null;
  const folder = `runs/${companyId}/${quiz.run_id}`.replaceAll(':', '+');
  const file = `${folder}/quiz-view/${quizPart(quizId)}/${quizPart(recordId.slice(cut + 1))}/r${revision}.html`;
  return keptFile(engine, companyId, quiz.run_id, file);
}

export type StoredPageChecks = { look_receipt: unknown; measured_checks: unknown };

// What page.check kept for this very revision, and the look receipt on it.
export async function readEngineChecks(
  engine: EngineFiles,
  companyId: string,
  campaign: string,
  page: string,
  revision: number,
): Promise<StoredPageChecks | null> {
  const recordId = pageRecordId(campaign, page);
  const stored = await engine.record(companyId, 'page_revision', recordId, revision);
  if (!stored) return null;
  const checks = await engine.record(companyId, 'page_checks', `${recordId}:r${revision}`);
  return { look_receipt: stored.body.look_receipt, measured_checks: checks?.body.measured_checks };
}

export class SupabaseEngineFiles implements EngineFiles {
  constructor(
    private readonly client: SupabaseClient,
    private readonly files: { get(path: string): Promise<Uint8Array | null> },
  ) {}

  record(companyId: string, kind: string, recordId: string, revision?: number): Promise<EngineRecordBody | null> {
    const query = this.records(companyId, kind).eq('record_id', recordId);
    return this.newest(companyId, revision === undefined ? query : query.eq('revision', revision));
  }

  // The engine stores a record as JSON with no spaces; "_" in an id is a wildcard to LIKE, so it is escaped.
  media(companyId: string, mediaId: string): Promise<EngineRecordBody | null> {
    const named = `%"media_id":"${mediaId.replaceAll('_', '\\_')}"%`;
    return this.newest(companyId, this.records(companyId, 'media_upload').like('text', named));
  }

  private records(companyId: string, kind: string) {
    return this.client
      .schema(ENGINE_SCHEMA)
      .from('records')
      .select('client_id, text')
      .eq('client_id', companyId)
      .eq('kind', kind);
  }

  private async newest(companyId: string, query: ReturnType<SupabaseEngineFiles['records']>): Promise<EngineRecordBody | null> {
    const { data, error } = await query.order('revision', { ascending: false }).limit(1);
    if (error) throw new Error('the stored record could not be read');
    const row = Array.isArray(data) ? data[0] : null;
    if (!row || row.client_id !== companyId) return null;
    const envelope: unknown = JSON.parse(row.text);
    if (!isRecord(envelope) || envelope.client_id !== companyId) return null;
    if (typeof envelope.run_id !== 'string' || !isRecord(envelope.body)) return null;
    return { run_id: envelope.run_id, body: envelope.body };
  }

  file(path: string): Promise<Uint8Array | null> {
    return this.files.get(path);
  }
}
