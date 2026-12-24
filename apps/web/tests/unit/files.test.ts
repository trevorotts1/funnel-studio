import test from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import type { SessionVerifier } from '../../src/lib/auth/issuer';
import { isPublicApiMethod } from '../../src/lib/auth/route-policy';
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  encodeSessionCookie,
  type SessionClaims,
} from '../../src/lib/auth/session';
import {
  ALLOWED_UPLOAD_TYPES,
  FILE_LINK_TTL_SECONDS,
  FILES_BUCKET,
  LINK_EXPIRED_LINE,
  MAX_UPLOAD_BYTES,
  NOT_FOUND_LINE,
  PREVIEW_FORM_GUARD_SCRIPT,
  TOO_LARGE_LINE,
  TYPE_REFUSED_LINE,
  createFileLink,
  getFilesDeps,
  getPreviewDeps,
  isSafeId,
  makeFilesHandlers,
  makePreviewHandler,
  pageStoragePath,
  previewHtml,
  putCompanyFile,
  uploadStoragePath,
  type FileRecord,
  type FileRecordStore,
  type FileStorage,
  type FilesDeps,
  type PreviewDeps,
} from '../../src/lib/files';
import { SupabaseEngineFiles, engineFileKey, type EngineFiles } from '../../src/lib/engine-files';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '../../../..');
const webRoot = join(repoRoot, 'apps/web');
const appDir = join(webRoot, 'src/app');
const migrationPath = join(repoRoot, 'supabase/migrations/0006_files.sql');

const APP = 'https://app.example.test';
const COMPANY_A = '11111111-1111-4111-8111-111111111111';
const COMPANY_B = '22222222-2222-4222-8222-222222222222';
const OWNER_A = 'a0000000-0000-4000-8000-000000000001';
const OWNER_B = 'b0000000-0000-4000-8000-000000000001';
const MEMBER_A = 'a0000000-0000-4000-8000-000000000002';
const TOKEN_A = 'standin-token-company-a';
const TOKEN_B = 'standin-token-company-b';
const TOKEN_MEMBER_A = 'standin-token-member-a';
const LINK_SECRET = 'standin-file-link-signing-value';
const T0 = Date.parse('2026-12-23T12:00:00Z');
const PRIVATE_MARKER = 'PRIVATE-PAGE-MARKER-108';

class MemoryStorage implements FileStorage {
  files = new Map<string, { bytes: Uint8Array; contentType: string }>();
  putCalls = 0;
  failPut = false;
  failRemove = false;

  async put(path: string, bytes: Uint8Array, contentType: string): Promise<void> {
    this.putCalls += 1;
    if (this.failPut) throw new Error('put refused');
    this.files.set(path, { bytes: new Uint8Array(bytes), contentType });
  }

  async get(path: string): Promise<Uint8Array | null> {
    const found = this.files.get(path);
    return found ? new Uint8Array(found.bytes) : null;
  }

  async remove(path: string): Promise<void> {
    if (this.failRemove) throw new Error('remove refused');
    this.files.delete(path);
  }
}

class MemoryFileRecords implements FileRecordStore {
  rows: FileRecord[] = [];
  failInsert = false;

  async insertFile(record: FileRecord): Promise<FileRecord> {
    if (this.failInsert) throw new Error('insert refused');
    this.rows.push({ ...record });
    return { ...record };
  }

  async getFile(companyId: string, fileId: string): Promise<FileRecord | null> {
    const row = this.rows.find((r) => r.company_id === companyId && r.file_id === fileId);
    return row ? { ...row } : null;
  }
}

class StandInVerifier implements SessionVerifier {
  tokens = new Map<string, SessionClaims>();

  register(token: string, companyId: string, ownerId: string, role: 'owner' | 'member' = 'owner'): void {
    this.tokens.set(token, {
      company_id: companyId,
      owner_id: ownerId,
      role,
      expires_at: new Date(T0 + 3_600_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      app_on: true,
    });
  }

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    const claims = this.tokens.get(token);
    return claims ? { ok: true, claims } : { ok: false };
  }
}

function makeHarness() {
  const storage = new MemoryStorage();
  const files = new MemoryFileRecords();
  const verifier = new StandInVerifier();
  const clock = { now: T0 };
  const deps: FilesDeps = {
    verifier,
    storage,
    files,
    linkSecret: LINK_SECRET,
    now: () => clock.now,
  };
  const previewDeps: PreviewDeps = {
    verifier,
    storage,
    now: () => clock.now,
    frameOrigins: async () => ['https://cc-a.example.test'],
  };
  const handlers = makeFilesHandlers(() => deps);
  const preview = makePreviewHandler(() => previewDeps);
  verifier.register(TOKEN_A, COMPANY_A, OWNER_A, 'owner');
  verifier.register(TOKEN_B, COMPANY_B, OWNER_B, 'owner');
  verifier.register(TOKEN_MEMBER_A, COMPANY_A, MEMBER_A, 'member');
  return { storage, files, verifier, clock, deps, previewDeps, handlers, preview };
}

