// F108 — files and the private preview (Design 11, C15).
//
// One private bucket, one folder per company. Uploads and stored pictures are
// reached only through a company session and a link that ends after 60 seconds.
// A page revision is never given by a link: it is read only through the preview
// route, by campaign, page and revision, with the company taken from the
// session. The preview answer is marked do not index and do not store and its
// copy carries the form guard; the stored file is never changed. The pages and
// pictures the engine kept are found through its records (engine-files.ts); a
// page picture is read with the session itself, so it has no link at all.

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { fetchPairedFrameBoxes } from './auth/frame-boxes';
import { pairedOrigins } from './auth/frame';
import { jsonResponse } from './auth/http';
import type { SessionVerifier } from './auth/issuer';
import { readSessionCookieToken, readSessionHeader } from './auth/session';
import { createSupabaseAdminClient, readSupabaseAdminEnv } from './auth/supabase';
import { SupabaseSessionVerifier } from './auth/supabase-store';
import { storedLook, storedMeasuredChecks } from './approvals';
import { ID_PATTERN } from './contract/common';
import {
  readEngineChecks,
  readEnginePage,
  readEnginePicture,
  SupabaseEngineFiles,
  type EngineFiles,
} from './engine-files';
import { DEFAULT_FILES_BUCKET } from './sandbox';

export const FILES_BUCKET = 'funnel-studio-files';
export const FILE_LINK_TTL_SECONDS = 60;
// shortcut: uploads cap at 4 MB to stay under the function body limit; add direct signed Storage uploads when larger files are needed.
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const ALLOWED_UPLOAD_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'application/pdf',
] as const;
export const TOO_LARGE_LINE = 'That file is too large. Files can be up to 4 MB.';
export const TYPE_REFUSED_LINE = 'That file type is not accepted. Attach a picture or a PDF.';
export const NOT_FOUND_LINE = 'Not found.';
export const LINK_EXPIRED_LINE = 'That link has expired.';
export const PREVIEW_GUARD_TYPE = 'fs80-form-blocked';
export const PREVIEW_FORM_GUARD_SCRIPT =
  'document.addEventListener("submit",function(e){e.preventDefault();e.stopPropagation();parent.postMessage({type:"fs80-form-blocked"},"*");},true);';

export type FileKind = 'upload' | 'picture' | 'look' | 'page' | 'run';

export type FileRecord = {
  file_id: string;
  company_id: string;
  storage_path: string;
  file_name: string;
  mime_type: string;
  bytes: number;
  kind: FileKind;
  created_by: string | null;
  created_at: string;
};

export type FileLink = {
  url: string;
  expires_at: string;
};

export class FileRefusal extends Error {
  readonly refusal: string;

  constructor(refusal: string, message: string) {
    super(message);
    this.name = 'FileRefusal';
    this.refusal = refusal;
  }
}

export interface FileStorage {
  put(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  get(path: string): Promise<Uint8Array | null>;
  remove(path: string): Promise<void>;
}

export interface FileRecordStore {
  insertFile(record: FileRecord): Promise<FileRecord>;
  getFile(companyId: string, fileId: string): Promise<FileRecord | null>;
}

export type FileSession = Readonly<{
  userId: string;
  companyId: string;
  role: 'owner' | 'member' | 'support';
}>;

export type FilesDeps = {
  verifier: SessionVerifier;
  storage: FileStorage;
  files: FileRecordStore;
  engine?: EngineFiles;
  linkSecret: string;
  now?: () => number;
};

export type PreviewDeps = {
  verifier: SessionVerifier;
  storage: FileStorage;
  engine?: EngineFiles;
  frameOrigins?: () => Promise<readonly string[]>;
  now?: () => number;
};

export type PreviewAddress = {
  campaign_id: string;
  page_id: string;
  revision: number;
};

export type FileRouteContext = { params: Promise<{ fileId?: string | string[] }> };

const FILE_KINDS: readonly FileKind[] = ['upload', 'picture', 'look', 'page', 'run'];
const LINK_SIGNING_PREFIX = 'f108-file-link:v1';

export function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// An opaque id that cannot name a path, a hidden file or an HTML file.
export function isSafeId(value: unknown): value is string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) return false;
  return !(
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('..') ||
    value.startsWith('.') ||
    /\.html?$/i.test(value)
  );
}

