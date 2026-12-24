import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import '../setup/safe-assert';
import { FakeElement, installFakeDom } from '../setup/fake-dom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

import { getBrainDeps, makeBrainHandlers } from '../../src/app/api/brain/route-factory';
import { POST as addKnowledgeFileRoute } from '../../src/app/api/library/files/route';
import { getLibraryDeps, makeLibraryHandlers } from '../../src/app/api/library/route-factory';
import { BrainHost } from '../../src/app/brain/brain-host';
import { SESSION_HEADER } from '../../src/lib/auth/session-constants';
import type { BrainToolView } from '../../src/lib/brain';
import { getFilesDeps, makeFilesHandlers, MAX_UPLOAD_BYTES } from '../../src/lib/files';
import type { LibraryView } from '../../src/lib/library';

// F86 and F87 with their production wiring (getBrainDeps, getLibraryDeps, getFilesDeps). Only the network
// stands in: the database's web address and the engine's.

type Row = Record<string, any>;

const APP = 'https://app.example.test';
const DB = 'https://project.supabase.example';
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const OWNER = 'a0000000-0000-4000-8000-000000000001';
const T = '2026-12-23T10:00:00Z';

function tokenFor(companyId: string, role = 'owner'): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = { sub: OWNER, exp: Math.floor(Date.now() / 1000) + 3600, app_metadata: { company_id: companyId, company_role: role } };
  return `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}.${Buffer.from('stand-in').toString('base64url')}`;
}

const OFFER = (run: string, name: string, facts: Row[] = []): Row => ({
  client_id: A, kind: 'offer', run_id: run, revision: 1,
  body: { name, primary_action: 'Register', quality_outcome: 'Attended', terms: 'none', restricted_category: null, confirmed: true, facts },
});
const fact = (name: string, value: string, state = 'confirmed'): Row => ({ name, value, source: 'owner answer', state });

const NAMES = ['NEXT_PUBLIC_SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'APP_ADDRESS', 'UFA_ENGINE_SECRET'] as const;
const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
const realFetch = globalThis.fetch;
// Node 20 has no WebSocket and the Supabase client will not start without one.
(globalThis as unknown as Row).WebSocket ??= class {};

let tables: Record<string, Row[]>;
let abilities: Row | null;
let records: Row[];
let engineAsked: Row[];

async function network(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);
  if (url.href === `${APP}/api/engine`) {
    const body = (await request.json()) as Row;
    engineAsked.push(body);
    if (!abilities) return new Response('no', { status: 503 });
    return Response.json(body.op === 'abilities' ? abilities : { records: records.filter((row) => body.kinds.includes(row.kind)) });
  }
  assert.equal(url.origin, DB, `nothing else is called: ${url.href}`);
  if (url.pathname === '/auth/v1/user') return Response.json({ id: OWNER, aud: 'authenticated' });
  if (url.pathname.startsWith('/storage/')) return Response.json({ Key: 'stored', Id: 'stored' });
  const rows = (tables[url.pathname.split('/').pop() as string] ??= []);
  let found = rows.filter((row) =>
    [...url.searchParams].every(([column, rule]) =>
      rule.startsWith('eq.') ? String(row[column]) === rule.slice(3) : rule === 'is.null' ? (row[column] ?? null) === null : true,
    ),
  );
  if (request.method === 'POST') {
    found = [{ removed_at: null, created_at: T, ...((await request.json()) as Row) }];
    rows.push(...found);
  }
  return Response.json(request.headers.get('accept')?.includes('pgrst.object') ? found[0] : found);
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = DB;
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'stand-in-service-key';
  process.env.APP_ADDRESS = APP;
  process.env.UFA_ENGINE_SECRET = 'stand-in-engine-secret';
  tables = {
    companies: [{ company_id: A, app_on: true }, { company_id: B, app_on: true }],
    caf_connections: [{ company_id: A, state: 'linked', note: null, last_worked_at: T, linked_at: T, updated_at: T }],
    notes: [{ id: 'c0000000-0000-4000-8000-000000000001', company_id: A, author_id: OWNER, scope: 'company', text: 'We close on Mondays.', created_at: T, updated_at: T }],
  };
  abilities = {
    capability_report: {
      client_id: A,
      operations: [
        ...['page.build', 'page.check', 'records.read'].map((operation) => ({ operation, state: 'available' })),
        ...['page.install', 'picture.make'].map((operation) => ({ operation, state: 'unknown' })),
      ],
    },
    pack_skills: [{ skill: '71-blackceo-signature-page', ready: true }, { skill: '06-ghl-install-pages', ready: true }],
    design_linked: true,
  };
  records = [
    { client_id: A, kind: 'binding', ad_account_id: 'act_1' },
    { client_id: A, kind: 'destination', run_id: 'run_a', target: { kind: 'booking' } },
    OFFER('run_a', 'Evening class', [fact('checkout_link', 'https://pay.example.com/evening')]),
  ];
  engineAsked = [];
  globalThis.fetch = network as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const name of NAMES) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
});