function sessionHeaders(token: string): Record<string, string> {
  return { [SESSION_HEADER]: token };
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function uploadRequest(input: {
  token?: string;
  bytes?: Uint8Array;
  name?: string;
  type?: string;
  fields?: Record<string, string>;
  omitFile?: boolean;
  cookieToken?: string;
}): Request {
  const form = new FormData();
  if (!input.omitFile) {
    const bytes = input.bytes ?? new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    form.set(
      'file',
      new File([bytes as unknown as BlobPart], input.name ?? 'design.png', { type: input.type ?? 'image/png' }),
    );
  }
  for (const [key, value] of Object.entries(input.fields ?? {})) form.set(key, value);
  const headers: Record<string, string> = {};
  if (input.token) headers[SESSION_HEADER] = input.token;
  if (input.cookieToken) {
    const cookie = encodeSessionCookie({ token: input.cookieToken, refresh_token: null });
    headers.cookie = `${SESSION_COOKIE}=${cookie}`;
  }
  return new Request(`${APP}/api/files`, { method: 'POST', headers, body: form });
}

async function upload(
  harness: ReturnType<typeof makeHarness>,
  input: Parameters<typeof uploadRequest>[0],
) {
  const res = await harness.handlers.upload(uploadRequest(input));
  return { res, json: await readJson(res) };
}

async function fetchFile(
  harness: ReturnType<typeof makeHarness>,
  linkUrl: string,
  fileId: string,
  token?: string,
): Promise<Response> {
  const headers = token ? sessionHeaders(token) : {};
  return harness.handlers.download(
    new Request(`${APP}${linkUrl}`, { method: 'GET', headers }),
    { params: Promise.resolve({ fileId }) },
  );
}

function previewUrl(campaign: string, page: string, revision: string | number): string {
  const query = new URLSearchParams({ campaign, page, revision: String(revision) });
  return `${APP}/api/preview?${query.toString()}`;
}

function previewRequest(
  campaign: string,
  page: string,
  revision: string | number,
  token?: string,
): Request {
  return new Request(previewUrl(campaign, page, revision), {
    method: 'GET',
    headers: token ? sessionHeaders(token) : {},
  });
}

// ---------------------------------------------------------------------------
// F108-A1 — no file without its company's session; a link ends after 60 seconds
// ---------------------------------------------------------------------------

test('F108-A1: no file is reached without a session for its company, and a link stops working after 60 seconds', async () => {
  const h = makeHarness();
  const bytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4, 5]);
  const uploaded = await upload(h, {
    token: TOKEN_A,
    bytes,
    name: 'draft-picture.png',
    type: 'image/png',
    fields: { company_id: COMPANY_B },
  });
  assert.equal(uploaded.res.status, 201);
  assert.equal(uploaded.json?.ok, true);
  const file = uploaded.json?.file as Record<string, unknown>;
  const link = uploaded.json?.link as Record<string, unknown>;
  assert.ok(file?.file_id);
  assert.equal(file?.file_name, 'draft-picture.png');
  assert.equal(file?.mime_type, 'image/png');
  assert.equal(file?.bytes, bytes.length);
  assert.ok(link?.url && typeof link.url === 'string');
  assert.equal(link?.expires_at, new Date(T0 + 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z'));

  const fileId = String(file.file_id);
  const linkUrl = String(link.url);
  assert.ok(linkUrl.startsWith(`/api/files/${fileId}?`));
  assert.equal(h.files.rows.length, 1);
  assert.equal(h.files.rows[0].company_id, COMPANY_A, 'the company comes from the session, never the form');
  assert.equal(h.files.rows[0].storage_path, uploadStoragePath(COMPANY_A, fileId));
  assert.ok(h.files.rows[0].storage_path.startsWith(`${COMPANY_A}/`));
  assert.equal(h.storage.files.has(`${COMPANY_B}/uploads/${fileId}`), false);

  // 59.999 seconds later the link still works for its own company.
  h.clock.now = T0 + 59_999;
  const own = await fetchFile(h, linkUrl, fileId, TOKEN_A);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'image/png');
  assert.equal(own.headers.get('cache-control')?.includes('no-store'), true);
  assert.equal(own.headers.get('x-robots-tag')?.includes('noindex'), true);
  assert.equal(own.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(new Uint8Array(await own.arrayBuffer()), bytes);

  // A cookie session works too (the top page).
  const cookie = encodeSessionCookie({ token: TOKEN_A, refresh_token: null });
  const withCookie = await h.handlers.download(
    new Request(`${APP}${linkUrl}`, { method: 'GET', headers: { cookie: `${SESSION_COOKIE}=${cookie}` } }),
    { params: Promise.resolve({ fileId }) },
  );
  assert.equal(withCookie.status, 200);
  await withCookie.arrayBuffer();

  // No session: refused, no file bytes.
  const none = await fetchFile(h, linkUrl, fileId);
  assert.equal(none.status, 401);
  const noneBody = await none.text();
  assert.equal(none.headers.get('set-cookie'), null);
  assert.equal(noneBody.includes('standin'), false);

  // Another company's session: not found, no file bytes.
  const other = await fetchFile(h, linkUrl, fileId, TOKEN_B);
  assert.equal(other.status, 404);
  const otherBody = await other.text();
  assert.equal((JSON.parse(otherBody) as Record<string, unknown>).refusal, 'not_found');
  assert.equal(otherBody.includes('standin'), false);

  // A tampered expiry does not extend the link.
  const tampered = linkUrl.replace(/expires=\d+/, (m) => `expires=${Number(m.slice(8)) + 60_000}`);
  const refusedTamper = await fetchFile(h, tampered, fileId, TOKEN_A);
  assert.equal(refusedTamper.status, 404);

  // At exactly 60 seconds the link stops working, even for its own company.
  h.clock.now = T0 + 60_000;
  const late = await fetchFile(h, linkUrl, fileId, TOKEN_A);
  assert.equal(late.status, 410);
  const lateJson = (await readJson(late)) as Record<string, unknown>;
  assert.equal(lateJson?.refusal, 'link_expired');
  assert.equal(lateJson?.message, LINK_EXPIRED_LINE);
  assert.equal(FILE_LINK_TTL_SECONDS, 60);

  // A page file is never given by a link at all.
  assert.throws(
    () => createFileLink({ file_id: fileId, company_id: COMPANY_A, kind: 'page' }, LINK_SECRET, T0),
    /preview route/i,
  );
});

// ---------------------------------------------------------------------------
// F108-A2 — the preview route answers "not found" with no session and with
// another company's session
// ---------------------------------------------------------------------------

test('F108-A2: the preview route answers not found with no session and with another company, and opens only for its own company', async () => {
  const h = makeHarness();
  const storedHtml = `<!doctype html><html><body><h1>${PRIVATE_MARKER}</h1><form><button>Send</button></form></body></html>`;
  const storedBytes = new TextEncoder().encode(storedHtml);
  const path = pageStoragePath(COMPANY_A, 'run_demo_1', 'page_demo_1', 3);
  await putCompanyFile(h.storage, COMPANY_A, path, storedBytes, 'text/html');

  // No session, well-formed preview address: not found.
  const noSession = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 3));
  assert.equal(noSession.status, 404);
  const noSessionJson = (await readJson(noSession)) as Record<string, unknown>;
  assert.equal(noSessionJson?.ok, false);
  assert.equal(noSessionJson?.refusal, 'not_found');
  assert.equal(noSessionJson?.message, NOT_FOUND_LINE);
  assert.match(String(noSessionJson?.message), /not found/i);
  assert.equal(JSON.stringify(noSessionJson).includes(PRIVATE_MARKER), false);
  assert.equal(noSession.headers.get('set-cookie'), null);
  assert.equal(noSession.headers.get('x-robots-tag'), null, 'no page is served to a caller with no session');

  // Another company's session: the same "not found", and no page bytes.
  const otherCompany = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 3, TOKEN_B));
  assert.equal(otherCompany.status, 404);
  const otherJson = (await readJson(otherCompany)) as Record<string, unknown>;
  assert.equal(otherJson?.refusal, 'not_found');
  assert.equal(otherJson?.message, NOT_FOUND_LINE);
  assert.equal(JSON.stringify(otherJson).includes(PRIVATE_MARKER), false);

  // A bad session is refused the same way; an invalid id never reaches storage.
  const badSession = await h.preview(
    new Request(previewUrl('run_demo_1', 'page_demo_1', 3), {
      method: 'GET',
      headers: sessionHeaders('not-a-session'),
    }),
  );
  assert.equal(badSession.status, 404);
  assert.equal(((await readJson(badSession)) ?? {}).refusal, 'not_found');
  const traversal = await h.preview(previewRequest('..', 'page_demo_1', 3, TOKEN_A));
  assert.equal(traversal.status, 404);

  // The malformed-address route still refuses an anonymous caller (F96-A7 walk).
  const bare = await h.preview(new Request(`${APP}/api/preview`, { method: 'GET' }));
  assert.equal(bare.status, 401);
  assert.equal(((await readJson(bare)) ?? {}).refusal, 'no_session');

  // Its own company's session gets the draft in the locked preview copy.
  const own = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 3, TOKEN_A));
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(own.headers.get('cache-control')?.includes('no-store'), true);
  assert.equal(own.headers.get('pragma'), 'no-cache');
  assert.match(own.headers.get('x-robots-tag') ?? '', /noindex/i);
  assert.match(own.headers.get('x-robots-tag') ?? '', /nofollow/i);
  assert.equal(own.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(own.headers.get('x-content-type-options'), 'nosniff');
  const csp = own.headers.get('content-security-policy') ?? '';
  assert.match(csp, /sandbox allow-scripts/);
  assert.match(csp, /frame-ancestors 'self' https:\/\/cc-a\.example\.test/);
  assert.equal(csp.includes('allow-same-origin'), false);
  assert.equal(own.headers.get('set-cookie'), null);
  const body = await own.text();
  assert.ok(body.includes(PRIVATE_MARKER));
  assert.ok(body.includes(PREVIEW_FORM_GUARD_SCRIPT));
  assert.ok(body.includes('"fs80-form-blocked"'));
  assert.equal(body.includes('allow-same-origin'), false);

  // The stored revision is untouched: the guard exists only in the preview copy.
  const storedAfter = h.storage.files.get(path)?.bytes ?? new Uint8Array();
  assert.deepEqual(storedAfter, storedBytes);
  assert.equal(new TextDecoder().decode(storedAfter).includes('fs80-form-blocked'), false);

  // Another revision is not found.
  const missing = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 4, TOKEN_A));
  assert.equal(missing.status, 404);
  assert.equal(((await readJson(missing)) ?? {}).refusal, 'not_found');
});