export function cleanFileName(value: unknown): string {
  const raw = typeof value === 'string' ? value : '';
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .trim()
    .slice(0, 240);
  return cleaned.length > 0 && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}

export function normalizeMimeType(value: unknown): string {
  return typeof value === 'string' ? value.split(';')[0].trim().toLowerCase() : '';
}

export function isAllowedUploadType(value: unknown): boolean {
  const mime = normalizeMimeType(value);
  return (ALLOWED_UPLOAD_TYPES as readonly string[]).includes(mime);
}

export function companyFolder(companyId: string): string {
  if (!isSafeId(companyId)) throw new FileRefusal('bad_company', 'The company folder is not valid.');
  return companyId;
}

export function uploadStoragePath(companyId: string, fileId: string): string {
  companyFolder(companyId);
  if (!isSafeId(fileId)) throw new FileRefusal('bad_file_ref', 'The file reference is not valid.');
  return `${companyId}/uploads/${fileId}`;
}

export function pageStoragePath(
  companyId: string,
  campaignId: string,
  pageId: string,
  revision: number,
): string {
  companyFolder(companyId);
  if (!isSafeId(campaignId) || !isSafeId(pageId)) {
    throw new FileRefusal('bad_page_ref', 'The page reference is not valid.');
  }
  if (!Number.isInteger(revision) || revision < 1) {
    throw new FileRefusal('bad_revision', 'The page revision is not valid.');
  }
  return `${companyId}/pages/${campaignId}/${pageId}/${revision}.html`;
}

export function fileIsInCompanyFolder(companyId: string, storagePath: unknown): storagePath is string {
  if (!isSafeId(companyId) || typeof storagePath !== 'string') return false;
  if (!storagePath.startsWith(`${companyId}/`)) return false;
  if (storagePath.includes('\\') || storagePath.includes('\u0000')) return false;
  const rest = storagePath.slice(companyId.length + 1);
  if (rest.length === 0) return false;
  return rest.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

export async function putCompanyFile(
  storage: FileStorage,
  companyId: string,
  storagePath: string,
  bytes: Uint8Array,
  contentType: string,
): Promise<void> {
  if (!fileIsInCompanyFolder(companyId, storagePath)) {
    throw new FileRefusal('outside_company_folder', 'That file is outside this company\'s folder.');
  }
  await storage.put(storagePath, bytes, contentType);
}

export async function getCompanyFile(
  storage: FileStorage,
  companyId: string,
  storagePath: string,
): Promise<Uint8Array | null> {
  if (!fileIsInCompanyFolder(companyId, storagePath)) return null;
  return storage.get(storagePath);
}

export function sessionFromClaims(claims: unknown): FileSession | null {
  if (!isRecord(claims)) return null;
  const companyId = claims.company_id;
  const ownerId = claims.owner_id;
  const role = claims.role;
  if (!isSafeId(companyId) || !isSafeId(ownerId)) return null;
  if (role !== 'owner' && role !== 'member' && role !== 'support') return null;
  return Object.freeze({ userId: ownerId, companyId, role });
}

// ---------------------------------------------------------------------------
// Upload form
// ---------------------------------------------------------------------------

type UploadFileLike = {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
};

function isUploadFile(value: unknown): value is UploadFileLike {
  if (!isRecord(value)) return false;
  return (
    typeof value.name === 'string' &&
    typeof value.type === 'string' &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    value.size >= 0 &&
    typeof value.arrayBuffer === 'function'
  );
}

// ---------------------------------------------------------------------------
// Signed file links: 60 seconds, one company, never a page file
// ---------------------------------------------------------------------------

function linkSigningText(companyId: string, fileId: string, expiresMs: number): string {
  return `${LINK_SIGNING_PREFIX}:${companyId}:${fileId}:${expiresMs}`;
}

function linkSignature(companyId: string, fileId: string, expiresMs: number, secret: string): string {
  return createHmac('sha256', secret)
    .update(linkSigningText(companyId, fileId, expiresMs), 'utf8')
    .digest('base64url');
}

export function signFileLink(
  companyId: string,
  fileId: string,
  secret: string,
  nowMs: number,
): FileLink {
  companyFolder(companyId);
  if (!isSafeId(fileId)) throw new FileRefusal('bad_file_ref', 'The file reference is not valid.');
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new FileRefusal('no_link_secret', 'File links are not configured.');
  }
  const baseMs = Math.floor(nowMs / 1000) * 1000;
  const expiresMs = baseMs + FILE_LINK_TTL_SECONDS * 1000;
  const query = new URLSearchParams({
    expires: String(expiresMs),
    signature: linkSignature(companyId, fileId, expiresMs, secret),
  });
  return {
    url: `/api/files/${encodeURIComponent(fileId)}?${query.toString()}`,
    expires_at: isoSeconds(expiresMs),
  };
}