const ask = (path: string, companyId = A, init: RequestInit = {}, role?: string) =>
  new Request(`${APP}${path}`, { ...init, headers: { ...(init.headers as Row), 'x-fs-frame': '1', [SESSION_HEADER]: tokenFor(companyId, role) } });

async function toolsOf(companyId = A): Promise<{ states: Row; body: Row }> {
  const answer = await makeBrainHandlers(getBrainDeps).snapshot(ask('/api/brain', companyId));
  assert.equal(answer.status, 200);
  const body = (await answer.json()) as Row;
  return { states: Object.fromEntries((body.tools as BrainToolView[]).map((tool) => [tool.kind, tool.state])), body };
}

test('F86: the wired Brain reads each linked tool as Linked, for the session company only', async () => {
  assert.deepEqual((await toolsOf()).states, {
    convert_and_flow: 'linked',
    google_tag_manager: 'linked',
    media_tools: 'not_linked',
    ad_accounts: 'linked',
    calendar_links: 'linked',
    payment_links: 'linked',
    figma: 'linked',
  });
  assert.ok(engineAsked.every((body) => body.company_id === A));

  tables.caf_connections[0].state = 'needs_attention';
  records = [OFFER('run_a', 'Evening class', [fact('booking_link', 'https://book.example.com', 'unconfirmed')])];
  Object.assign(abilities as Row, { capability_report: null, design_linked: false });
  const { states } = await toolsOf();
  assert.equal(states.convert_and_flow, 'needs_attention');
  assert.deepEqual([states.ad_accounts, states.calendar_links, states.payment_links, states.figma], Array(4).fill('not_linked'));
});

test('F86: an engine that does not answer, or answers for another company, hides no note and claims no link state', async () => {
  const another = { ...(abilities as Row), capability_report: { client_id: B, operations: [] } };
  for (const answer of [null, another]) {
    abilities = answer;
    const { body } = await toolsOf();
    assert.deepEqual(body.tools, []);
    assert.match(body.tools_message, /engine did not answer/);
    assert.deepEqual(body.notes.map((note: Row) => note.text), ['We close on Mondays.']);
  }
});

test('F87: the wired library reads the report, the pack skills, the newest offer, its audiences and the brand', async () => {
  records = [
    OFFER('run_old', 'Old class'),
    { client_id: A, kind: 'audience_set', run_id: 'run_old', body: { status: 'confirmed', audiences: [{ tag: 'x', name: 'Old', angle: 'Old' }] } },
    { client_id: A, kind: 'audience_set', run_id: 'run_a', body: { status: 'proposed', audiences: [{ tag: 'new', name: 'New authors', angle: 'finish the book' }] } },
    OFFER('run_a', 'Evening class', [fact('brand_colour', '#112233'), fact('tone_of_writing', 'Warm')]),
  ];
  const library = makeLibraryHandlers(getLibraryDeps);
  const answer = await library.get(ask('/api/library'));
  assert.equal(answer.status, 200);
  const view = (await answer.json()) as LibraryView;
  assert.deepEqual([view.skills[0].name, view.skills[0].state], ['Make a page', 'ready'], 'an ability that is there reads Ready');
  assert.equal(view.knowledge.offer.name, 'Evening class');
  assert.deepEqual(view.knowledge.audiences.map((item) => item.value), ['New authors: finish the book']);
  assert.deepEqual(view.knowledge.brand.colours, ['#112233']);
  assert.equal(view.knowledge.brand.voice, 'Warm');
  assert.deepEqual(engineAsked.map((body) => [body.op, body.company_id]).sort(), [['abilities', A], ['records', A]], 'each asked once');

  abilities = null;
  assert.equal((await library.get(ask('/api/library'))).status, 500, 'an engine that is away is not an empty library');
});

