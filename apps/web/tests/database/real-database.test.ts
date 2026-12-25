// DBREAL: the app's own stores against a real PostgreSQL with every migration, behind PostgREST (Supabase's data
// service). The unit tests' stand-in database answers for itself, so a wrong column, a missing grant or a rule that
// refuses a row shows only here. Every call goes through the app's code, with the arguments that code sends.
//
//   DB_PG_BIN=<folder with initdb> DB_POSTGREST=<program> [UFA_PACK_ARCHIVE=<the pinned pack>] node --import tsx --test tests/database/real-database.test.ts
import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, createHmac, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

import { makeCommandHandler } from '../../src/app/api/command/route-factory';
import { makeSupabaseChatsStore } from '../../src/app/api/chats/route-factory';
import { makeSupabaseLibraryStore } from '../../src/app/api/library/route-factory';
import { readStoredQuiz } from '../../src/app/q/[quiz]/quiz-data';
import { createSupabaseConnectRecordStore, createSupabaseSecretVault } from '../../src/components/connect/supabase-adapters';
import { blockMapFromAnswer, toEngineCommand } from '../../src/components/editor/command-client';
import { readCampaignPresence } from '../../src/components/home/campaign-presence';
import { makeSupabaseScreenPrefsStore } from '../../src/components/more/server';
import { makeEventsHandlers, makeSupabaseEventsStore } from '../../src/components/steps/events-server';
import { createApprovalsDeps, makeApprovalsHandlers, SupabaseApprovalsStore, SupabaseApprovalTurnStates, SupabasePublishRecordSource } from '../../src/lib/approvals';
import { SESSION_HEADER, type SessionClaims } from '../../src/lib/auth/session';
import { SupabaseAuthStore, SupabaseSessionVerifier } from '../../src/lib/auth/supabase-store';
import { buildSectionCommand, buildStyleCommand } from '../../src/lib/blocks';
import { CAF_NOT_LINKED_LINE, CAF_SECRET_NAMES, SupabaseCafLinkStore } from '../../src/lib/caf-link';
import { makeSupabaseChangesStore } from '../../src/lib/changes';
import { decideThroughApprovals, engineChangesFeed } from '../../src/lib/changes-feed';
import {
  DOOR_BOX_HEADER, DOOR_SIGNATURE_HEADER, DOOR_TIME_HEADER, DOORS_ROUTE, doorSigningText, makeDoorHandler, SupabaseDoorStore,
} from '../../src/lib/doors';
import { wordChangeCommandFor } from '../../src/lib/edit';
import { SupabaseFileRecordStore } from '../../src/lib/files';
import { undoCommand } from '../../src/lib/history';
import { closeJobLogins, createProductionJobRunner } from '../../src/lib/job-runner';
import { finishJob, SupabaseJobStore } from '../../src/lib/jobs';
import { readLiveEventsAfter } from '../../src/lib/live';
import { createStore, type StoreSession } from '../../src/lib/store';
import { SupabaseOversightStore } from '../../src/lib/support';
import { createSessionThreadDeps, SupabaseThreadStore } from '../../src/lib/thread';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIGRATIONS = join(HERE, '../../../../supabase/migrations');
const HOST = '127.0.0.1';
const DAY = '2026-12-23';

const dir = mkdtempSync(join(tmpdir(), 'dbreal-'));
const children: ChildProcess[] = [];
let sql: (statement: string, user?: string) => string;
let workerLogin: string;
let server: SupabaseClient; // the server key
let person: (who: StoreSession) => SupabaseClient; // a signed-in person's own token

// The app's words hide the database's, so a red test shows the last ones it was given.
const refusals: string[] = [];
afterEach((t) => {
  if ('passed' in t && !t.passed) console.error(refusals.slice(-3).join('\n'));
  refusals.length = 0;
});

const iso = (ms = Date.now()) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const row = (statement: string) => JSON.parse(sql(`select to_json(t) from (${statement}) t`) || 'null');

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see the head of this file)`);
  return value;
}

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, HOST);
  await once(probe, 'listening');
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, 'close');
  return port;
}

async function until(what: string, look: () => unknown): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    try {
      if (await look()) return;
    } catch (error) {
      if (tries > 150) throw error;
    }
    if (tries > 150) throw new Error(`Not seen in 30 seconds: ${what}`);
    await new Promise((done) => setTimeout(done, 200));
  }
}

before(async () => {
  const bin = setting('DB_PG_BIN');
  const [pg, rest] = [await freePort(), await freePort()];
  const env = { ...process.env, LC_ALL: 'C', PGOPTIONS: '-c client_min_messages=warning' };
  execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'pg'), '-U', 'postgres', '--auth=trust', '--no-locale', '--no-sync', '-E', 'UTF8'], { stdio: 'ignore', env });
  children.push(spawn(join(bin, 'postgres'), ['-D', join(dir, 'pg'), '-p', String(pg), '-c', `listen_addresses=${HOST}`, '-c', 'unix_socket_directories=', '-c', 'fsync=off'], { stdio: 'ignore', env }));
  const psql = (user: string, ...args: string[]) =>
    execFileSync(join(bin, 'psql'), ['-h', HOST, '-p', String(pg), '-U', user, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', ...args], { encoding: 'utf8', env }).trim();
  sql = (statement, user = 'postgres') => psql(user, '-c', statement);
  workerLogin = `postgresql://worker@${HOST}:${pg}/postgres`;
  await until('the database', () => sql('select 1'));

  psql('postgres', '-f', join(HERE, 'supabase.sql'));
  // Twice, as the wall test does: what one file repairs, the next pass must not undo.
  for (let pass = 0; pass < 2; pass += 1) {
    for (const file of readdirSync(MIGRATIONS).filter((name) => name.endsWith('.sql')).sort()) psql('migrator', '-f', join(MIGRATIONS, file));
  }
  // The engine makes its tables as the worker, after the migrations (engine/host/store_conn/cloud.py).
  sql(
    `create table ufa.records (client_id text not null, kind text not null, record_id text not null, revision integer not null, seq integer not null,
       run_id text, text text not null, primary key (client_id, kind, record_id, revision));
     create table ufa.events (client_id text not null, event_id text not null, run_id text not null, kind text not null, seq integer not null,
       given_text text not null, text text not null, primary key (client_id, event_id));
     create table ufa.commands (client_id text not null, request_key text not null, seq integer not null, run_id text not null,
       digest text not null, command_text text not null, result_state text, result_text text, primary key (client_id, request_key));
     alter table ufa.records enable row level security; alter table ufa.events enable row level security;
     alter table ufa.commands enable row level security;
     select public.app_live_attach_events(); select public.app_engine_walls();`,
    'worker',
  );

  const key = randomBytes(32).toString('hex');
  const token = (claims: object) => {
    const body = [{ alg: 'HS256', typ: 'JWT' }, { ...claims, exp: Math.floor(Date.now() / 1000) + 3600 }]
      .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url')).join('.');
    return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
  };
  children.push(spawn(setting('DB_POSTGREST'), [], {
    stdio: 'ignore',
    env: {
      ...process.env, PGRST_DB_URI: `postgresql://authenticator@${HOST}:${pg}/postgres`, PGRST_DB_SCHEMAS: 'public,ufa', PGRST_DB_ANON_ROLE: 'anon',
      PGRST_JWT_SECRET: key, PGRST_SERVER_HOST: HOST, PGRST_SERVER_PORT: String(rest),
    },
  }));
  const address = `http://${HOST}:${rest}`;
  const client = (bearer: string) =>
    createClient(address, bearer, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: {
        fetch: async (input, init) => {
          const answer = await fetch(String(input).replace('/rest/v1', ''), init);
          if (!answer.ok) refusals.push(`${init?.method} ${new URL(String(input)).pathname}: ${await answer.clone().text()}`);
          return answer;
        },
      },
    });
  server = client(token({ role: 'service_role' }));
  person = (who) => client(token({ role: 'authenticated', sub: who.userId, app_metadata: { company_id: who.companyId, company_role: who.role } }));
  await until('the data service', async () => (await fetch(address)).ok);
});