export function createFileLink(
  file: Pick<FileRecord, 'file_id' | 'company_id' | 'kind'>,
  secret: string,
  nowMs: number,
): FileLink {
  if (file.kind === 'page') {
    throw new FileRefusal('page_file_no_link', 'A page file is read only through the preview route.');
  }
  return signFileLink(file.company_id, file.file_id, secret, nowMs);
}

function parseExpires(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d{1,16}$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function verifyFileLink(input: {
  companyId: string;
  fileId: string;
  expires: unknown;
  signature: unknown;
  secret: string;
  nowMs: number;
}): { ok: true } | { ok: false; reason: 'invalid' | 'expired' } {
  const expiresMs = parseExpires(input.expires);
  if (
    expiresMs === null ||
    typeof input.signature !== 'string' ||
    !/^[A-Za-z0-9_-]{16,128}$/.test(input.signature) ||
    typeof input.secret !== 'string' ||
    input.secret.length === 0
  ) {
    return { ok: false, reason: 'invalid' };
  }
  const expected = Buffer.from(
    linkSignature(input.companyId, input.fileId, expiresMs, input.secret),
    'utf8',
  );
  const given = Buffer.from(input.signature, 'utf8');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { ok: false, reason: 'invalid' };
  }
  if (input.nowMs >= expiresMs) return { ok: false, reason: 'expired' };
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Preview copy and its headers
// ---------------------------------------------------------------------------

export function previewHtml(storedHtml: string, extraScripts: readonly string[] = []): string {
  const scripts = [PREVIEW_FORM_GUARD_SCRIPT, ...extraScripts].filter(
    (script) => typeof script === 'string' && script.length > 0,
  );
  const tags = scripts.map((script) => `<script>${script}</script>`).join('');
  if (tags.length === 0) return storedHtml;
  const lower = storedHtml.toLowerCase();
  const bodyClose = lower.lastIndexOf('</body>');
  if (bodyClose !== -1) return `${storedHtml.slice(0, bodyClose)}${tags}${storedHtml.slice(bodyClose)}`;
  const htmlClose = lower.lastIndexOf('</html>');
  if (htmlClose !== -1) return `${storedHtml.slice(0, htmlClose)}${tags}${storedHtml.slice(htmlClose)}`;
  return `${storedHtml}${tags}`;
}

export function previewContentSecurityPolicy(frameOrigins: readonly string[] = []): string {
  const ancestors = ["'self'"];
  for (const origin of frameOrigins) {
    if (typeof origin === 'string' && /^https:\/\/[A-Za-z0-9.-]+(:[0-9]+)?$/.test(origin)) {
      if (!ancestors.includes(origin)) ancestors.push(origin);
    }
  }
  return `sandbox allow-scripts; frame-ancestors ${ancestors.join(' ')}`;
}

export function previewHeaders(frameOrigins: readonly string[] = []): Record<string, string> {
  return {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
    pragma: 'no-cache',
    'x-robots-tag': 'noindex, nofollow, noarchive',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    'content-security-policy': previewContentSecurityPolicy(frameOrigins),
  };
}

export function parsePreviewAddressFromUrl(rawUrl: string): PreviewAddress | null {
  let url: URL;
  try {
    url = new URL(rawUrl, 'https://preview.invalid');
  } catch {
    return null;
  }
  const campaign = url.searchParams.get('campaign');
  const page = url.searchParams.get('page');
  const revisionRaw = url.searchParams.get('revision');
  if (!isSafeId(campaign) || !isSafeId(page)) return null;
  if (revisionRaw === null || !/^\d{1,9}$/.test(revisionRaw)) return null;
  const revision = Number(revisionRaw);
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  return { campaign_id: campaign, page_id: page, revision };
}

// ---------------------------------------------------------------------------
// Shared session check
// ---------------------------------------------------------------------------

function presentedToken(request: Request): string | null {
  return readSessionHeader(request) ?? readSessionCookieToken(request);
}

type VerifiedSession =
  | { ok: true; session: FileSession; nowMs: number }
  | { ok: false; refusal: 'no_session' | 'invalid_session' | 'not_found' };

async function verifyPresentedSession(
  request: Request,
  verifier: SessionVerifier,
  now?: () => number,
): Promise<VerifiedSession> {
  const token = presentedToken(request);
  if (!token) return { ok: false, refusal: 'no_session' };
  try {
    const verified = await verifier.verify(token);
    if (!verified.ok) return { ok: false, refusal: 'invalid_session' };
    const session = sessionFromClaims(verified.claims);
    if (!session) return { ok: false, refusal: 'invalid_session' };
    // A company that is off or frozen is refused here too: the server key skips the row rules.
    if (verified.claims.app_on !== true) return { ok: false, refusal: 'not_found' };
    return { ok: true, session, nowMs: now ? now() : Date.now() };
  } catch {
    return { ok: false, refusal: 'invalid_session' };
  }
}

function refusedSessionResponse(refusal: 'no_session' | 'invalid_session' | 'not_found'): Response {
  if (refusal === 'no_session') return noSessionResponse();
  return refusal === 'not_found' ? notFoundResponse() : invalidSessionResponse();
}

function noSessionResponse(): Response {
  return jsonResponse({ ok: false, refusal: 'no_session', message: 'A session is needed.' }, 401);
}

function invalidSessionResponse(): Response {
  return jsonResponse({ ok: false, refusal: 'invalid_session', message: 'The session is not valid.' }, 401);
}

function unavailableResponse(what: string): Response {
  return jsonResponse(
    { ok: false, refusal: `${what}_unavailable`, message: `The ${what} is not available right now.` },
    503,
  );
}

function notFoundResponse(): Response {
  return jsonResponse({ ok: false, refusal: 'not_found', message: NOT_FOUND_LINE }, 404);
}

// ---------------------------------------------------------------------------
// /api/preview
// ---------------------------------------------------------------------------

export function makePreviewHandler(
  getDeps: () => PreviewDeps | null,
): (request: Request) => Promise<Response> {
  return async function preview(request: Request): Promise<Response> {
    const address = parsePreviewAddressFromUrl(request.url);
    const token = presentedToken(request);

    // A malformed or missing address without a session is just refused. A
    // well-formed preview address answers "not found" whether there is no
    // session, a bad session or another company's session (F108-A2).
    if (!address) {
      if (!token) return noSessionResponse();
      const deps = getDeps();
      if (!deps) return unavailableResponse('preview');
      const verified = await verifyPresentedSession(request, deps.verifier, deps.now);
      if (!verified.ok) return refusedSessionResponse(verified.refusal);
      return notFoundResponse();
    }
    if (!token) return notFoundResponse();

    const deps = getDeps();
    if (!deps) return unavailableResponse('preview');
    const verified = await verifyPresentedSession(request, deps.verifier, deps.now);
    if (!verified.ok) return notFoundResponse();

    try {
      const { companyId } = verified.session;
      const { campaign_id, page_id, revision } = address;
      if (new URL(request.url).searchParams.get('part') === 'checks') {
        const stored = deps.engine && (await readEngineChecks(deps.engine, companyId, campaign_id, page_id, revision));
        if (!stored) return notFoundResponse();
        const checks = { revision, measured_checks: storedMeasuredChecks(stored.measured_checks), ...storedLook(stored.look_receipt) };
        return jsonResponse({ ok: true, checks });
      }
      const path = pageStoragePath(
        verified.session.companyId,
        address.campaign_id,
        address.page_id,
        address.revision,
      );
      const bytes =
        (deps.engine && (await readEnginePage(deps.engine, companyId, campaign_id, page_id, revision))) ??
        (await getCompanyFile(deps.storage, companyId, path));
      if (!bytes) return notFoundResponse();
      const origins = deps.frameOrigins ? await deps.frameOrigins().catch(() => []) : [];
      const html = previewHtml(Buffer.from(bytes).toString('utf8'));
      return new Response(html, { status: 200, headers: previewHeaders(origins) });
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'preview_unavailable', message: 'The preview could not be opened right now.' },
        500,
      );
    }
  };
}