test('F87: a file added on the mounted Brain is uploaded, recorded and listed', async () => {
  const globals = globalThis as unknown as Row;
  const saved = { document: globals.document, window: globals.window, act: globals.IS_REACT_ACT_ENVIRONMENT };
  const { document, window } = installFakeDom();
  Object.assign(globals, { document, window, IS_REACT_ACT_ENVIRONMENT: true });
  window.self = window;
  window.top = window;

  const nothing = async () => null;
  // The engine is only ever asked on the server, and here the page and the server are one process.
  const library = makeLibraryHandlers(() => ({
    ...getLibraryDeps()!,
    sourceFor: () => ({ capabilityReport: nothing, packSkills: async () => [], offer: nothing }),
  }));
  const files = makeFilesHandlers(getFilesDeps);
  const brain = makeBrainHandlers(getBrainDeps);
  const posted: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input);
    if (!path.startsWith('/')) return network(input, init);
    const headers = Object.fromEntries(new Headers(init.headers));
    if (init.method === 'POST') posted.push(path);
    const request = ask(path, A, { ...init, headers });
    if (path === '/api/files') return files.upload(request);
    if (path === '/api/library/files') return addKnowledgeFileRoute(request);
    return path === '/api/library' ? library.get(request) : brain.snapshot(request);
  }) as typeof fetch;

  const container = document.createElement('div') as FakeElement;
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Element);
  const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 50))));
  const all = (node: any): any[] => [node, ...node.childNodes.flatMap(all)];
  const choose = async (file: File) => {
    const input = all(container).find((node) => node.localName === 'input' && node.type === 'file');
    assert.ok(input, 'the Knowledge tab offers a file picker');
    const props = input[Object.keys(input).find((key) => key.startsWith('__reactProps')) as string];
    await act(async () => props.onChange({ target: { files: [file], value: file.name } }));
    await settle();
  };
  try {
    await act(async () => root.render(createElement(BrainHost, { initialTab: 'knowledge' })));
    await settle();
    await choose(new File(['Our colours'], 'Brand guide.pdf', { type: 'application/pdf' }));
    assert.deepEqual(posted, ['/api/files', '/api/library/files']);
    assert.ok(container.textContent.includes('Brand guide.pdf'), container.textContent);
    const [row] = tables.knowledge_files;
    assert.deepEqual(
      [tables.knowledge_files.length, row.id, row.company_id, row.kind, row.file_name, row.bytes, row.storage_path],
      [1, tables.files[0].id, A, 'file', 'Brand guide.pdf', 11, tables.files[0].storage_path],
    );
    const view = (await (await library.get(ask('/api/library'))).json()) as LibraryView;
    assert.deepEqual(view.knowledge.files.map((file) => file.file_name), ['Brand guide.pdf'], 'it is still there on the next read');

    await choose(new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], 'Too big.pdf', { type: 'application/pdf' }));
    assert.equal(tables.knowledge_files.length, 1, "the uploader's own limit still holds");
    assert.ok(!container.textContent.includes('Too big.pdf'));
  } finally {
    await act(async () => root.unmount());
    for (const [key, value] of [['document', saved.document], ['window', saved.window], ['IS_REACT_ACT_ENVIRONMENT', saved.act]] as const) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  }
});

test("F87: only the company's own uploaded file can be listed, and not by a member of another company", async () => {
  const id = 'f0000000-0000-4000-8000-000000000001';
  tables.files = [{ id, company_id: A, kind: 'upload', file_name: 'Plan.txt', storage_path: `${A}/${id}`, mime_type: 'text/plain', bytes: 4 }];
  const add = (companyId: string, body: unknown) =>
    addKnowledgeFileRoute(ask('/api/library/files', companyId, { method: 'POST', body: JSON.stringify(body) }));
  assert.equal((await add(B, { file_id: id })).status, 404);
  assert.equal((await add(A, { file_id: id, file_name: 'Other.txt' })).status, 400);
  tables.files[0].kind = 'page';
  assert.equal((await add(A, { file_id: id })).status, 404);
  assert.deepEqual(tables.knowledge_files ?? [], []);
  tables.files[0].kind = 'upload';
  assert.equal((await add(A, { file_id: id })).status, 201);
});
