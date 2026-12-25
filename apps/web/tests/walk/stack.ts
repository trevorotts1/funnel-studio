// The whole product on one machine, for the walk: a real PostgreSQL with every migration, PostgREST (the data
// service Supabase runs), the app's own Next server, the app's own Python engine function, and two clients' boxes
// running Command Center's own code. Stood in for, because they are outside the app: Supabase's sign-in service, the
// Vault's encryption, Vercel's address (the https front below), clock (runKeeper) and build computers (build_computer.py),
// Convert & Flow with the pictures of its media library, and the model.
//
// A job's computer is given names, never this machine's own address, so /etc/hosts must hold this line:
//   127.0.0.1 studio.example.test data.example.test database.example.test model.example.test
//
// Settings: WALK_PG_BIN (folder with initdb), WALK_POSTGREST (the program), WALK_PYTHON (a Python with psycopg),
// WALK_CC_DIR (a Command Center checkout with its packages), WALK_PACK (the pinned engine pack's archive),
// WALK_BUILD_MINUTES (not needed: the minutes the model takes over version A on a made-up clock, clock.cjs, and the walk then ends),
// UFA_AGENT_BROWSER (the agent-browser program) and UFA_HEADLESS_SHELL (a headless Chromium). The Python also needs what engine/image/Dockerfile installs.
import { execFile, execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHmac, generateKeyPairSync, randomBytes, sign as signWith, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttp, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttps, request as httpsRequest } from 'node:https';
import { connect, createServer as createTcp, type AddressInfo, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB = resolve(HERE, '../..');
const REPO = resolve(WEB, '../..');
const HOST = '127.0.0.1';
const [STUDIO, DATA, DATABASE, MODEL] = ['studio', 'data', 'database', 'model'].map((name) => `${name}.example.test`);
const MODEL_KEY = 'walk-model-key';
// The owner's Convert & Flow values as Skill 6 keeps them on a box. Made up: no such account exists.
const CAF_ON_THE_BOX = {
  GOHIGHLEVEL_LOCATION_ID: 'walkLocation0000000001',
  GOHIGHLEVEL_API_KEY: 'walk-private-token-000000000001',
  GOHIGHLEVEL_FIREBASE_REFRESH_TOKEN: 'walk-signin-token-000000000001',
};
const secret = () => randomBytes(24).toString('hex');
const [OBJECT, LIST] = ['/storage/v1/object/company-files/', '/storage/v1/object/list/company-files'];

export type Answer = { status: number; headers: IncomingMessage['headers']; text: string; json: any };
export type ModelCall = { messages: Array<{ role: string; content: unknown }>; tools: string[] };
export type ModelReply = { text?: string; tool?: { name: string; arguments: Record<string, unknown> } };
export type Box = { address: string; owner: string };
export type Stack = Awaited<ReturnType<typeof startStack>>;

function setting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`The walk needs ${name}; tests/walk/stack.ts says what it is.`);
  return value;
}

async function freePort(): Promise<number> {
  const server = createTcp();
  await new Promise<void>((done) => server.listen(0, HOST, done));
  const { port } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return port;
}

function answers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(port, HOST);
    socket.once('connect', () => (socket.destroy(), done(true)));
    socket.once('error', () => done(false));
  });
}

export async function until<T>(what: string, ms: number, look: () => Promise<T | null | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const seen = await look();
    if (seen) return seen;
    if (Date.now() > end) throw new Error(`Not seen in ${ms / 1000} seconds: ${what}`);
    await new Promise((done) => setTimeout(done, 300));
  }
}