// ---------------------------------------------------------------------------
// /api/files
// ---------------------------------------------------------------------------

export type FilesHandlers = {
  upload: (request: Request) => Promise<Response>;
  download: (request: Request, context: FileRouteContext) => Promise<Response>;
};

async function extractFileId(context: FileRouteContext | undefined): Promise<string | null> {
  try {
    const params = await context?.params;
    const raw = params?.fileId;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' && isSafeId(value) ? value : null;
  } catch {
    return null;
  }
}

function safeHeaderFileName(fileName: string): string {
  const cleaned = fileName.replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 200);
  return cleaned.length > 0 ? cleaned : 'file';
}

function fileHeaders(record: Pick<FileRecord, 'file_name' | 'mime_type'>, size: number): Record<string, string> {
  const inline = isAllowedUploadType(record.mime_type);
  const contentType = inline ? normalizeMimeType(record.mime_type) : 'application/octet-stream';
  const disposition = `${inline ? 'inline' : 'attachment'}; filename="${safeHeaderFileName(record.file_name)}"; filename*=UTF-8''${encodeURIComponent(record.file_name)}`;
  return {
    'content-type': contentType,
    'content-length': String(size),
    'content-disposition': disposition,
    'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
    'x-robots-tag': 'noindex, nofollow, noarchive',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
}

type AuthorisedFiles =
  | { ok: true; deps: FilesDeps; session: FileSession; nowMs: number }
  | { ok: false; response: Response };

async function authoriseFiles(
  request: Request,
  getDeps: () => FilesDeps | null,
): Promise<AuthorisedFiles> {
  if (!presentedToken(request)) return { ok: false, response: noSessionResponse() };
  const deps = getDeps();
  if (!deps) return { ok: false, response: unavailableResponse('files') };
  const verified = await verifyPresentedSession(request, deps.verifier, deps.now);
  if (!verified.ok) {
    return { ok: false, response: refusedSessionResponse(verified.refusal) };
  }
  return { ok: true, deps, session: verified.session, nowMs: verified.nowMs };
}

export function makeFilesHandlers(getDeps: () => FilesDeps | null): FilesHandlers {
  async function upload(request: Request): Promise<Response> {
    const auth = await authoriseFiles(request, getDeps);
    if (!auth.ok) return auth.response;
    if (auth.session.role === 'support') {
      return jsonResponse(
        { ok: false, refusal: 'support_read_only', message: 'A support session can only read.' },
        403,
      );
    }

    const contentType = (request.headers.get('content-type') ?? '').toLowerCase();
    if (!contentType.startsWith('multipart/form-data')) {
      return jsonResponse(
        { ok: false, refusal: 'bad_request', message: 'Send the file as form data.' },
        400,
      );
    }
    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Choose a file to upload.' }, 400);
    }
    const candidate = form.get('file');
    if (!isUploadFile(candidate)) {
      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Choose a file to upload.' }, 400);
    }

    const mime = normalizeMimeType(candidate.type);
    if (!isAllowedUploadType(mime)) {
      return jsonResponse(
        { ok: false, refusal: 'file_type_refused', message: TYPE_REFUSED_LINE },
        415,
      );
    }
    if (candidate.size > MAX_UPLOAD_BYTES) {
      return jsonResponse({ ok: false, refusal: 'file_too_large', message: TOO_LARGE_LINE }, 413);
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await candidate.arrayBuffer());
    } catch {
      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Choose a file to upload.' }, 400);
    }
    if (bytes.length > MAX_UPLOAD_BYTES) {
      return jsonResponse({ ok: false, refusal: 'file_too_large', message: TOO_LARGE_LINE }, 413);
    }

    const fileId = randomUUID();
    const storagePath = uploadStoragePath(auth.session.companyId, fileId);
    const record: FileRecord = {
      file_id: fileId,
      company_id: auth.session.companyId,
      storage_path: storagePath,
      file_name: cleanFileName(candidate.name),
      mime_type: mime,
      bytes: bytes.length,
      kind: 'upload',
      created_by: auth.session.userId,
      created_at: isoSeconds(auth.nowMs),
    };

    try {
      await putCompanyFile(auth.deps.storage, auth.session.companyId, storagePath, bytes, mime);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'upload_failed', message: 'The file could not be saved right now.' },
        500,
      );
    }
    try {
      await auth.deps.files.insertFile(record);
    } catch {
      try {
        await auth.deps.storage.remove(storagePath);
      } catch {
        // The orphaned object stays inside this company's folder only.
      }
      return jsonResponse(
        { ok: false, refusal: 'upload_failed', message: 'The file could not be saved right now.' },
        500,
      );
    }

    let link: FileLink;
    try {
      link = createFileLink(record, auth.deps.linkSecret, auth.nowMs);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'upload_failed', message: 'The file could not be shared right now.' },
        500,
      );
    }
    return jsonResponse(
      {
        ok: true,
        file: {
          file_id: record.file_id,
          file_name: record.file_name,
          mime_type: record.mime_type,
          bytes: record.bytes,
          kind: record.kind,
          created_at: record.created_at,
        },
        link,
      },
      201,
    );
  }

  async function download(request: Request, context: FileRouteContext): Promise<Response> {
    const auth = await authoriseFiles(request, getDeps);
    if (!auth.ok) return auth.response;
    const fileId = await extractFileId(context);
    if (!fileId) return notFoundResponse();

    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return notFoundResponse();
    }
    const expires = url.searchParams.get('expires');
    const signature = url.searchParams.get('signature');
    if (expires === null && signature === null && auth.deps.engine) {
      try {
        const picture = await readEnginePicture(auth.deps.engine, auth.session.companyId, fileId);
        if (!picture) return notFoundResponse();
        return new Response(picture.slice().buffer, {
          status: 200,
          headers: fileHeaders({ file_name: 'page-picture.png', mime_type: 'image/png' }, picture.length),
        });
      } catch {
        return jsonResponse(
          { ok: false, refusal: 'files_unavailable', message: 'The file could not be read right now.' },
          500,
        );
      }
    }
    if (expires === null || signature === null) return notFoundResponse();

    let record: FileRecord | null;
    try {
      record = await auth.deps.files.getFile(auth.session.companyId, fileId);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'files_unavailable', message: 'The file could not be read right now.' },
        500,
      );
    }
    if (
      !record ||
      record.file_id !== fileId ||
      record.company_id !== auth.session.companyId ||
      record.kind === 'page' ||
      !fileIsInCompanyFolder(auth.session.companyId, record.storage_path)
    ) {
      return notFoundResponse();
    }

    const check = verifyFileLink({
      companyId: auth.session.companyId,
      fileId,
      expires,
      signature,
      secret: auth.deps.linkSecret,
      nowMs: auth.nowMs,
    });
    if (!check.ok) {
      if (check.reason === 'expired') {
        return jsonResponse(
          { ok: false, refusal: 'link_expired', message: LINK_EXPIRED_LINE },
          410,
        );
      }
      return notFoundResponse();
    }

    let bytes: Uint8Array | null;
    try {
      bytes = await auth.deps.storage.get(record.storage_path);
    } catch {
      return jsonResponse(
        { ok: false, refusal: 'files_unavailable', message: 'The file could not be read right now.' },
        500,
      );
    }
    if (!bytes) return notFoundResponse();
    return new Response(bytes.slice().buffer, {
      status: 200,
      headers: fileHeaders(record, bytes.length),
    });
  }

  return { upload, download };
}