after(async () => {
  // The first is PostgreSQL: SIGINT ends it now, whoever is still connected.
  children.forEach((child, index) => child.kill(index === 0 ? 'SIGINT' : 'SIGTERM'));
  await Promise.all(children.map((child) => child.exitCode === null && child.signalCode === null && once(child, 'exit')));
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// A company with its owner, made the way the admin page makes it.
async function company(): Promise<StoreSession> {
  const who: StoreSession = { companyId: randomUUID(), userId: randomUUID(), role: 'owner' };
  await new SupabaseOversightStore(server).createCompany({ company_id: who.companyId, company_name: 'Example Bakery', created_at: iso() });
  const { error } = await server.from('memberships').upsert(
    { company_id: who.companyId, user_id: who.userId, role: 'owner' }, { onConflict: 'company_id,user_id' });
  assert.equal(error, null);
  return who;
}

async function job(who: StoreSession, kind: 'turn' | 'light' | 'heavy', extra: object = {}) {
  const { job: made } = await new SupabaseJobStore({ client: server }).insertJob({
    company_id: who.companyId, kind, request_key: randomUUID(), created_at: iso(), updated_at: iso(), ...extra,
  });
  return made;
}

const claim = (who: StoreSession, jobId: string) =>
  new SupabaseJobStore({ client: server }).claimQueued(jobId, who.companyId, 0, iso(), iso(Date.now() + 300_000), null);

const VALUES = { location_id: 'loc-1', private_token: 'private-1', signin_token: 'signin-1' };

test('pairing, passes, sign-in guard and the session check', async () => {
  const who = await company();
  const store = new SupabaseAuthStore(server);
  const code = {
    company_id: who.companyId, code_hash: hash('code'), created_by: who.userId, created_at: iso(), expires_at: iso(Date.now() + 600_000),
    used_at: null, used_by_box_id: null, owner_user_id: who.userId,
  };
  await store.insertPairingCode(code);
  assert.equal((await store.consumePairingCode(code.code_hash, iso())).ok, true);
  assert.deepEqual(await store.consumePairingCode(code.code_hash, iso()), { ok: false, reason: 'used' });
  const box = await store.createPairedBox({
    id: randomUUID(), company_id: who.companyId, public_key: 'k'.repeat(44), box_address: 'https://box.example.test', paired_at: iso(), owner_user_id: who.userId,
  });
  await store.attachPairingCode(code.code_hash, box.id);
  assert.equal((await store.listPairedBoxes()).some(({ id }) => id === box.id), true);
  assert.equal((await store.getPairedBox(box.id))?.owner_user_id, who.userId);
  assert.equal(await store.getLiveBoxAddress(who.companyId), 'https://box.example.test');
  assert.equal((await store.getCompanyRecord(who.companyId))?.company_name, 'Example Bakery');
  const pass = { company_id: who.companyId, pass_id: randomUUID(), box_id: box.id, owner_id: who.userId, issued_at: iso(), expires_at: iso(Date.now() + 60_000), used_at: iso() };
  assert.deepEqual(await store.recordUsedPass(pass), { ok: true });
  assert.deepEqual(await store.recordUsedPass(pass), { ok: false, reason: 'used' });
  assert.equal((await store.getMembership(who.companyId, who.userId))?.role, 'owner');
  assert.equal((await store.getMembershipsForUser(who.userId)).length, 1);

  const email = `${randomUUID()}@example.test`;
  assert.equal((await store.readSignInGuard(email)).wrong_codes, 0);
  await store.writeSignInGuard(email, { wrong_codes: 2, locked_until: null, codes_sent: [iso()] });
  const locked = await store.recordWrongSignInCode(email, iso(), iso());
  assert.equal(locked.wrong_codes, 3);
  assert.ok(locked.locked_until);
  assert.equal((await store.readSignInGuard(email)).codes_sent.length, 1);

  await new SupabaseOversightStore(server).updateCompany(who.companyId, { app_on: true });
  const claims = { sub: who.userId, exp: Math.floor(Date.now() / 1000) + 60, app_metadata: { company_id: who.companyId } };
  const signedIn = new Proxy(server, { get: (all, name) => (name === 'auth' ? { getClaims: async () => ({ data: { claims }, error: null }) } : Reflect.get(all, name, all)) });
  const checked = await new SupabaseSessionVerifier(signedIn).verify('token');
  assert.equal(checked.ok && checked.claims.app_on && checked.claims.role, 'owner');
});

test('the token hook gives an owner one company, and support its open window after the second step only', async () => {
  const who = await company();
  const hook = (event: object) => {
    const words = JSON.stringify(event);
    return JSON.parse(sql(`set role supabase_auth_admin; select public.custom_access_token_hook('${words}'::jsonb)`)).claims.app_metadata;
  };
  assert.deepEqual(hook({ user_id: who.userId, claims: {} }), { company_id: who.companyId, company_role: 'owner' });
  const support = randomUUID();
  const started = Date.now() - 1000;
  await new SupabaseOversightStore(server).openWindow({
    id: randomUUID(), company_id: who.companyId, support_account: support, reason: 'A look', started_at: iso(started), expires_at: iso(started + 3_600_000),
  });
  assert.deepEqual(hook({ user_id: support, claims: { aal: 'aal1' } }), {});
  assert.deepEqual(hook({ user_id: support, claims: { aal: 'aal2' } }), { company_id: who.companyId, company_role: 'support' });
});

test('chats, dashboards, notes, preferences, files and lists as the signed-in person', async () => {
  const who = await company();
  const mine = person(who);
  const store = createStore(mine, who);
  const chat = await store.createChat({ title: 'Evening class' });
  assert.equal((await store.updateChat(chat.id, { hidden: true })).hidden, true);
  await new SupabaseDoorStore(server).linkChatRun(who.companyId, chat.id, 'run-1');
  assert.equal((await store.listChats()).length, 1);
  const chats = makeSupabaseChatsStore(mine, who);
  assert.match(JSON.stringify(await chats.list()), /run-1/);

  const board = await store.createDashboard({ dashboard_name: 'Main' });
  await store.updateDashboard(board.id, { dashboard_name: 'Sales', tiles: [] });
  await assert.rejects(store.createDashboard({ dashboard_name: 'Sales' }), /duplicate key/);
  assert.equal((await store.listDashboards()).length, 1);
  await store.deleteDashboard(board.id);

  const note = await store.createNote({ scope: 'me', text: 'Bread sells on Fridays.' });
  await store.updateNote(note.id, { scope: 'company' });
  assert.equal((await store.listNotes()).length, 1);
  await store.deleteNote(note.id);

  const prefs = makeSupabaseScreenPrefsStore(mine);
  await prefs.updatePrefs(who, { look: 'light' });
  await prefs.updatePrefs(who, { menu_width: 'wide' });
  assert.deepEqual((await prefs.readPrefs(who)).look, 'light');

  const file = randomUUID();
  sql(`insert into public.knowledge_files (id, company_id, kind, file_name) values ('${file}', '${who.companyId}', 'file', 'menu.pdf')`);
  const library = makeSupabaseLibraryStore(mine, who);
  assert.equal((await library.listFiles()).length, 1);
  await library.removeFile(file);
  assert.equal((await library.listFiles()).length, 0);

  const files = new SupabaseFileRecordStore(server);
  const picture = { file_id: randomUUID(), company_id: who.companyId, storage_path: `${who.companyId}/a.png`, file_name: 'a.png', mime_type: 'image/png', bytes: 3, kind: 'upload' as const, created_by: who.userId, created_at: iso() };
  await files.insertFile(picture);
  assert.equal((await files.getFile(who.companyId, picture.file_id))?.bytes, 3);
  const known = await makeSupabaseLibraryStore(server, who).addFile(picture.file_id); // as the wired route does it
  assert.deepEqual([known.file_id, known.file_name, known.bytes], [picture.file_id, 'a.png', 3]);
  assert.deepEqual((await library.listFiles()).map((row) => row.file_id), [picture.file_id]);

  // Another company, and a support session, change nothing here.
  const other = await company();
  assert.equal((await createStore(person(other), other).listChats()).length, 0);
  const { error } = await person({ ...who, role: 'support' }).from('chats').insert({ company_id: who.companyId, title: 'x' });
  assert.equal(error?.code, '42501');
  await store.deleteChat(chat.id);
  assert.equal((await store.listChats()).length, 0);
});

test('a conversation: turns, links, the message queue and marks', async () => {
  const who = await company();
  const store = new SupabaseThreadStore(person(who));
  const chat = await store.createChat({ id: randomUUID(), company_id: who.companyId, title: 'Hello' });
  await store.updateChat(chat.id, who.companyId, { state: 'working', last_activity_at: iso() });
  const said = (role: 'owner' | 'agent', request_key: string | null) => ({
    company_id: who.companyId, chat_id: chat.id, role, text: 'Words', page_ref: null, request_key, edited_from_id: null, origin_tag: `studio:${chat.id}`, created_at: iso(),
  });
  const first = await store.insertTurn(said('owner', 'send-1'));
  assert.equal((await store.insertTurn(said('owner', 'send-1'))).created, false);
  const answer = await store.insertTurn(said('agent', null));
  assert.equal(answer.turn.seq, 2);
  assert.equal((await store.insertTurn({ ...said('owner', 'send-2'), edited_from_id: first.turn.id })).turn.seq, 3);
  assert.equal((await store.listTurns(chat.id, who.companyId)).length, 3);
  assert.ok(await store.getTurn(answer.turn.id, who.companyId));
  await store.addLink(chat.id, who.companyId, 'run-1', iso());
  await store.addLink(chat.id, who.companyId, 'run-1', iso());
  assert.equal((await store.listLinks(chat.id, who.companyId)).length, 1);
  const { queued } = await store.insertQueued({ company_id: who.companyId, chat_id: chat.id, text: 'Next', page_ref: null, request_key: 'queue-1', created_at: iso() });
  assert.equal((await store.listQueued(chat.id, who.companyId)).length, 1);
  assert.equal((await store.markQueuedConsumed(queued.id, who.companyId, first.turn.id, iso()))?.turn_id, first.turn.id);
  const mark = { company_id: who.companyId, turn_id: answer.turn.id, user_id: who.userId, created_at: iso() };
  await store.upsertMark({ ...mark, mark: 'up' });
  assert.equal((await store.upsertMark({ ...mark, mark: 'down' })).mark, 'down');
  assert.equal((await store.listMarks(chat.id, who.companyId, who.userId)).length, 1);
  // The person's own client queues the turn's job.
  await new SupabaseJobStore({ client: person(who) }).insertJob({
    company_id: who.companyId, kind: 'turn', request_key: 'turn-1', chat_id: chat.id, created_at: iso(), updated_at: iso(),
  });
  await store.deleteChat(chat.id, who.companyId);
  assert.equal((await store.listTurns(chat.id, who.companyId)).length, 0);
});

test('the box doors: chats, turns, owner links, waiting questions and moved campaigns', async () => {
  const who = await company();
  const store = new SupabaseDoorStore(server);
  const chat = { chat_id: randomUUID(), company_id: who.companyId, title: 'From the box', state: 'idle' as const, last_activity_at: iso(), hidden: false, created_at: iso() };
  assert.equal((await store.createChat(chat)).created, true);
  assert.equal((await store.createChat(chat)).created, false);
  await store.updateChat(who.companyId, chat.chat_id, { state: 'waiting', last_activity_at: iso() });
  const turn = {
    turn_id: randomUUID(), company_id: who.companyId, chat_id: chat.chat_id, role: 'owner' as const, text: 'Hello', page_ref: null, request_key: 'door-1',
    edited_from_id: null, origin_tag: `studio:${chat.chat_id}`, created_at: iso(),
  };
  assert.equal((await store.appendTurn(turn)).created, true);
  assert.equal((await store.appendTurn({ ...turn, turn_id: randomUUID() })).created, false);
  await store.linkChatRun(who.companyId, chat.chat_id, 'run-1');
  assert.deepEqual(await store.listChatRunIds(who.companyId, chat.chat_id), ['run-1']);
  await job(who, 'turn', { chat_id: chat.chat_id, state: 'waiting', waiting_on: 'owner', payload: { waiting_question: { question_id: 'q1', choices: ['Yes', 'No'] } } });
  assert.deepEqual(await store.getWaitingQuestion(who.companyId, chat.chat_id), { question_id: 'q1', choices: ['Yes', 'No'] });
  await store.clearWaitingQuestion(who.companyId, chat.chat_id);
  assert.equal(sql(`select state from public.jobs where chat_id = '${chat.chat_id}'`), 'done');
  const link = { link_id: randomUUID(), company_id: who.companyId, box_id: randomUUID(), link_hash: hash('link'), created_at: iso(), expires_at: iso(Date.now() + 60_000), used_at: null };
  assert.equal((await store.insertOwnerLink(link)).created, true);
  assert.equal((await store.consumeOwnerLink(link.link_hash, iso())).ok, true);
  assert.equal(await store.getCompanyOwner(who.companyId), who.userId);
  assert.equal(await store.importedMove(who.companyId), null);
  const move = {
    version: 1 as const, from: 'box' as const, to: 'app' as const, company_id: who.companyId, exported_at: iso(),
    campaigns: [{ run_id: 'run-1', revision: 2, goal: 'Sell bread' }], digest: hash('move'),
  };
  await store.importCampaigns(who.companyId, move, iso());
  await store.importCampaigns(who.companyId, move, iso());
  assert.equal(await store.importedMove(who.companyId), move.digest);
  assert.equal((await store.exportCampaigns(who.companyId)).length, 1);
  assert.deepEqual(await store.listEvents(who.companyId), []);
});

test('jobs: claim, heartbeat, finish, daily use and clearing', async () => {
  const who = await company();
  const store = new SupabaseJobStore({ client: server });
  assert.equal((await store.listCompanies()).some(({ company_id }) => company_id === who.companyId), true);
  const [one, two] = [await job(who, 'heavy'), await job(who, 'heavy')];
  assert.equal((await claim(who, one.job_id))?.state, 'running');
  assert.equal(await claim(who, two.job_id), null, 'one heavy job at a time');
  const guard = { company_id: who.companyId, state: 'running' as const, attempts: 1 };
  assert.ok(await store.transition(one.job_id, guard, { state: 'waiting', waiting_on: 'owner', updated_at: iso() }));
  assert.equal((await claim(who, two.job_id))?.state, 'running', 'one that waits holds no place');
  assert.ok(await store.transition(two.job_id, guard, { state: 'queued', attempts: 0, updated_at: iso() }));
  assert.ok(await store.transition(one.job_id, { company_id: who.companyId, state: 'waiting', attempts: 1 }, { state: 'running', waiting_on: null, updated_at: iso() }));
  assert.ok(await store.heartbeat(one.job_id, who.companyId, 1, iso(), iso(Date.now() + 300_000)));
  assert.equal(await store.heartbeat(one.job_id, who.companyId, 9, iso(), iso(Date.now() + 300_000)), null);
  assert.ok(await store.transition(one.job_id, { company_id: who.companyId, state: 'running', attempts: 1 }, { state: 'done', lease_expires_at: null, updated_at: iso() }));
  assert.equal((await store.listJobs({ company_id: who.companyId, states: ['queued'], kind: 'heavy' })).length, 1);
  await store.bumpDailyUsage(who.companyId, DAY, { jobs: 1 });
  await store.bumpDailyUsage(who.companyId, DAY, { jobs: 1, sandbox_seconds: 30, pictures: 2 });
  assert.deepEqual(await store.getDailyUsage(who.companyId, DAY), { company_id: who.companyId, day: DAY, jobs_started: 2, sandbox_seconds: 30, pictures: 2 });
  const timed = await job(who, 'light', { payload: { engine_tick: true } });
  await store.transition(timed.job_id, { company_id: who.companyId }, { state: 'done', updated_at: iso(Date.now() - 60_000) });
  await store.deleteFinishedTimedJobs(who.companyId, iso());
  assert.equal(await store.getJob(timed.job_id, who.companyId), null);
});

test('Convert & Flow: a running job is handed each value, and every read is on the log', async () => {
  const who = await company();
  const store = new SupabaseCafLinkStore(server);
  assert.equal(await store.getRecord(who.companyId), null);
  assert.equal((await store.storeValues(who.companyId, VALUES)).state, 'linked');
  const { job_id } = await job(who, 'heavy');
  await assert.rejects(store.handOverSecret(who.companyId, 'caf_location_id', job_id, 'job_runner'), /no live lease/);
  await claim(who, job_id);
  assert.equal(await store.handOverSecret(who.companyId, 'caf_location_id', job_id, 'job_runner'), 'loc-1');
  assert.equal(await store.handOverSecret(who.companyId, 'caf_private_token', job_id, 'job_runner'), 'private-1');
  await store.storeSignInToken(who.companyId, 'signin-2');
  assert.equal((await store.recordWork(who.companyId, 'signin-3')).state, 'linked');
  assert.equal(await store.handOverSecret(who.companyId, 'caf_signin_token', job_id, 'job_runner'), 'signin-3');
  const { data } = await person(who).from('secret_reads').select('job_id, reader, secret_name').order('read_at');
  assert.deepEqual(data?.map((read) => read.secret_name), ['caf_location_id', 'caf_private_token', 'caf_signin_token']);
  assert.ok(data?.every((read) => read.job_id === job_id && read.reader === 'job_runner'));
});

test('Convert & Flow: a link brought with no sign-in keeps the one its account already has, and takes out one of another account', async () => {
  const who = await company();
  const store = new SupabaseCafLinkStore(server);
  const { signin_token: _none, ...two } = VALUES;
  const kept = () => sql(`select string_agg(split_part(name, ':', 3), ',' order by name) from vault.secrets where name like '%${who.companyId}%'`);
  assert.equal((await store.storeValues(who.companyId, two)).state, 'linked');
  assert.equal(kept(), 'caf_location_id,caf_private_token');
  await store.storeSignInToken(who.companyId, 'signin-2');
  await store.storeValues(who.companyId, two);
  assert.equal(kept(), 'caf_location_id,caf_private_token,caf_signin_token');
  await store.storeValues(who.companyId, { ...two, location_id: 'loc-other' });
  assert.equal(kept(), 'caf_location_id,caf_private_token');
});

test('F104-A1 and A4: the three values are in the Vault alone, and an unlink takes out all of that company and nothing of another', async () => {
  const [who, other] = [await company(), await company()];
  const store = new SupabaseCafLinkStore(server);
  const planted = `planted${randomBytes(8).toString('hex')}`;
  const values = { location_id: `${planted}a`, private_token: `${planted}b`, signin_token: `${planted}c` };
  await store.storeValues(other.companyId, VALUES);
  await store.storeValues(who.companyId, values);
  const { job_id } = await job(who, 'heavy');
  await claim(who, job_id);
  for (const name of CAF_SECRET_NAMES) await store.handOverSecret(who.companyId, name, job_id, 'keeper');
  await store.recordWork(who.companyId, `${planted}d`);
  const holding = () => sql(`with tables as materialized (
      select format('%I.%I', schemaname, tablename) name from pg_tables where schemaname not in ('pg_catalog', 'information_schema'))
    select string_agg(name, ',') from tables where query_to_xml('select * from ' || name, true, true, '')::text like '%${planted}%'`);
  const kept = (id: string) => sql(`select count(*) from vault.secrets where name like '%${id}%'`);
  assert.equal(holding(), 'vault.secrets');
  assert.equal(kept(who.companyId), '3');

  await store.unlink(who.companyId);
  assert.equal(holding(), '');
  assert.deepEqual([kept(who.companyId), kept(other.companyId)], ['0', '3']);
  const after = await new SupabaseJobStore({ client: server }).getJob(job_id, who.companyId);
  assert.deepEqual([after?.state, after?.waiting_on, after?.reason], ['waiting', 'sign-in', CAF_NOT_LINKED_LINE]);
});

test('Convert & Flow: a dead sign-in and an unlink hold for a company with several page jobs', async () => {
  for (const end of ['markNeedsSignIn', 'unlink'] as const) {
    for (const first of ['running', 'queued', 'waiting']) {
      const who = await company();
      const store = new SupabaseCafLinkStore(server);
      await store.storeValues(who.companyId, VALUES);
      const jobs = [await job(who, 'heavy'), await job(who, 'heavy'), await job(who, 'heavy')];
      const page = await job(who, 'heavy', { payload: { command: ['python3', '--action', 'page.build', '--inputs-file', 'one.json'] } });
      const held = jobs[1].job_id;
      if (first !== 'queued') await claim(who, held);
      if (first === 'waiting') sql(`update public.jobs set state = 'waiting', waiting_on = 'owner', lease_expires_at = null where id = '${held}'`);
      const record = await store[end](who.companyId, 'Please sign in again.');
      assert.equal(record.state, end === 'unlink' ? 'not_linked' : 'needs_attention', `${end}, first job ${first}`);
      const after = await new SupabaseJobStore({ client: server }).listJobs({ company_id: who.companyId });
      const line = end === 'unlink' ? /not linked/ : /sign in again/;
      for (const { job_id, state, waiting_on, reason } of after) {
        if (job_id === page.job_id && end === 'markNeedsSignIn') assert.equal(state, 'queued', 'a page is written without the sign-in');
        else if (job_id === held && first === 'waiting') assert.deepEqual([state, waiting_on], ['waiting', 'owner']);
        else assert.deepEqual([state, waiting_on, line.test(reason ?? '')], ['waiting', 'sign-in', true]);
      }
      assert.equal(after.length, 4);
    }
  }
});

test('model connections and their keys', async () => {
  const who = await company();
  const records = createSupabaseConnectRecordStore(person(who), server);
  const connection = {
    connection_id: 'model-1', company_id: who.companyId, connection_name: 'My model', kind: 'provider_style' as const, address: 'https://model.example.test/v1',
    model: 'example-1', key_name: 'MODEL_KEY_1', chosen: false, healthy: false, last_passed_at: null,
  };
  await records.saveModelConnections(who.companyId, [connection]);
  await records.saveModelConnections(who.companyId, [{ ...connection, chosen: true, healthy: true, last_passed_at: iso() }]);
  assert.equal((await records.loadModelConnections(who.companyId))[0].chosen, true);
  await records.saveConvertAndFlow(who.companyId, { state: 'linked', last_worked_at: iso(), note: null });
  assert.equal((await records.loadConvertAndFlow(who.companyId)).state, 'linked');
  const vault = createSupabaseSecretVault(server);
  await vault.put(who.companyId, 'MODEL_KEY_1', 'one');
  await vault.put(who.companyId, 'MODEL_KEY_1', 'two');
  assert.equal(await vault.read(who.companyId, 'MODEL_KEY_1'), 'two');
  await vault.remove(who.companyId, 'MODEL_KEY_1');
  assert.equal(await vault.read(who.companyId, 'MODEL_KEY_1'), null);
});

test('approvals: ask, wait, decide, and the turn that waited hears it', async () => {
  const who = await company();
  const expires_at = iso(Date.now() + 86_400_000); // once: the same request asked again a second later must still be the same request
  const ask = (approval_id: string) => ({
    approval_id, company_id: who.companyId, location_id: 'loc-1', run_id: 'run-1', status: 'pending' as const, decided_by: null, decided_at: null, decided_in: null, publish_detail: null,
    request: { kind: 'plan_build' as const, action: 'page.build', object: { kind: 'campaign' as const, id: 'run-1' }, plan: 'One page', audience: 'Neighbours', amount: null, expires_at, undo: 'Nothing is live yet.' },
  });
  const mine = person(who);
  const store = new SupabaseApprovalsStore(server);
  assert.equal((await store.insert(ask('approval-1'))).created, true);
  assert.equal((await store.insert(ask('approval-1'))).created, false);
  assert.equal((await new SupabaseApprovalsStore(mine).insert(ask('approval-2'))).created, true);
  assert.equal((await new SupabaseApprovalsStore(mine).listWaiting(who.companyId)).length, 2);
  // The engine's own worker keeps the turn that stopped on it (engine/host/compose.py).
  sql(`begin; select public.worker_set_company('${who.companyId}');
       insert into public.turn_states (company_id, state_key, state) values ('${who.companyId}', 'chat:turn-1',
         '{"turn_id":"turn-1","done":true,"outcome":{"approval_id":"approval-1"},"steps":[]}'); commit`, 'worker');
  const yes = () => store.decide(who.companyId, 'approval-1', 'approved', { kind: 'owner', id: who.userId }, iso(), 'chat');
  await assert.rejects(yes(), { code: 'no_model' }, 'nobody could write the page: the yes is not taken');
  assert.equal((await store.get(who.companyId, 'approval-1'))?.status, 'pending');
  await createSupabaseConnectRecordStore(mine, server).saveModelConnections(who.companyId, [{
    connection_id: 'model-1', company_id: who.companyId, connection_name: 'My model', kind: 'provider_style', address: 'https://model.example.test/v1',
    model: 'example-1', key_name: 'MODEL_KEY_1', chosen: true, healthy: true, last_passed_at: iso(),
  }]);
  const decided = await yes();
  assert.equal(decided.updated?.status, 'approved');
  assert.deepEqual(await new SupabaseApprovalTurnStates(server).decided(decided.updated!, new Date()), ['turn-1']);
  assert.equal((await store.decide(who.companyId, 'approval-1', 'changes_requested', { kind: 'owner', id: who.userId }, iso(), 'chat')).existing?.status, 'approved');

  // The bar decides through F107's one decision, as app/api/changes/route.ts connects it; the engine's event writer needs the pack.
  const deps = createApprovalsDeps({ verifier: new SupabaseSessionVerifier(server), authStore: new SupabaseAuthStore(server), appAddress: 'https://app.example.test', client: server });
  const changes = makeSupabaseChangesStore(mine, who, null, decideThroughApprovals(() => ({ ...deps, approvalEvents: null })));
  assert.equal((await changes.listApprovals(['approval-1', 'approval-2'])).length, 2);
  const input = { approval_id: 'approval-2', decision: 'approved' as const, decided_by: who.userId, decided_at: iso() };
  assert.equal((await changes.decideApproval(input)).decided_in, 'app');
  assert.equal((await new SupabaseJobStore({ client: server }).listJobs({ company_id: who.companyId, kind: 'light' })).length, 1, 'the yes sets its action going');
  assert.equal((await store.list(who.companyId)).filter(({ status }) => status === 'approved').length, 2);
});

test("the engine's own tables: live events, steps, quiz, campaigns, revisions and change marks", async () => {
  const who = await company();
  const mine = person(who);
  const store = createStore(mine, who);
  const chat = await store.createChat({ title: 'Page' });
  const event = (id: string) => JSON.stringify({ event_id: id, event_type: 'step', run_id: 'run-1', occurred_at: iso(), origin: { ref: `studio:${chat.id}` }, text: 'Working' });
  sql(`insert into ufa.events values ('${who.companyId}', 'event-1', 'run-1', 'step_event', 1, '{}', '${event('event-1')}'), ('${who.companyId}', 'event-2', 'run-1', 'step_event', 2, '{}', '${event('event-2')}');
       insert into ufa.records values ('${who.companyId}', 'quiz', 'quiz-1', 1, 1, 'run-1', '{}'), ('${who.companyId}', 'campaign', 'run-1', 1, 2, 'run-1', '{"client_id":"${who.companyId}"}')`);
  assert.equal(row(`select count(*)::int n from realtime.messages where topic = 'company:${who.companyId}' and private`).n, 2, 'each stored event is sent to its company');
  const heard = (user: StoreSession) => Number(sql(`begin; set local role authenticated; set local "request.jwt.claims" = '${JSON.stringify({ app_metadata: { company_id: user.companyId } })}';
    set local realtime.topic = 'company:${who.companyId}'; select count(*) from realtime.messages where topic = 'company:${who.companyId}'; commit`));
  assert.equal(heard(who), 2);
  assert.equal(heard(await company()), 0);
  for (const client of [mine, server]) {
    assert.equal((await readLiveEventsAfter(client, who, 'event-1')).length, 1);
    assert.equal((await makeSupabaseEventsStore(client, who).listEvents()).length, 2);
    assert.equal(await readCampaignPresence(client, who.companyId), true);
  }
  const events = makeSupabaseEventsStore(server, who);
  await events.linkRun(chat.id, 'run-1');
  assert.deepEqual(await events.listLinkedRunIds(chat.id), ['run-1']);
  await readStoredQuiz(server as unknown as Parameters<typeof readStoredQuiz>[0], who.companyId, 'quiz-1'); // hides a refusal: see the last line
  const none = await server.schema('ufa').from('events').select('event_id').eq('client_id', randomUUID());
  assert.deepEqual([none.error, none.data], [null, []]);
  assert.deepEqual(await new SupabasePublishRecordSource(server).loadPublishPages(who.companyId, 'loc-1', 'run-1'), []);

  const thread = createSessionThreadDeps({ url: 'http://example.test', publicKey: '', token: '', client: mine, engineClient: server });
  assert.equal((await thread.events!.listEvents(who.companyId, chat.id)).length, 2);
  assert.deepEqual(await thread.revisions!.listRevisions(who.companyId, chat.id), []);
  await thread.campaigns!.workingModeForRun(who.companyId, 'run-1');
  const feed = engineChangesFeed(mine, thread);
  const marker = { chat_id: chat.id, through_seq: 1, cleared_change_ids: [], at: iso(), action: 'accept' as const, request_key: 'mark-1' };
  await feed.saveMarker(who, marker);
  assert.equal((await feed.getMarker(who, chat.id))?.through_seq, 1);
  assert.deepEqual(refusals, []);
});

test("a page job's own login opens for a running job and closes when it ends", async () => {
  const who = await company();
  const { job_id } = await job(who, 'heavy');
  await claim(who, job_id);
  const verifier = `SCRAM-SHA-256$4096:${Buffer.alloc(16, 1).toString('base64')}$${Buffer.alloc(32, 1).toString('base64')}:${Buffer.alloc(32, 2).toString('base64')}`;
  const { data: login, error } = await server.rpc('app_open_job_login', { p_job_id: job_id, p_attempt: 1, p_seconds: 600, p_verifier: verifier });
  assert.equal(error, null);
  assert.equal(sql('select public.job_company_id()', login), who.companyId);
  await closeJobLogins(server, login);
  assert.equal(sql(`select count(*) from pg_roles where rolname = '${login}'`), '0');
});

test("a page job's file token opens its own company's folder only", async () => {
  const [who, other] = [await company(), await company()];
  const put = (folder: string) => sql(`begin; set local role job_files; set local "request.jwt.claims" = '{"company_id":"${who.companyId}"}';
    insert into storage.objects values ('company-files', 'companies/${folder}/runs/run-1/a.json'); select count(*) from storage.objects; commit`);
  assert.equal(put(who.companyId), '1');
  assert.throws(() => put(other.companyId), /row-level security/);
});

test('support and the admin page: caps, the log, and a frozen company', async () => {
  const who = await company();
  const store = new SupabaseOversightStore(server);
  await new SupabaseCafLinkStore(server).storeValues(who.companyId, VALUES);
  await job(who, 'heavy');
  assert.equal((await store.updateCompany(who.companyId, { caps: { jobs: 5, sandbox_seconds: 60, pictures: null } }))?.daily_jobs_cap, 5);
  const account = randomUUID();
  const window = { id: randomUUID(), company_id: who.companyId, support_account: account, reason: 'A look', started_at: iso(), expires_at: '' };
  window.expires_at = iso(Date.parse(window.started_at) + 3_600_000);
  await store.openWindow(window);
  assert.equal((await store.getWindow(window.id))?.reason, 'A look');
  assert.equal((await store.listWindows({ supportAccount: account })).length, 1);
  await store.appendLog({ company_id: who.companyId, occurred_at: iso(), actor_kind: 'support', actor_id: account, action: 'screen_viewed', window_id: window.id, screen: '/home', detail: {} });
  assert.equal((await store.listLog({ companyId: who.companyId })).length, 2);
  assert.equal((await person(who).from('access_log').select('id')).data?.length, 2);
  const frozen = await store.freezeCompany(who.companyId, account, Date.now());
  assert.deepEqual([frozen.jobs_stopped, frozen.secrets_destroyed], [1, 3]);
  assert.equal((await store.freezeCompany(who.companyId, account, Date.now())).already_frozen, true);
  assert.deepEqual((await person(who).from('chats').select('id')).data, []);
  assert.equal((await store.listCompanies()).some(({ company_id }) => company_id === who.companyId), true);
});

// F93-A3 on the real engine: the box door, the app, then the door again. What is asserted is what the pinned engine stored
// (engine/tests/F93/engine_server.py names the stand-ins); the unit test of the same name walks the app's side alone.
test('F93-A3: one campaign through the door, the app and the door again is one record, one chain and one yes', {
  skip: !process.env.UFA_PACK_ARCHIVE && 'engine-pin.yml runs it, with the pinned pack in UFA_PACK_ARCHIVE',
  timeout: 300_000,
}, async (t) => {
  const APP = 'https://app.example.test';
  const secret = randomBytes(16).toString('hex');
  const settings = { APP_ADDRESS: APP, UFA_ENGINE_SECRET: secret, NEXT_PUBLIC_SUPABASE_URL: 'https://db.example.test', SUPABASE_SERVICE_ROLE_KEY: 'not-used' };
  const realFetch = globalThis.fetch;
  const engine = spawn('python3', [join(HERE, '../../../../engine/tests/F93/engine_server.py')], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, UFA_WORKER_DB_URL: workerLogin, UFA_ENGINE_SECRET: secret },
  });
  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const name of Object.keys(settings)) delete process.env[name];
    engine.kill();
    if (engine.exitCode === null && engine.signalCode === null) await once(engine, 'exit');
  });
  const [ready] = await Promise.race([once(engine.stdout!, 'data'), once(engine, 'exit').then(() => assert.fail('the engine did not start'))]);
  const engineAddress = String(ready).trim();
  Object.assign(process.env, settings);
  // Vercel answers the app's own address; here that address is the engine server.
  globalThis.fetch = (input, init) => realFetch(String(input).startsWith(`${APP}/api/engine`) ? engineAddress : input, init);
  const plant = async (body: object) =>
    (await realFetch(`${engineAddress}/plant`, { method: 'POST', body: JSON.stringify({ company_id: who.companyId, ...body }) })).json() as Promise<Record<string, string>>;

  const who = await company();
  await new SupabaseOversightStore(server).updateCompany(who.companyId, { app_on: true });
  const keys = generateKeyPairSync('ed25519');
  const boxes = new SupabaseAuthStore(server);
  const box = await boxes.createPairedBox({
    id: randomUUID(), company_id: who.companyId, public_key: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(), box_address: 'https://box.example.test', paired_at: iso(), owner_user_id: who.userId,
  });
  await createSupabaseConnectRecordStore(person(who), server).saveModelConnections(who.companyId, [{
    connection_id: 'model-1', company_id: who.companyId, connection_name: 'Stand-in', kind: '9router_style', address: 'https://model.example.test/v1',
    model: 'stand-in', key_name: 'MODEL_KEY_1', chosen: true, healthy: true, last_passed_at: iso(),
  }]);
  await createSupabaseSecretVault(server).put(who.companyId, 'MODEL_KEY_1', 'stand-in');
  const { location_id } = await plant({});

  const jobs = new SupabaseJobStore({ client: server });
  const door = makeDoorHandler(() => ({ boxes, store: new SupabaseDoorStore(server), jobs, appAddress: APP }));
  const call = async (body: Record<string, unknown>) => {
    const words = { version: 1, door: 'chat', request_key: randomUUID(), ...body };
    const timestamp = iso();
    const signature = sign(null, Buffer.from(doorSigningText({ box_id: box.id, timestamp, call: words })), keys.privateKey).toString('base64url');
    const answer = await door(new Request(`${APP}${DOORS_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [DOOR_BOX_HEADER]: box.id, [DOOR_TIME_HEADER]: timestamp, [DOOR_SIGNATURE_HEADER]: signature },
      body: JSON.stringify(words),
    }));
    const said = (await answer.json()) as Record<string, any>;
    assert.equal(answer.status, 200, JSON.stringify(said));
    return said;
  };
  // The keeper's part: take the queued turn, run it with the app's own runner, store how it ended.
  const runner = createProductionJobRunner({ client: server, jobs, fetchImpl: globalThis.fetch });
  assert.ok(runner);
  const runTurn = async (jobId: string) => {
    const taken = await claim(who, jobId);
    assert.ok(taken);
    const outcome = await runner(taken, { now: () => new Date(), heartbeat: async () => taken, shouldStop: async () => false });
    assert.equal(outcome.state, 'done', JSON.stringify(outcome));
    await finishJob(jobs, jobId, who.companyId, taken.attempts, outcome);
  };

  // 1. The box door starts the campaign.
  const first = await call({ call: 'start_chat', chat_id: null, words: 'Make me a page for the evening class.', page_ref: null });
  await runTurn(first.job_id);
  const started = row(`select run_id from ufa.records where client_id = '${who.companyId}' and kind = 'campaign'`).run_id as string;
  const { page, html } = await plant({ run_id: started });

  // 2. The app changes the words, a section and a picture, takes the last change back, and asks for one yes.
  const claims: SessionClaims = { owner_id: who.userId, company_id: who.companyId, role: 'owner', app_on: true, expires_at: iso(Date.now() + 3_600_000) };
  const verifier = { verify: async () => ({ ok: true as const, claims }) };
  const session = { [SESSION_HEADER]: 'owner', 'content-type': 'application/json' };
  const command = makeCommandHandler(() => verifier);
  const origin = `studio:${first.chat_id}`;
  const opened = await makeEventsHandlers(() => ({ verifier, storeFor: (owner) => makeSupabaseEventsStore(person(owner), owner) }))
    .get(new Request(`${APP}/api/events?chat_id=${first.chat_id}`, { headers: session })); // the open chat is what links it to its campaign
  assert.equal(opened.status, 200, await opened.clone().text());
  const send = async (sent: unknown) => {
    const answer = await command(new Request(`${APP}/api/command`, {
      method: 'POST', headers: session, body: JSON.stringify({ command: { ...toEngineCommand(sent), run_id: started, origin } }),
    }));
    const said = (await answer.json()) as Record<string, any>;
    assert.equal(said.state, 'done', JSON.stringify(said));
    return said;
  };
  const blocksAt = async (revision: number) => {
    const map = blockMapFromAnswer(await send({ name: 'page.block_map', input: { page, revision } }), { page, revision });
    assert.ok(map);
    return { map, of: (kind: string) => map.blocks.find((block) => block.kind === kind)! };
  };
  const built = <T,>(made: { ok: true; command: T } | { ok: false }) => (assert.ok(made.ok), made.command);
  const one = await blocksAt(1);
  const heading = one.map.blocks.find((block) => html.slice(block.start, block.end).includes('Start today') && block.kind === 'heading')!;
  await send(built(wordChangeCommandFor({
    page_ref: page, revision: 1, block_map: one.map, block_id: heading.block_id, offset: html.indexOf('Start today', heading.start), old_text: 'Start today', new_text: 'Start tonight',
  })));
  await send(built(buildSectionCommand('down', { page_ref: page, revision: 2, block_id: (await blocksAt(2)).of('section').block_id })));
  await send(built(buildStyleCommand({ page_ref: page, revision: 3, block_id: (await blocksAt(3)).of('picture').block_id }, 'corner', 24)));
  await send(built(undoCommand(page, 4)));

  await plant({ run_id: started, installed: 5 });
  const asked = await send({
    action: 'approval.ask',
    inputs: { request: {
      kind: 'publish', action: 'page.publish', object: { kind: 'page', id: page, revision: 5 }, plan: 'Put the page live.', audience: 'Neighbours', amount: null,
      expires_at: iso(Date.now() + 86_400_000), undo: 'The page can be put back.',
    } },
  });
  const approvalId = asked.details.approval_id as string;
  const approvals = makeApprovalsHandlers(() => createApprovalsDeps({ verifier, authStore: boxes, appAddress: APP, client: server }));
  for (const replayed of [false, true]) {
    const answer = await approvals.decide(
      new Request(`${APP}/api/approvals/${approvalId}/decision`, { method: 'POST', headers: session, body: JSON.stringify({ approval_id: approvalId, decision: 'approve' }) }),
      { params: Promise.resolve({ approvalId }) },
    );
    const said = (await answer.json()) as Record<string, any>;
    assert.deepEqual([answer.status, said.approval?.status, said.replayed], [200, 'approved', replayed], JSON.stringify(said));
  }

  // 3. The door again, in the same chat.
  const again = await call({ call: 'start_chat', chat_id: first.chat_id, words: 'Show me where the page stands.', page_ref: null });
  assert.equal(again.chat_id, first.chat_id);
  await runTurn(again.job_id);
  const chat = await call({ call: 'read_chat', chat_id: first.chat_id });
  assert.deepEqual(chat.chat.campaign_run_ids, [started]);
  assert.equal(chat.latest_agent_words, 'The page has five saved versions.');

  // What the engine stored: one campaign, one unbroken chain with the undo written as a new revision, one approval, one run of its yes.
  const mine = `client_id = '${who.companyId}'`;
  assert.equal(row(`select count(distinct record_id)::int n from ufa.records where ${mine} and kind = 'campaign'`).n, 1);
  assert.deepEqual(row(`select array_agg(revision order by revision) r, array_agg(distinct record_id) p from ufa.records where ${mine} and kind = 'page_revision'`), { r: [1, 2, 3, 4, 5], p: [page] });
  assert.deepEqual(
    row(`select array_agg((command_text::jsonb)->>'action' order by seq) a from ufa.commands where ${mine} and (command_text::jsonb)->>'action' like 'page.%' and (command_text::jsonb)->>'action' not in ('page.block_map', 'page.check')`).a,
    ['page.change_text', 'page.move_section_down', 'page.set_style', 'page.undo_revision'],
  );
  assert.equal(row(`select count(*)::int n from public.approvals where company_id = '${who.companyId}'`).n, 1);
  assert.equal(row(`select count(*)::int n from public.jobs where company_id = '${who.companyId}' and payload->>'approval_id' = '${approvalId}'`).n, 1);
  const { events } = await call({ call: 'read_events', after: null, run_id: started });
  assert.equal(events.length, row(`select count(*)::int n from ufa.events where ${mine}`).n, 'the door reads every event the engine stored');
  // Every step and message belongs to the one chat; the yes is told once, to the company rather than to a chat.
  assert.deepEqual(
    events.filter((event: any) => event.origin?.ref !== origin).map((event: any) => [event.event_type, event.body.approval?.status]),
    [['approval', 'approved']],
  );
  assert.equal(location_id, row(`select location_id from public.approvals where company_id = '${who.companyId}'`).location_id);
});