// ---------------------------------------------------------------------------
// F108-A3 — no route in the app returns a page file to a caller with no session
// (a test walks every route)
// ---------------------------------------------------------------------------

function walkFiles(dir: string, skip: string[] = []): string[] {
  const found: string[] = [];
  if (!existsSync(dir)) return found;
  for (const name of readdirSync(dir)) {
    if (skip.includes(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) found.push(...walkFiles(full, skip));
    else found.push(full);
  }
  return found;
}

function routePathFromFile(file: string): string {
  const rel = relative(appDir, dirname(file)).split('\\').join('/');
  return '/' + rel.replace(/\[[^\]]+\]/g, 'test');
}

test('F108-A3: a walk of every route in the app returns no page file to a caller with no session', async () => {
  const routeFiles = walkFiles(appDir, ['node_modules'])
    .filter((file) => /\/route\.[jt]sx?$/.test(file))
    .sort();
  assert.ok(routeFiles.length >= 6, 'the walk finds the routes');
  const seen = new Set<string>();
  const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'HEAD'];

  for (const file of routeFiles) {
    const routePath = routePathFromFile(file);
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    const methods = httpMethods.filter((method) => typeof mod[method] === 'function');
    assert.ok(methods.length > 0, `${routePath} exports at least one HTTP method`);
    for (const method of methods) {
      seen.add(`${method} ${routePath}`);
      const handler = mod[method] as (request: Request, context: unknown) => Promise<Response>;
      const request = new Request(`${APP}${routePath}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'GET' || method === 'HEAD' ? undefined : '{}',
      });
      let response: Response;
      try {
        response = await handler(request, { params: Promise.resolve({}) });
      } catch (error) {
        assert.fail(`${method} ${routePath} threw for an anonymous caller: ${String(error)}`);
      }
      const body = await response.text();
      const headers = JSON.stringify([...response.headers.entries()]);
      assert.equal(body.includes(PRIVATE_MARKER), false, `${method} ${routePath}: no page file in body`);
      assert.equal(headers.includes(PRIVATE_MARKER), false, `${method} ${routePath}: no page file in headers`);
      if (isPublicApiMethod(routePath, method)) continue;
      assert.ok(
        response.status === 401 || response.status === 403 || response.status === 404,
        `${method} ${routePath} refuses a caller with no session (got ${response.status})`,
      );
      assert.equal(response.headers.get('set-cookie'), null, `${method} ${routePath} sets no cookie`);
    }
  }

  assert.ok(seen.has('GET /api/preview'), 'walk covers GET /api/preview');
  assert.ok(seen.has('POST /api/files'), 'walk covers POST /api/files');
  assert.ok(seen.has('GET /api/files/test'), 'walk covers GET /api/files/[fileId]');
  for (const outside of ['GET /q/test/steps', 'GET /health/today', 'GET /admin/who-looked', 'GET /admin/actions/test']) {
    assert.ok(seen.has(outside), `walk covers ${outside}`);
  }

  // The preview route with a real address and no session returns not found,
  // never the stale page bytes that are sitting in storage.
  const h = makeHarness();
  const path = pageStoragePath(COMPANY_A, 'run_demo_1', 'page_demo_1', 3);
  await putCompanyFile(
    h.storage,
    COMPANY_A,
    path,
    new TextEncoder().encode(`<html><body>${PRIVATE_MARKER}</body></html>`),
    'text/html',
  );
  const denied = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 3));
  assert.equal(denied.status, 404);
  const deniedBody = await denied.text();
  assert.equal(deniedBody.includes(PRIVATE_MARKER), false);
});

// ---------------------------------------------------------------------------
// F108-A4 — no ad link, split test, redirect or Convert & Flow setting ever
// points at the app's address. The search of the engine's link builder runs on
// the pinned pack: engine/tests/F95/pack_checks.py, _check_link_builder.
// ---------------------------------------------------------------------------

test('F108-A4: the app\'s own file links are relative and name no app address', () => {
  const filesSource = readFileSync(join(webRoot, 'src/lib/files.ts'), 'utf8');
  assert.equal(/APP_ADDRESS|NEXT_PUBLIC_APP_URL/.test(filesSource), false);
  assert.match(filesSource, /url: `\/api\/files\//);
});

// ---------------------------------------------------------------------------
// F108-A5 — too big or refused type is turned away with a plain line
// ---------------------------------------------------------------------------

test('F108-A5: an upload over the size limit or of a refused type is turned away with a plain line', async () => {
  const h = makeHarness();
  const bytes = new Uint8Array([137, 80, 78, 71]);

  // Over the limit: refused before anything is stored or recorded.
  const tooBig = new Uint8Array(MAX_UPLOAD_BYTES + 1);
  const big = await upload(h, { token: TOKEN_A, bytes: tooBig, name: 'huge.png', type: 'image/png' });
  assert.equal(big.res.status, 413);
  assert.equal(big.json?.ok, false);
  assert.equal(big.json?.refusal, 'file_too_large');
  assert.equal(big.json?.message, TOO_LARGE_LINE);
  assert.match(String(big.json?.message), /too large/i);
  assert.equal(h.files.rows.length, 0);
  assert.equal(h.storage.putCalls, 0);

  // A refused type: HTML, SVG, a program, and an empty type all get the plain line.
  for (const [type, name] of [
    ['text/html', 'page.html'],
    ['image/svg+xml', 'vector.svg'],
    ['application/x-msdownload', 'tool.exe'],
    ['', 'unknown'],
  ] as const) {
    const refused = await upload(h, { token: TOKEN_A, bytes, name, type });
    assert.equal(refused.res.status, 415, `${type} is refused`);
    assert.equal(refused.json?.ok, false);
    assert.equal(refused.json?.refusal, 'file_type_refused');
    assert.equal(refused.json?.message, TYPE_REFUSED_LINE);
    assert.match(String(refused.json?.message), /not accepted/i);
  }
  assert.equal(h.files.rows.length, 0);
  assert.equal(h.storage.putCalls, 0);

  // A missing file field is a plain request to choose one.
  const missing = await upload(h, { token: TOKEN_A, omitFile: true });
  assert.equal(missing.res.status, 400);
  assert.equal(missing.json?.refusal, 'bad_request');
  assert.equal(typeof missing.json?.message, 'string');

  // An accepted picture and an accepted PDF are stored and linked.
  const png = await upload(h, { token: TOKEN_MEMBER_A, bytes, name: 'picture.png', type: 'image/png' });
  assert.equal(png.res.status, 201);
  assert.ok(ALLOWED_UPLOAD_TYPES.includes('application/pdf'));
  assert.equal((ALLOWED_UPLOAD_TYPES as readonly string[]).includes('text/html'), false);
  const pdfBytes = new TextEncoder().encode('%PDF-1.4 stand-in');
  const pdf = await upload(h, {
    token: TOKEN_A,
    bytes: pdfBytes,
    name: 'brief.pdf',
    type: 'application/pdf',
  });
  assert.equal(pdf.res.status, 201);
  const pdfFile = pdf.json?.file as Record<string, unknown>;
  const pdfLink = pdf.json?.link as Record<string, unknown>;
  assert.equal(pdfFile?.mime_type, 'application/pdf');
  const served = await fetchFile(h, String(pdfLink.url), String(pdfFile.file_id), TOKEN_A);
  assert.equal(served.status, 200);
  assert.equal(served.headers.get('content-type'), 'application/pdf');
  assert.match(served.headers.get('content-disposition') ?? '', /^inline;/);
  assert.deepEqual(new Uint8Array(await served.arrayBuffer()), pdfBytes);
  assert.equal(h.files.rows.length, 2);

  // No session refuses an upload before the form is read.
  const anonymous = await h.handlers.upload(uploadRequest({ bytes, name: 'x.png', type: 'image/png' }));
  assert.equal(anonymous.status, 401);
});

// ---------------------------------------------------------------------------
// F109-A4 — a frozen company's live session reaches no file
// ---------------------------------------------------------------------------

test('F109-A4: a session that was live when its company was frozen can no longer upload, download or preview', async () => {
  const h = makeHarness();
  const bytes = new Uint8Array([137, 80, 78, 71]);
  const before = await upload(h, { token: TOKEN_A, bytes });
  const { file, link } = before.json as { file: { file_id: string }; link: { url: string } };
  await putCompanyFile(h.storage, COMPANY_A, pageStoragePath(COMPANY_A, 'run_demo_1', 'page_demo_1', 1), bytes, 'text/html');
  assert.equal((await fetchFile(h, link.url, file.file_id, TOKEN_A)).status, 200);
  assert.equal((await h.preview(previewRequest('run_demo_1', 'page_demo_1', 1, TOKEN_A))).status, 200);

  const puts = h.storage.putCalls;
  for (const appOn of [false, undefined]) {
    h.verifier.tokens.set(TOKEN_A, { ...h.verifier.tokens.get(TOKEN_A)!, app_on: appOn });
    assert.equal((await upload(h, { token: TOKEN_A, bytes })).res.status, 404);
    assert.equal((await fetchFile(h, link.url, file.file_id, TOKEN_A)).status, 404);
    assert.equal((await h.preview(previewRequest('run_demo_1', 'page_demo_1', 1, TOKEN_A))).status, 404);
  }
  assert.equal(h.storage.putCalls, puts, 'nothing more was stored');
});

// ---------------------------------------------------------------------------
// Company folder, path safety and the database wall (U2, U14)
// ---------------------------------------------------------------------------

test('files stay inside one private folder per company and page files are never linked', async () => {
  assert.equal(isSafeId('run-a:solo:A'), true);
  for (const bad of ['../secret', 'a/b', 'a\\b', '.hidden', 'page.html', 'page.htm', '', 'a b']) {
    assert.equal(isSafeId(bad), false, `${JSON.stringify(bad)} is not a safe id`);
  }
  assert.throws(() => uploadStoragePath(COMPANY_A, '../escape'));
  assert.throws(() => pageStoragePath(COMPANY_A, 'run_demo_1', 'page_demo_1', 0));

  const storage = new MemoryStorage();
  const bytes = new TextEncoder().encode('<html></html>');
  const pathA = pageStoragePath(COMPANY_A, 'run_demo_1', 'page_demo_1', 1);
  assert.ok(pathA.startsWith(`${COMPANY_A}/`));
  await assert.rejects(() =>
    putCompanyFile(storage, COMPANY_A, pathA.replace(COMPANY_A, COMPANY_B), bytes, 'text/html'),
  );
  await putCompanyFile(storage, COMPANY_A, pathA, bytes, 'text/html');
  assert.equal(storage.files.has(pathA), true);

  // The page file is read only through the preview route, with the same company.
  const h = makeHarness();
  await putCompanyFile(h.storage, COMPANY_A, pathA, bytes, 'text/html');
  const refused = await h.preview(previewRequest('run_demo_1', 'page_demo_1', 1, TOKEN_B));
  assert.equal(refused.status, 404);
  assert.equal(refused.headers.get('x-robots-tag'), null);
  await refused.text();

  // A stored record of another company cannot be served by id either.
  const record = {
    file_id: '33333333-3333-4333-8333-333333333333',
    company_id: COMPANY_A,
    storage_path: `${COMPANY_A}/uploads/33333333-3333-4333-8333-333333333333`,
    file_name: 'x.png',
    mime_type: 'image/png',
    bytes: bytes.length,
    kind: 'upload' as const,
    created_by: OWNER_A,
    created_at: '2026-12-23T12:00:00Z',
  };
  h.files.rows.push(record);
  h.storage.files.set(record.storage_path, { bytes, contentType: 'image/png' });
  const link = createFileLink(record, LINK_SECRET, T0);
  const wrongCompany = await fetchFile(h, link.url, record.file_id, TOKEN_B);
  assert.equal(wrongCompany.status, 404);
  await wrongCompany.text();
});

// ---------------------------------------------------------------------------
// Builder checks: owned paths, migration and no operator path
// ---------------------------------------------------------------------------

test('builder checks: owned paths exist, parse, hold no operator path, and the migration has the wall and private bucket', () => {
  const ownedFiles = [
    join(webRoot, 'src/lib/files.ts'),
    join(appDir, 'api/files/route.ts'),
    join(appDir, 'api/files/[fileId]/route.ts'),
    join(appDir, 'api/preview/route.ts'),
    migrationPath,
    join(webRoot, 'tests/unit/files.test.ts'),
  ];
  for (const file of ownedFiles) assert.equal(existsSync(file), true, `${relative(repoRoot, file)} exists`);

  const operatorPath = new RegExp('/(' + ['Volumes', 'Users'].join('|') + ')/');
  const found = [
    ...walkFiles(join(appDir, 'api/files')),
    ...walkFiles(join(appDir, 'api/preview')),
    join(webRoot, 'src/lib/files.ts'),
    migrationPath,
    join(webRoot, 'tests/unit/files.test.ts'),
  ];
  for (const file of found) {
    const source = readFileSync(file, 'utf8');
    assert.equal(operatorPath.test(source), false, `${relative(repoRoot, file)} holds no absolute operator path`);
  }

  const sql = readFileSync(migrationPath, 'utf8');
  assert.match(sql, /create table if not exists public\.files/);
  assert.match(sql, /company_id uuid not null/);
  assert.match(sql, /alter table public\.files enable row level security/);
  assert.match(sql, /create policy files_company_isolation on public\.files for all to authenticated using \(company_id = public\.app_company_id\(\)\)/);
  assert.match(sql, /create policy files_worker_isolation on public\.files for all to worker using \(company_id = public\.worker_company_id\(\)\)/);
  assert.match(sql, /check \(storage_path like company_id::text \|\| '\/%'\)/);
  assert.ok(sql.includes(`'${FILES_BUCKET}'`), 'the SQL bucket matches the app bucket');
  assert.match(sql, /values \('funnel-studio-files', 'funnel-studio-files', false\)/);
  assert.match(sql, /on conflict \(id\) do nothing/);
  assert.match(sql, /if exists \(select 1 from information_schema\.schemata where schema_name = 'storage'\)/);

  // The preview copy is pure: the stored HTML is never mutated.
  const original = '<html><body>kept</body></html>';
  const copy = previewHtml(original);
  assert.equal(original, '<html><body>kept</body></html>');
  assert.ok(copy.includes(PREVIEW_FORM_GUARD_SCRIPT));
  assert.equal(copy.includes('kept'), true);
});

// ---------------------------------------------------------------------------
// SEEIT — the pages, pictures and quiz steps the engine kept
// ---------------------------------------------------------------------------

function engineHarness() {
  const h = makeHarness();
  const RUN = 'run:demo_1';
  const PAGE = `${RUN}:solo:A`;
  const QUIZ = `${RUN}:quiz`;
  const kept = `runs/${COMPANY_A}/run+demo_1/`;
  const key = `companies/${COMPANY_A}/runs/${RUN}/`;
  const records: Record<string, Record<string, unknown>> = {
    [`page_revision|${PAGE}|3`]: {
      html_file: `${kept}solo/A/r3.html`,
      pictures: [{ view: 'phone', file: `${kept}solo/A/r3-390.png` }, { view: 'desktop', file: `${kept}solo/A/r3-1440.png` }],
      look_receipt: { status: 'blocked', round: 3, failing_lines: ['The heading is too small.'], automatic_fails: [] },
    },
    // A stored path that leaves the run's folder, or names another company, opens nothing.
    [`page_revision|${PAGE}|4`]: {
      html_file: `${kept}../../../${COMPANY_B}/runs/run_b/r1.html`,
      pictures: [{ view: 'phone', file: `runs/${COMPANY_B}/run_b/r1.png` }],
    },
    [`skill06_install|${PAGE}:r3|1`]: { pictures: [{ view: 'phone', file: `${kept}solo/live-A-r3-390.png` }] },
    [`placed_picture|${RUN}:old|2`]: { pictures: [{ view: 'desktop', file: `${kept}placed/old-r2-1440.png` }] },
    [`page_checks|${PAGE}:r3|1`]: { measured_checks: [{ check_name: 'Page check', passed: true, detail: null }] },
    [`quiz|${QUIZ}|2`]: { questions: [{ id: 'q1' }] },
  };
  const upload = (media_id: string, file: string, state = 'complete') => ({ state, picture: { media_id, file } });
  const media: Record<string, Record<string, unknown>> = {
    media_kept: upload('media_kept', `${kept}creative/ad.png`),
    media_own_folder: upload('media_own_folder', 'creative/ad.png'),
    media_waiting: upload('media_waiting', `${kept}creative/ad.png`, 'sent'),
    media_other_id: upload('mediaXother_id', `${kept}creative/ad.png`),
    media_foreign: upload('media_foreign', `runs/${COMPANY_B}/run_b/r1.png`),
    media_climbs: upload('media_climbs', `../../../${COMPANY_B}/runs/run_b/r1.png`),
  };
  const bytes = (text: string) => new TextEncoder().encode(text);
  const files = new Map<string, Uint8Array>([
    [`${key}solo/A/r3.html`, bytes(`<html><body>${PRIVATE_MARKER}</body></html>`)],
    [`${key}solo/A/r3-390.png`, bytes('phone picture')],
    [`${key}solo/live-A-r3-390.png`, bytes('live phone picture')],
    [`${key}placed/old-r2-1440.png`, bytes('placed page picture')],
    [`${key}creative/ad.png`, bytes('ad picture')],
    [`${key}quiz-view/run_demo_1_quiz/q1/r2.html`, bytes('<html><body>Step one</body></html>')],
    [`companies/${COMPANY_B}/runs/run_b/r1.html`, bytes('other company')],
    [`companies/${COMPANY_B}/runs/run_b/r1.png`, bytes('other company')],
  ]);
  const engine: EngineFiles = {
    async record(companyId, kind, recordId, revision) {
      if (companyId !== COMPANY_A) return null;
      const name = Object.keys(records).find((entry) => entry.startsWith(`${kind}|${recordId}|${revision ?? ''}`));
      return name ? { run_id: RUN, body: records[name] } : null;
    },
    media: async (companyId, id) => (companyId === COMPANY_A && media[id] ? { run_id: RUN, body: media[id] } : null),
    file: async (path) => files.get(path) ?? null,
  };
  h.deps.engine = engine;
  h.previewDeps.engine = engine;
  const picture = (ref: string, token?: string) => fetchFile(h, `/api/files/${encodeURIComponent(ref)}`, ref, token);
  const page = (campaign: string, name: string, revision: number, token?: string, part = '') =>
    h.preview(new Request(previewUrl(campaign, name, revision) + part, { headers: token ? sessionHeaders(token) : {} }));
  return { RUN, PAGE, QUIZ, picture, page };
}

test('SEEIT: an engine file name gives a place inside its own company and run folder, or none', () => {
  const run = 'run:demo_1';
  const folder = `runs/${COMPANY_A}/run+demo_1`;
  assert.equal(engineFileKey(COMPANY_A, run, `${folder}/solo/A/r3.html`), `companies/${COMPANY_A}/runs/${run}/solo/A/r3.html`);
  assert.equal(engineFileKey(COMPANY_A, run, `${folder}/../../../${COMPANY_B}/runs/run_b/r1.html`), null, 'a path that climbs out');
  assert.equal(engineFileKey(COMPANY_A, run, `runs/${COMPANY_B}/run_b/r1.png`), null, 'another company\'s file');
  assert.equal(engineFileKey(COMPANY_A, run, `${folder}/..\\..\\r1.html`), null, 'a backslash');
  assert.equal(engineFileKey(COMPANY_A, 'run_1:..', `runs/${COMPANY_A}/run_1+../r1.html`), null, 'a run id that climbs');
});

test('SEEIT: the engine\'s page pictures open for their own company only, and never outside its run folder', async () => {
  const { PAGE, picture } = engineHarness();
  const own = await picture(`${PAGE}:r3:phone`, TOKEN_A);
  assert.equal(own.status, 200);
  assert.equal(own.headers.get('content-type'), 'image/png');
  assert.equal(own.headers.get('cache-control')?.includes('no-store'), true);
  assert.equal(await own.text(), 'phone picture');
  assert.equal(await (await picture(`${PAGE}:r3:live_phone`, TOKEN_A)).text(), 'live phone picture');

  assert.equal(await (await picture('run:demo_1:old:r2:placed_desktop', TOKEN_A)).text(), 'placed page picture');

  assert.equal((await picture('run:demo_1:old:r2:placed_desktop', TOKEN_B)).status, 404);
  assert.equal((await picture(`${PAGE}:r3:phone`)).status, 401);
  assert.equal((await picture(`${PAGE}:r3:phone`, TOKEN_B)).status, 404);
  assert.equal((await picture(`${PAGE}:r4:phone`, TOKEN_A)).status, 404, 'another company\'s file');
  assert.equal((await picture(`${PAGE}:r3:desktop`, TOKEN_A)).status, 404, 'a file that is not kept');
  assert.equal((await picture('some_other_file', TOKEN_A)).status, 404);
});

test('PICTURE-OPENS: a media library id opens its stored picture for its own company only', async () => {
  const { picture } = engineHarness();
  for (const id of ['media_kept', 'media_own_folder']) {
    const own = await picture(id, TOKEN_A);
    assert.equal(own.status, 200, id);
    assert.equal(own.headers.get('content-type'), 'image/png');
    assert.equal(await own.text(), 'ad picture');
    assert.equal((await picture(id)).status, 401);
    assert.equal((await picture(id, TOKEN_B)).status, 404);
  }
  for (const id of ['media_waiting', 'media_other_id', 'media_foreign', 'media_climbs', 'media_none']) {
    assert.equal((await picture(id, TOKEN_A)).status, 404, id);
  }
});

test('SEEIT: the preview opens the engine\'s page, its checks and a quiz step for their own company only', async () => {
  const { RUN, PAGE, QUIZ, page } = engineHarness();
  for (const name of [PAGE, 'solo:A']) {
    const opened = await page(RUN, name, 3, TOKEN_A);
    assert.equal(opened.status, 200);
    assert.ok((await opened.text()).includes(PRIVATE_MARKER));
  }
  const step = await page('run', 'demo_1:quiz:q1', 2, TOKEN_A); // as the editor splits <quiz>:<step>
  assert.ok((await step.text()).includes('Step one'));
  assert.equal((await page('run', 'demo_1:quiz:q1', 9, TOKEN_A)).status, 404);
  assert.equal((await page(RUN, PAGE, 4, TOKEN_A)).status, 404, 'a path that climbs out');

  const checks = await page(RUN, PAGE, 3, TOKEN_A, '&part=checks');
  assert.deepEqual((await readJson(checks))?.checks, {
    revision: 3,
    measured_checks: [{ check_name: 'Page check', passed: true, detail: null }],
    look: 'blocked',
    look_lines: ['The heading is too small.'],
  });
  for (const part of ['', '&part=checks']) {
    assert.equal((await page(RUN, PAGE, 3, undefined, part)).status, 404);
    assert.equal((await page(RUN, PAGE, 3, TOKEN_B, part)).status, 404);
  }
  assert.equal((await page('run', `demo_1:${QUIZ.split(':').pop()}:q1`, 2, TOKEN_B)).status, 404);
});

test('SEEIT: the engine\'s records are asked for by company, and a row of another company is not used', async () => {
  const asked: unknown[][] = [];
  const row = (owner: string) => ({
    client_id: COMPANY_A,
    text: JSON.stringify({ client_id: owner, run_id: 'run_1', body: { html_file: 'kept' } }),
  });
  let rows = [row(COMPANY_A)];
  const query: Record<string, unknown> = {};
  for (const step of ['schema', 'from', 'select', 'eq', 'like', 'order']) {
    query[step] = (...args: unknown[]) => {
      asked.push([step, ...args]);
      return query;
    };
  }
  query.limit = async () => ({ data: rows, error: null });
  const engine = new SupabaseEngineFiles(query as never, new MemoryStorage());
  assert.deepEqual(await engine.record(COMPANY_A, 'page_revision', 'run_1:solo:A', 3), { run_id: 'run_1', body: { html_file: 'kept' } });
  assert.deepEqual(asked.filter(([step]) => step === 'eq'), [
    ['eq', 'client_id', COMPANY_A],
    ['eq', 'kind', 'page_revision'],
    ['eq', 'record_id', 'run_1:solo:A'],
    ['eq', 'revision', 3],
  ]);
  rows = [row(COMPANY_B)];
  assert.equal(await engine.record(COMPANY_A, 'page_revision', 'run_1:solo:A', 3), null);
  asked.length = 0;
  assert.equal(await engine.media(COMPANY_A, 'media_1'), null, 'a row of another company is not used');
  rows = [row(COMPANY_A)];
  assert.ok(await engine.media(COMPANY_A, 'media_1'));
  assert.deepEqual(asked.filter(([step]) => step === 'eq' || step === 'like').slice(0, 3), [
    ['eq', 'client_id', COMPANY_A],
    ['eq', 'kind', 'media_upload'],
    ['like', 'text', '%"media_id":"media\\_1"%'],
  ]);
});

test('SEEIT: the real files and preview routes are given the engine reader, on the company-files bucket and the engine schema', async () => {
  const saved = { fetch: globalThis.fetch, url: process.env.NEXT_PUBLIC_SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
  const asked: string[] = [];
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://supabase.example.test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'standin-server-value';
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input as RequestInfo, init);
    const path = new URL(request.url).pathname;
    asked.push(`${request.method} ${path} ${request.headers.get('accept-profile') ?? ''}`.trim());
    if (path.startsWith('/rest/')) return new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } });
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  }) as typeof fetch;
  try {
    const picture = `companies/${COMPANY_A}/runs/run_1/solo/A/r3-390.png`;
    for (const deps of [getFilesDeps(), getPreviewDeps()]) {
      assert.deepEqual(await deps?.engine?.file(picture), new Uint8Array([1, 2, 3]));
      assert.equal(await deps?.engine?.record(COMPANY_A, 'page_revision', 'run_1:solo:A', 3), null);
    }
    const wanted = [`GET /storage/v1/object/company-files/${picture}`, 'GET /rest/v1/records ufa'];
    assert.deepEqual(asked, [...wanted, ...wanted]);
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [name, value] of [['NEXT_PUBLIC_SUPABASE_URL', saved.url], ['SUPABASE_SERVICE_ROLE_KEY', saved.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('F65-A1: files and previews answer not found for a company whose app is off', async () => {
  const h = makeHarness();
  const headers = sessionHeaders(TOKEN_A);
  const path = `https://app.example.test/api/preview?campaign=run_a&page=page_a&revision=1`;
  await h.storage.put(pageStoragePath(COMPANY_A, 'run_a', 'page_a', 1), new TextEncoder().encode('<p>Page</p>'), 'text/html');
  assert.equal((await h.preview(new Request(path, { headers }))).status, 200, 'the page opens while the app is on');

  h.verifier.tokens.get(TOKEN_A)!.app_on = false;
  assert.equal((await h.preview(new Request(path, { headers }))).status, 404);
  assert.equal((await h.preview(new Request('https://app.example.test/api/preview', { headers }))).status, 404);
  assert.equal((await h.handlers.upload(uploadRequest({ token: TOKEN_A }))).status, 404);
  const download = await h.handlers.download(new Request('https://app.example.test/api/files/file_a', { headers }), {
    params: Promise.resolve({ fileId: 'file_a' }),
  });
  assert.equal(download.status, 404);
});