// ---------------------------------------------------------------------------
// Production wiring (Supabase Storage + the files table + the session verifier)
// ---------------------------------------------------------------------------

function rowToFileRecord(value: unknown): FileRecord | null {
  if (!isRecord(value)) return null;
  const id = value.id;
  const companyId = value.company_id;
  const storagePath = value.storage_path;
  const fileName = value.file_name;
  const mimeType = value.mime_type;
  const bytes = typeof value.bytes === 'string' ? Number(value.bytes) : value.bytes;
  const kind = value.kind;
  const createdBy = value.created_by;
  const createdAt = value.created_at;
  if (
    typeof id !== 'string' ||
    typeof companyId !== 'string' ||
    typeof storagePath !== 'string' ||
    typeof fileName !== 'string' ||
    typeof mimeType !== 'string' ||
    typeof bytes !== 'number' ||
    !Number.isFinite(bytes) ||
    bytes < 0 ||
    typeof kind !== 'string' ||
    !(FILE_KINDS as readonly string[]).includes(kind) ||
    !(createdBy === null || typeof createdBy === 'string') ||
    typeof createdAt !== 'string' ||
    !fileIsInCompanyFolder(companyId, storagePath)
  ) {
    return null;
  }
  return {
    file_id: id,
    company_id: companyId,
    storage_path: storagePath,
    file_name: fileName,
    mime_type: mimeType,
    bytes,
    kind: kind as FileKind,
    created_by: createdBy,
    created_at: createdAt,
  };
}