function jwt(key: string, claims: object): string {
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(claims)}`;
  return `${body}.${createHmac('sha256', key).update(body).digest('base64url')}`;
}

export async function startStack(replyAsModel: (call: ModelCall) => ModelReply) {
  const dir = mkdtempSync(join(tmpdir(), 'walk-'));
  // How far the clock of the app, of the build computers and of the model is ahead of this machine's: 0 but for a slow build.
  const [clock, buildMinutes] = [join(dir, 'clock'), Number(process.env.WALK_BUILD_MINUTES ?? 0)];
  let ahead = 0;
  writeFileSync(clock, '0');
  const bin = setting('WALK_PG_BIN');
  const children: ChildProcess[] = [];
  const servers: Server[] = [];

  async function run(
    name: string,
    command: string,
    args: string[],
    options: { port: number; env?: Record<string, string>; cwd?: string; wait?: number },
  ): Promise<void> {
    const log = join(dir, `${name}.log`);
    const file = openSync(log, 'a');
    const child = spawn(command, args, {
      cwd: options.cwd ?? WEB,
      env: { ...process.env, WALK_PORT: String(options.port), ...options.env },
      stdio: ['ignore', file, file],
    });
    closeSync(file);
    children.push(child);
    await until(`${name} on its port`, options.wait ?? 60_000, async () => {
      if (child.exitCode !== null) throw new Error(`${name} stopped:\n${readFileSync(log, 'utf8').slice(-3000)}`);
      return answers(options.port);
    });
  }

  function listen(server: Server, port: number): Promise<void> {
    servers.push(server);
    return new Promise((done) => server.listen(port, HOST, done));
  }

  // One request passed on unchanged. A program that is not there answers 404, as Vercel does for a missing function.
  function pass(req: IncomingMessage, res: ServerResponse, port: number | null, path = req.url ?? '/'): void {
    if (port === null) {
      res.writeHead(404).end('not found');
      return;
    }
    const onward = httpRequest({ host: HOST, port, path, method: req.method, headers: req.headers, agent: false }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    onward.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end('no answer')));
    req.pipe(onward);
  }

  async function stop(): Promise<void> {
    // The first is PostgreSQL: SIGINT ends it now, whoever is still connected.
    children.forEach((child, index) => child.kill(index === 0 ? 'SIGINT' : 'SIGTERM'));
    for (const server of servers) {
      (server as { closeAllConnections?: () => void }).closeAllConnections?.();
      server.close();
    }
    await Promise.all(children.map((child) => child.exitCode === null && child.signalCode === null && once(child, 'exit')));
    if (!process.env.WALK_KEEP) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }

  try {
    const [pg, rest, auth, supabase, next, engine, front, model, boxA, boxB, ccA, ccB, caf, vercel, outside, access] = await Promise.all(
      Array.from({ length: 16 }, freePort),
    );

    // The database, as Supabase hands it over, then every migration in order.
    execFileSync(join(bin, 'initdb'), ['-D', join(dir, 'pg'), '-U', 'postgres', '--auth=trust', '--no-locale', '--no-sync', '-E', 'UTF8'], {
      stdio: 'ignore',
      env: { ...process.env, LC_ALL: 'C' },
    });
    // Started as this test's own child, so it ends with the test's process group too.
    await run('postgres', join(bin, 'postgres'), [
      '-D', join(dir, 'pg'), '-p', String(pg), '-c', `listen_addresses=${HOST}`, '-c', 'unix_socket_directories=', '-c', 'fsync=off',
    ], { port: pg, env: { LC_ALL: 'C' } });
    const psql = (...args: string[]) =>
      execFileSync(join(bin, 'psql'), ['-h', HOST, '-p', String(pg), '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-qAt', ...args], {
        encoding: 'utf8',
        env: { ...process.env, PGOPTIONS: '-c client_min_messages=warning' },
      });
    await until('the database', 30_000, async () => {
      try {
        return psql('-c', 'select 1');
      } catch {
        return ''; // its port opens a moment before it answers
      }
    });
    psql('-f', join(HERE, 'supabase.sql'));
    const migrations = join(REPO, 'supabase/migrations');
    for (const file of readdirSync(migrations).filter((name) => name.endsWith('.sql')).sort()) {
      psql('-f', join(migrations, file));
    }
    const rows = (sql: string): any[] => JSON.parse(psql('-c', `select coalesce(json_agg(t), '[]') from (${sql}) t`));

    // Every public address is https, as the product demands; the certificate lives as long as this folder.
    const ca = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', join(dir, 'key.pem'), '-out', ca,
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=' + [`IP:${HOST}`, ...['*.example.test', '*.convertandflow.com', '*.googleapis.com', '*.gstatic.com', '*.gohigh' + 'level.com', '*.lead' + 'connectorhq.com'].map((name) => `DNS:${name}`)].join()], { stdio: 'ignore' });
    const tls = { key: readFileSync(join(dir, 'key.pem')), cert: readFileSync(ca) };

    // Supabase's address: sign-in and data.
    const jwtKey = secret();
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const anonKey = jwt(jwtKey, { role: 'anon', exp });
    const serviceKey = jwt(jwtKey, { role: 'service_role', exp });
    await run('postgrest', setting('WALK_POSTGREST'), [], {
      port: rest,
      env: {
        PGRST_DB_URI: `postgresql://authenticator@${HOST}:${pg}/postgres`,
        PGRST_DB_SCHEMAS: 'public,ufa',
        PGRST_DB_ANON_ROLE: 'anon',
        PGRST_JWT_SECRET: jwtKey,
        PGRST_SERVER_HOST: HOST,
        PGRST_SERVER_PORT: String(rest),
      },
    });
    await run('auth', setting('WALK_PYTHON'), [join(HERE, 'supabase_auth.py')], {
      port: auth,
      env: { WALK_PG_DSN: `postgresql://postgres@${HOST}:${pg}/postgres`, WALK_JWT_SECRET: jwtKey },
    });
    // The company files: kept, listed and handed back, for the server's own key, or for a job's pass inside its company's folder.
    const files = new Map<string, Buffer>();
    const mayTouch = (req: IncomingMessage, key: string) => {
      const pass = (req.headers.authorization ?? '').replace(/^Bearer /, '');
      if (pass === serviceKey) return true;
      const [head, claims, mark] = pass.split('.');
      const own = createHmac('sha256', jwtKey).update(`${head}.${claims}`).digest();
      const given = Buffer.from(mark ?? '', 'base64url');
      if (given.length !== own.length || !timingSafeEqual(given, own)) return false;
      const said = JSON.parse(Buffer.from(claims, 'base64url').toString());
      return said.role === 'job_files' && said.exp > Date.now() / 1000 && key.startsWith(`companies/${said.company_id}/`);
    };
    const fileStore = async (req: IncomingMessage, res: ServerResponse, path: string) => {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const listed = path === LIST ? (JSON.parse(Buffer.concat(parts).toString()) as { prefix: string; offset?: number }) : null;
      const key = listed?.prefix ?? decodeURIComponent(path.slice(OBJECT.length));
      if (!mayTouch(req, key)) return void res.writeHead(403).end();
      if (listed) {
        const names = new Map<string, string | null>(); // a folder has no id
        for (const name of files.keys()) {
          const [first, ...more] = name.slice(key.length).split('/');
          if (name.startsWith(key)) names.set(first, more.length > 0 ? null : name);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify([...names].sort().slice(listed.offset ?? 0).map(([name, id]) => ({ name, id }))));
      }
      if (req.method === 'POST') {
        files.set(key, Buffer.concat(parts));
        return void res.writeHead(200).end('{}');
      }
      const kept = files.get(key);
      res.writeHead(kept ? 200 : 404).end(kept);
    };
    await listen(
      createHttps(tls, (req, res) => {
        const url = req.url ?? '/';
        if (url.startsWith('/rest/v1/')) pass(req, res, rest, url.slice('/rest/v1'.length));
        else if (url === LIST || url.startsWith(OBJECT)) void fileStore(req, res, url);
        else if (url.startsWith('/auth/v1/')) pass(req, res, auth, url.slice('/auth/v1'.length));
        else pass(req, res, null);
      }),
      supabase,
    );
    const supabaseUrl = `https://${DATA}:${supabase}`;
    const asServer = { authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' };
    const authCall = async (path: string, body: object) => {
      const answer = await fetch(`http://${HOST}:${auth}${path}`, { method: 'POST', headers: asServer, body: JSON.stringify(body) });
      if (!answer.ok) throw new Error(`sign-in service: ${answer.status} ${await answer.text()}`);
      return (await answer.json()) as any;
    };
    const support = await authCall('/admin/users', { email: 'support@example.test' });

    // The model: one chat-completions address. The test decides its words; everything around them is the app's own.
    const modelCalls: ModelCall[] = [];
    await listen(
      createHttps(tls, async (req, res) => {
        if (req.headers.authorization !== `Bearer ${MODEL_KEY}`) return void res.writeHead(401).end('{}');
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || '{}') as { messages?: ModelCall['messages']; tools?: Array<{ function: { name: string } }> };
        const call = { messages: body.messages ?? [], tools: (body.tools ?? []).map((tool) => tool.function.name) };
        modelCalls.push(call);
        const reply = replyAsModel(call);
        const message = {
          role: 'assistant',
          content: reply.text ?? null,
          ...(reply.tool && {
            tool_calls: [{
              id: `call_${modelCalls.length}`,
              type: 'function',
              function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.arguments) },
            }],
          }),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: reply.tool ? 'tool_calls' : 'stop' }] }));
      }),
      model,
    );

    // Convert & Flow's public address: it names a location to the token that belongs to it, and to nobody else.
    await listen(
      createHttp((req, res) => {
        const { GOHIGHLEVEL_LOCATION_ID: id, GOHIGHLEVEL_API_KEY: token } = CAF_ON_THE_BOX;
        // A second account, of the second box: the same two values with a B at their end.
        const known = [['', 'Walk Bakery'], ['B', 'Walk Florist']].some(([end]) => req.url === `/locations/${id}${end}` && req.headers.authorization === `Bearer ${token}${end}`);
        res.writeHead(known ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify(known ? { location: { id: req.url!.split('/')[2], name: 'Walk Bakery', timezone: 'US/Eastern' } } : { message: 'Invalid token' }));
      }),
      caf,
    );

    // The build computers Vercel would start, and the outside world a page job meets in one.
    const [cronSecret, vercelToken, app] = [secret(), secret(), `https://${STUDIO}:${front}`];
    const pack = join(dir, 'pack');
    mkdirSync(pack);
    execFileSync('tar', ['-xzf', setting('WALK_PACK'), '-C', pack]);
    const computers = {
      WALK_DIR: dir, WALK_IMAGE_PACK: pack, WALK_OUTSIDE_PORT: String(outside), WALK_VERCEL_TOKEN: vercelToken,
      WALK_CLOCK: clock, WALK_ANSWER_SECONDS: String((buildMinutes * 60) / 6), // version A: five files and a review
      WALK_NAMES: JSON.stringify({ [STUDIO]: front, [DATA]: supabase, [MODEL]: model }),
      WALK_LOCATION: CAF_ON_THE_BOX.GOHIGHLEVEL_LOCATION_ID,
      UFA_AGENT_BROWSER: setting('UFA_AGENT_BROWSER'), UFA_HEADLESS_SHELL: setting('UFA_HEADLESS_SHELL'), SSL_CERT_FILE: ca,
    };
    await run('build-computers', setting('WALK_PYTHON'), [join(HERE, 'build_computer.py')], { port: vercel, env: computers });
    const appSettings = {
      UFA_ENVIRONMENT: 'checks',
      CAF_API_URL: `http://${HOST}:${caf}`,
      APP_ADDRESS: app,
      NEXT_PUBLIC_APP_URL: app,
      NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
      SUPABASE_URL: supabaseUrl,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: anonKey,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      SUPABASE_JWT_SECRET: jwtKey,
      VERCEL_SANDBOX_API_URL: `http://${HOST}:${vercel}`,
      VERCEL_TOKEN: vercelToken,
      VERCEL_TEAM_ID: 'team_walk',
      VERCEL_PROJECT_ID: 'prj_walk',
      CRON_SECRET: cronSecret,
      UFA_OWNER_LINK_SECRET: secret(),
      FILES_LINK_SECRET: secret(),
      UFA_ENGINE_SECRET: secret(),
      UFA_WORKER_DB_URL: `postgresql://worker@${DATABASE}:${pg}/postgres`,
      UFA_PACK_SOURCE: setting('WALK_PACK'),
      BLACKCEO_SUPPORT_ACCOUNTS: support.id as string,
      BLACKCEO_SUPPORT_IDS: support.id as string,
      NODE_EXTRA_CA_CERTS: ca,
      SSL_CERT_FILE: ca,
      NEXT_TELEMETRY_DISABLED: '1',
    };
    // The app, built the way vercel.json says and then started: its engine function beside its pages.
    // WALK_NEXT_BUILD=--webpack is for a checkout whose packages are links: Turbopack refuses a link that leaves the folder.
    const appEnv = { ...process.env, ...appSettings };
    const nextProgram = 'node_modules/next/dist/bin/next';
    const node = (...args: string[]) => promisify(execFile)(process.execPath, args, { cwd: WEB, env: appEnv, maxBuffer: 1 << 26 });
    const startEngine = async () => {
      await node('scripts/prepare-engine.mjs');
      await run('engine', setting('WALK_PYTHON'), [join(HERE, 'engine_server.py')], { port: engine, env: appSettings });
    };
    const startNext = async () => {
      await node(nextProgram, 'build', ...(process.env.WALK_NEXT_BUILD?.split(' ') ?? []));
      await run('next', process.execPath, [nextProgram, 'start', '-p', String(next), '-H', HOST], {
        port: next,
        env: {
          ...appSettings,
          ...(buildMinutes && { WALK_CLOCK: clock, NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${JSON.stringify(join(HERE, 'clock.cjs'))}` }),
        },
      });
    };

    // The two clients' boxes.
    const boxes: Box[] = [
      { address: `https://box-a.example.test:${boxA}`, owner: 'owner-a@example.test' },
      { address: `https://box-b.example.test:${boxB}`, owner: 'owner-b@example.test' },
    ];
    const boxTokens = boxes.map(secret);
    // Cloudflare Access in front of a box: its keys, and the signed name it puts on every request of the signed-in owner.
    const issuer = `https://access.example.test:${access}`;
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    await listen(
      createHttps(tls, (_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'walk', alg: 'RS256', use: 'sig' }] }));
      }),
      access,
    );
    const signedName = (owner: string) => {
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
      const now = Math.floor(Date.now() / 1000);
      const body = `${part({ alg: 'RS256', kid: 'walk', typ: 'JWT' })}.${part({ iss: issuer, aud: ['walk-audience'], sub: `sub-${owner}`, email: owner, iat: now, nbf: now - 5, exp: now + 3600 })}`;
      return `${body}.${signWith('sha256', Buffer.from(body), privateKey).toString('base64url')}`;
    };
    const homes = boxes.map((_, index) => join(dir, `box-${index}`));
    const startBox = async (box: Box, index: number) => {
      const [port, front] = [[ccA, boxA], [ccB, boxB]][index];
      const home = homes[index];
      mkdirSync(join(home, '.openclaw', 'workspace'), { recursive: true });
      mkdirSync(join(home, '.openclaw', 'secrets'), { recursive: true });
      mkdirSync(join(home, '.openclaw', 'skills'));
      execFileSync('tar', ['-xzf', setting('WALK_PACK'), '-C', join(home, '.openclaw', 'skills')]);
      writeFileSync(join(home, '.openclaw', 'workspace', '.workforce-build-state.json'),
        JSON.stringify({ interviewComplete: true, buildCompletedAt: new Date().toISOString() }));
      const cc = setting('WALK_CC_DIR');
      const registry = JSON.stringify({
        [new URL(box.address).hostname]: { tenantId: 'self', companyId: 'default', kind: 'self', installationId: 'walk', issuer, audience: 'walk-audience', subjects: [box.owner] },
      });
      // The box's own scripts read Command Center's public name from its settings file (shared-utils/cc_loopback_host.py).
      mkdirSync(join(home, 'projects', 'command-center'), { recursive: true });
      writeFileSync(join(home, 'projects', 'command-center', '.env.local'), `MC_TENANT_REGISTRY_JSON=${registry}\n`);
      // The whole Command Center, built and started the way a box runs it.
      await run(`command-center-${index}`, process.execPath, [join(cc, 'node_modules/next/dist/bin/next'), 'start', '-p', String(port), '-H', HOST], {
        port,
        cwd: cc,
        env: {
          NODE_ENV: 'production', PORT: String(port), CC_PORT: String(port),
          DATABASE_PATH: join(home, 'mission-control.sqlite'),
          MC_TENANT_SESSION_SECRET: secret(), MC_API_TOKEN: boxTokens[index], WEBHOOK_SECRET: secret(),
          MC_INSTALLATION_ID: 'walk',
          MC_TENANT_REGISTRY_JSON: registry,
          CC_PUBLIC_URL: box.address,
          FUNNEL_STUDIO_APP_URL: app,
          NODE_EXTRA_CA_CERTS: ca,
          PATH: `${dirname(setting('WALK_PYTHON'))}:${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: '1', OPENCLAW_ROOT: join(home, '.openclaw'),
          HOME: home, OPENCLAW_WORKSPACE_ROOT: join(home, '.openclaw', 'workspace'),
        },
        wait: 180_000,
      });
      await listen(createHttps(tls, (req, res) => {
        if (!req.headers.authorization) req.headers['cf-access-jwt-assertion'] = signedName(box.owner);
        pass(req, res, port);
      }), front);
    };
    await Promise.all([startEngine(), startNext(), ...boxes.map(startBox)]);
    await listen(createHttps(tls, (req, res) => pass(req, res, (req.url ?? '').split('?')[0] === '/api/engine' ? engine : next)), front);

    // One https call, as a server or a script would make it.
    function call(url: string, options: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<Answer> {
      const body = options.body === undefined ? undefined : JSON.stringify(options.body);
      return new Promise((done, fail) => {
        const req = httpsRequest(
          url,
          {
            method: options.method ?? (body === undefined ? 'GET' : 'POST'),
            ca: tls.cert,
            agent: false, // a kept connection may be closed while a program of the walk runs
            headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...options.headers },
          },
          async (res) => {
            let text = '';
            for await (const chunk of res) text += chunk;
            let json: any = null;
            try {
              json = JSON.parse(text);
            } catch {
              // Not JSON: the text says what came back.
            }
            done({ status: res.statusCode ?? 0, headers: res.headers, text, json });
          },
        );
        req.on('error', fail);
        req.end(body);
      });
    }

    return {
      app,
      boxes,
      call,
      rows,
      stop,
      modelAddress: `https://${MODEL}:${model}/v1`,
      modelKey: MODEL_KEY,
      modelCalls,
      // For the steps after a support sign-in that failed: Supabase's own session of a person past both steps.
      supportToken: (await authCall('/walk/two-step-session', { email: 'support@example.test' })).access_token as string,
      // The one command a box runs to move its campaigns in, by the box's own engine (here the same pack's Skill 86).
      onBox: async (box: Box, ...words: string[]) => {
        const index = boxes.indexOf(box);
        // A box holds the whole onboarding set, shared tools included; the app's own copy leaves some of it out.
        const skills = join(homes[index], '.openclaw', 'skills');
        const { stdout } = await promisify(execFile)(
          setting('WALK_PYTHON'), words,
          {
            cwd: join(skills, '86-ultimate-funnel-ai'),
            env: {
              PATH: process.env.PATH, PYTHONPATH: process.env.PYTHONPATH, PYTHONDONTWRITEBYTECODE: '1', SSL_CERT_FILE: ca,
              HOME: join(dir, `box-${index}`), OPENCLAW_ROOT: join(dir, `box-${index}`, '.openclaw'),
              MISSION_CONTROL_URL: `http://${HOST}:${[ccA, ccB][index]}`, MC_API_TOKEN: boxTokens[index],
            } as unknown as NodeJS.ProcessEnv,
          },
        ).catch((error) => ({ stdout: String(error.stdout || error) }));
        return stdout;
      },
      // What Skill 6 keeps on a box: names with values in its own file.
      keepOnBox: (box: Box, names: Array<keyof typeof CAF_ON_THE_BOX>, end = '') =>
        writeFileSync(join(homes[boxes.indexOf(box)], '.openclaw/secrets/.env'), names.map((name) => `${name}=${CAF_ON_THE_BOX[name]}${end}\n`).join(''), { mode: 0o600 }),
      dir,
      // Vercel's clock: the one call it makes every minute.
      runKeeper: () => call(`${app}/api/keeper`, { headers: { authorization: `Bearer ${cronSecret}` } }),
      buildMinutes,
      aMinuteLater: () => {
        writeFileSync(`${clock}.new`, String((ahead += 60)));
        renameSync(`${clock}.new`, clock); // whoever reads it never finds half a number
      },
      wrote: async () => (await (await fetch(`http://${HOST}:${vercel}/walk/wrote`)).json()) as { wrote: string[][]; thinking: boolean; computers: string[] },
      // What the owner tells the agent when it asks what the page needs (page_author.py), with the company's own pictures.
      ownersAnswers: JSON.parse(
        execFileSync(setting('WALK_PYTHON'), ['-c', 'import json, page_author; print(json.dumps(page_author.ANSWERS))'], { cwd: HERE, encoding: 'utf8' })
          .replaceAll('{location}', CAF_ON_THE_BOX.GOHIGHLEVEL_LOCATION_ID),
      ) as Record<string, string>,
      // What the Convert & Flow stand-in holds: the pages a job made there.
      cafPages: async () => (await (await fetch(`http://${HOST}:${vercel}/walk/pages`)).json()) as Array<{ id: string; name: string; html: string }>,
      // One visitor's sign-up, straight into the engine's store: a row for the lists. No page is put anywhere by hand.
      signUp: (company: string, runId: string) =>
        void execFileSync(setting('WALK_PYTHON'), [join(HERE, 'sign_up.py'), company, runId], {
          env: { ...appEnv, UFA_PACK_ROOT: join(WEB, 'api/_engine/pack') }, stdio: ['ignore', 'ignore', 'pipe'],
        }),
      secrets: [...boxTokens, serviceKey, jwtKey, cronSecret, vercelToken, appSettings.UFA_ENGINE_SECRET, MODEL_KEY, ...Object.values(CAF_ON_THE_BOX)],
      logs: (tail: number) =>
        readdirSync(dir)
          .filter((name) => name.endsWith('.log'))
          .map((name) => `--- ${name}\n${readFileSync(join(dir, name), 'utf8').slice(-tail)}`)
          .join('\n'),
    };
  } catch (error) {
    await stop();
    throw error;
  }
}