export class SupabaseFileStorage implements FileStorage {
  constructor(
    private readonly client: SupabaseClient,
    private readonly bucket: string = FILES_BUCKET,
  ) {}

  async put(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    const { error } = await this.client.storage
      .from(this.bucket)
      .upload(path, bytes, { contentType, upsert: true });
    if (error) throw new FileRefusal('file_store_failed', 'The file could not be saved.');
  }

  async get(path: string): Promise<Uint8Array | null> {
    const { data, error } = await this.client.storage.from(this.bucket).download(path);
    if (error || !data) return null;
    return new Uint8Array(await data.arrayBuffer());
  }

  async remove(path: string): Promise<void> {
    const { error } = await this.client.storage.from(this.bucket).remove([path]);
    if (error) throw new FileRefusal('file_remove_failed', 'The file could not be removed.');
  }
}

export class SupabaseFileRecordStore implements FileRecordStore {
  constructor(private readonly client: SupabaseClient) {}

  async insertFile(record: FileRecord): Promise<FileRecord> {
    const { data, error } = await this.client
      .from('files')
      .insert({
        id: record.file_id,
        company_id: record.company_id,
        storage_path: record.storage_path,
        file_name: record.file_name,
        mime_type: record.mime_type,
        bytes: record.bytes,
        kind: record.kind,
        created_by: record.created_by,
        created_at: record.created_at,
      })
      .select('*')
      .single();
    if (error) throw new FileRefusal('file_record_failed', 'The file record could not be saved.');
    const parsed = rowToFileRecord(data);
    if (!parsed || parsed.company_id !== record.company_id) {
      throw new FileRefusal('file_record_failed', 'The file record could not be saved.');
    }
    return parsed;
  }

  async getFile(companyId: string, fileId: string): Promise<FileRecord | null> {
    const { data, error } = await this.client
      .from('files')
      .select('*')
      .eq('company_id', companyId)
      .eq('id', fileId)
      .maybeSingle();
    if (error) throw new FileRefusal('file_record_failed', 'The file record could not be read.');
    if (!isRecord(data)) return null;
    const parsed = rowToFileRecord(data);
    if (!parsed || parsed.company_id !== companyId) return null;
    return parsed;
  }
}

function engineFiles(client: SupabaseClient): EngineFiles {
  return new SupabaseEngineFiles(client, new SupabaseFileStorage(client, DEFAULT_FILES_BUCKET));
}

export function getFilesDeps(): FilesDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  const linkSecret = process.env.FILES_LINK_SECRET ?? admin.key;
  if (!linkSecret) return null;
  return {
    verifier: new SupabaseSessionVerifier(client),
    storage: new SupabaseFileStorage(client),
    files: new SupabaseFileRecordStore(client),
    engine: engineFiles(client),
    linkSecret,
  };
}

export function getPreviewDeps(): PreviewDeps | null {
  const admin = readSupabaseAdminEnv();
  if (!admin) return null;
  const client = createSupabaseAdminClient(admin.url, admin.key);
  return {
    verifier: new SupabaseSessionVerifier(client),
    storage: new SupabaseFileStorage(client),
    engine: engineFiles(client),
    frameOrigins: async () => pairedOrigins(await fetchPairedFrameBoxes()),
  };
}
