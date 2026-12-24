import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';
import type { NetworkPolicy } from '@vercel/sandbox';
import { CAF_NEEDS_SIGN_IN_LINE } from './caf-link';
import { idSchema } from './contract/common';
import { utcSeconds, type JobOutcome, type JobRow, type JobRunner, type JobRunContext } from './jobs';

// F101 — the worker image's outside half: one starter for every sandbox the
// app starts (a job's and the sign-in window's, F104) and the heavy-job runner
// the keeper connects.
//
// Every sandbox is started with a short allowed-address list (never
// "allow-all"), with saved copies off (`persistent: false`), with a time limit,
// and is destroyed when the job ends. Only the job's own secrets go into its
// environment; the model key never enters the sandbox — the sandbox firewall
// adds it to the model's requests on the way out. Nothing here starts a real
// sandbox in a test: a stand-in factory is passed in.

export const DEFAULT_SANDBOX_IMAGE = 'ufa-worker:latest';
export const DEFAULT_SANDBOX_VCPUS = 2;
export const DEFAULT_JOB_TIME_LIMIT_SECONDS = 30 * 60;
export const DEFAULT_SIGNIN_TIME_LIMIT_MS = 10 * 60 * 1000;
export const MAX_SANDBOX_TIME_LIMIT_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_FILES_BUCKET = 'company-files';
export const RUNNER_SPEC_PATH = '/vercel/sandbox/ufa/job.json';
export const RUNNER_HEARTBEAT_PATH = '/vercel/sandbox/ufa/heartbeat.json';
// Skill 6 writes a Preview link here that it could not open (open_preview in skill6_playwright.py), and
// reads the answer beside it.
export const PREVIEW_ASK_PATH = '/vercel/sandbox/ufa/preview-link';
export const DEFAULT_HEARTBEAT_EVERY_MS = 30 * 1000;
export const DEFAULT_POLL_MS = 1000;

export type AddressGroup = 'convertAndFlow' | 'signInMint' | 'model' | 'pictureService' | 'supabase';

// Design 4: the sandbox may reach only a short list of addresses — Convert &
// Flow, the sign-in mint, the chosen model, the picture service, Supabase.
export type SandboxAddresses = Record<AddressGroup, string[]>;

const ADDRESS_GROUPS: readonly AddressGroup[] = [
  'convertAndFlow',
  'signInMint',
  'model',
  'pictureService',
  'supabase',
];
const REQUIRED_ADDRESS_GROUPS: readonly AddressGroup[] = ['convertAndFlow', 'supabase'];
const MAX_HOSTS_PER_GROUP = 12;
const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^(?:\\*\\.)?${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const RESERVED_SUFFIXES = ['localhost', 'local', 'internal'];

function refuse(message: string): never {
  throw new Error(message);
}

// Accepts a host name or an address and returns its lower-case host name.
export function hostOfAddress(value: string): string {
  if (typeof value !== 'string') refuse('an allowed address must be a host name');
  const text = value.trim();
  if (!text) refuse('an allowed address must be a host name');
  let host = text.toLowerCase();
  if (text.includes('://')) {
    let parsed: URL;
    try {
      parsed = new URL(text);
    } catch {
      refuse('an allowed address must be a host name or an https address');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      refuse('an allowed address must be a host name or an https address');
    }
    if (parsed.username || parsed.password) refuse('an allowed address carries no sign-in');
    host = parsed.hostname.toLowerCase();
  }
  return checkHost(host);
}

function checkHost(raw: string): string {
  const host = raw.trim().toLowerCase();
  if (!host || host.length > 253) refuse('an allowed address must be a host name');
  if (host === '*' || host === 'allow-all' || host === 'deny-all') {
    refuse('a sandbox is never started with "allow everything"');
  }
  if (host.includes('/') || host.includes(':') || host.includes(' ') || host.includes('@')) {
    refuse('an allowed address must be a plain host name, not a network range or address with a path');
  }
  if (IPV4_RE.test(host) || /^\d+(\.\d+){3}$/.test(host)) {
    refuse('an allowed address must be a named host, not an IP address');
  }
  if (!HOST_RE.test(host)) refuse('an allowed address must be a named host');
  const bare = host.startsWith('*.') ? host.slice(2) : host;
  for (const suffix of RESERVED_SUFFIXES) {
    if (bare === suffix || bare.endsWith(`.${suffix}`)) refuse('an allowed address must not be a local host');
  }
  return host;
}

function checkHostList(value: unknown, group: AddressGroup): string[] {
  if (!Array.isArray(value)) refuse(`${group} must be a list of allowed hosts`);
  const hosts: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') refuse(`${group} must hold host names`);
    const host = hostOfAddress(item);
    if (!hosts.includes(host)) hosts.push(host);
  }
  if (hosts.length > MAX_HOSTS_PER_GROUP) refuse(`${group} carries too many addresses`);
  if (REQUIRED_ADDRESS_GROUPS.includes(group) && hosts.length === 0) {
    refuse(`${group} needs at least one allowed address`);
  }
  return hosts;
}

export type RawAddresses = Partial<Record<AddressGroup, string[]>>;

export function normalizeAddresses(input: RawAddresses): SandboxAddresses {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    refuse('a sandbox needs its allowed-address list');
  }
  const out = {} as SandboxAddresses;
  for (const group of ADDRESS_GROUPS) {
    out[group] = checkHostList(input[group] ?? [], group);
  }
  const total = ADDRESS_GROUPS.reduce((count, group) => count + out[group].length, 0);
  if (total === 0) refuse('a sandbox is never started with an empty allowed-address list');
  return out;
}

export type ModelCredential = {
  host: string;
  headers: Record<string, string>;
};

function checkModelCredential(credential: ModelCredential, addresses: SandboxAddresses): ModelCredential {
  if (credential === null || typeof credential !== 'object') refuse('a model credential needs a host and headers');
  const host = hostOfAddress(credential.host);
  if (host.startsWith('*.')) refuse('the model credential names one exact model host');
  if (!addresses.model.includes(host)) refuse('the model host must be on the allowed-address list');
  const headers = credential.headers;
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
    refuse('the model credential needs headers');
  }
  const entries = Object.entries(headers);
  if (entries.length === 0 || entries.length > 8) refuse('the model credential needs 1 to 8 headers');
  const clean: Record<string, string> = {};
  for (const [name, value] of entries) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) refuse('a model credential header name is not a header name');
    if (typeof value !== 'string' || !value || value.length > 4096 || /[\r\n\0]/.test(value)) {
      refuse('a model credential header must be one line of text');
    }
    clean[name.toLowerCase()] = value;
  }
  return { host, headers: clean };
}

export type SandboxNetworkInput = {
  addresses: RawAddresses | SandboxAddresses;
  modelCredential?: ModelCredential | null;
};

// The network policy passed to Sandbox.create. It is always an object with an
// explicit `allow` map: never the string "allow-all", never "*", never a subnets
// escape hatch. The model key goes in a request header added by the sandbox
// firewall at the edge (Design 4), so code inside the sandbox never holds it.
export function buildNetworkPolicy(input: SandboxNetworkInput): NetworkPolicy {
  const addresses = normalizeAddresses(input.addresses);
  const credential = input.modelCredential ? checkModelCredential(input.modelCredential, addresses) : null;
  const allow: Record<string, Array<{ transform: Array<{ headers: Record<string, string> }> }>> = {};
  for (const group of ADDRESS_GROUPS) {
    for (const host of addresses[group]) allow[host] = [];
  }
  if (credential) allow[credential.host] = [{ transform: [{ headers: { ...credential.headers } }] }];
  if (Object.keys(allow).length === 0) refuse('a sandbox is never started with "allow everything"');
  // The object form (not "allow-all") denies every address not named here.
  return { allow } as NetworkPolicy;
}

// ---------------------------------------------------------------------------
// Env and secret hand-over
// ---------------------------------------------------------------------------

const ENV_NAME_RE = /^[A-Z][A-Z0-9_]{1,79}$/;
const MODEL_KEY_NAME_RE = /MODEL.*(KEY|TOKEN)|(KEY|TOKEN).*MODEL/i;
const MODEL_PROVIDER_KEY_NAME_RE =
  /^(OPENAI|ANTHROPIC|CLAUDE|GEMINI|GOOGLE_AI|GOOGLE_GENERATIVE_AI|MISTRAL|GROQ|OPENROUTER|COHERE|TOGETHER|PERPLEXITY|XAI|DEEPSEEK|AZURE_OPENAI)_(API_KEY|KEY|TOKEN)$/;
const INFRASTRUCTURE_SECRET_NAME_RE =
  /^(SUPABASE_SERVICE_ROLE_KEY|SUPABASE_SERVICE_KEY|SERVICE_ROLE_KEY|SUPABASE_ANON_KEY|NEXT_PUBLIC_SUPABASE_ANON_KEY|VERCEL_TOKEN|VERCEL_OIDC_TOKEN|CRON_SECRET)$/;

function secretValuesOf(credential: ModelCredential | null | undefined): string[] {
  if (!credential) return [];
  const values: string[] = [];
  for (const value of Object.values(credential.headers)) {
    const trimmed = value.trim();
    if (trimmed) values.push(trimmed);
    const bearer = /^Bearer\s+(.+)$/i.exec(trimmed);
    if (bearer && bearer[1].trim().length >= 4) values.push(bearer[1].trim());
  }
  return [...new Set(values)];
}

function containsSecretValue(haystack: string, secrets: string[]): boolean {
  return secrets.some((secret) => secret.length >= 4 && haystack.includes(secret));
}

export function assertNoModelKey(value: unknown, credential: ModelCredential | null | undefined): void {
  const secrets = secretValuesOf(credential);
  if (secrets.length === 0) return;
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  if (containsSecretValue(text, secrets)) refuse('the model key may not enter the sandbox or its files');
}

// A job's secrets are handed in as env only; model keys and infrastructure keys
// are refused by name and by value.
export function sanitizeJobSecrets(
  secrets: Record<string, string>,
  credential?: ModelCredential | null,
): Record<string, string> {
  if (secrets === null || typeof secrets !== 'object' || Array.isArray(secrets)) {
    refuse('job secrets must be an object');
  }
  const modelSecrets = secretValuesOf(credential);
  const clean: Record<string, string> = {};
  for (const [name, value] of Object.entries(secrets)) {
    if (!ENV_NAME_RE.test(name)) refuse('a job secret name must be an upper-case environment name');
    if (MODEL_KEY_NAME_RE.test(name) || MODEL_PROVIDER_KEY_NAME_RE.test(name)) {
      refuse('the model key is never handed to a sandbox');
    }
    if (INFRASTRUCTURE_SECRET_NAME_RE.test(name)) {
      refuse('an infrastructure key is never handed to a sandbox');
    }
    if (typeof value !== 'string' || !value || value.length > 8192 || /[\r\n\0]/.test(value)) {
      refuse('a job secret value must be one non-empty line of text');
    }
    if (containsSecretValue(value, modelSecrets)) refuse('the model key is never handed to a sandbox');
    clean[name] = value;
  }
  return clean;
}

function checkEnv(env: Record<string, string> | undefined, credential?: ModelCredential | null): Record<string, string> {
  if (env === undefined) return {};
  return sanitizeJobSecrets(env, credential);
}

// ---------------------------------------------------------------------------
// The one starter
// ---------------------------------------------------------------------------

export type SandboxPurpose = 'job' | 'sign_in';

export type SandboxCreateParams = {
  image: string;
  name: string;
  timeout: number;
  resources: { vcpus: number };
  networkPolicy: NetworkPolicy;
  persistent: false;
  env?: Record<string, string>;
  tags?: Record<string, string>;
};

export type SandboxCommandResult = {
  exitCode: number;
  stdout(): Promise<string>;
  stderr(): Promise<string>;
};

export type SandboxRunCommandParams = {
  cmd: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  // Vercel keeps a command's args and output, not its stdin: a secret goes here.
  stdin?: Readable;
  signal?: AbortSignal;
  timeoutMs?: number;
};

export interface SandboxLike {
  readonly name: string;
  mkDir(path: string, opts?: { signal?: AbortSignal }): Promise<void>;
  writeFiles(files: Array<{ path: string; content: Buffer }>, opts?: { signal?: AbortSignal }): Promise<void>;
  runCommand(params: SandboxRunCommandParams): Promise<SandboxCommandResult>;
  readFileToBuffer(file: { path: string }, opts?: { signal?: AbortSignal }): Promise<Buffer | null>;
  update(params: { networkPolicy: NetworkPolicy }): Promise<void>;
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
}

export type SandboxFactory = (params: SandboxCreateParams) => Promise<SandboxLike>;

// The production path. Tests pass their own factory and never reach this call;
// the SDK is loaded only here so nothing else pays for it.
export const vercelSandboxFactory: SandboxFactory = async (params) => {
  const { Sandbox } = await import('@vercel/sandbox');
  const sandbox = await Sandbox.create({
    image: params.image,
    name: params.name,
    timeout: params.timeout,
    resources: params.resources,
    networkPolicy: params.networkPolicy,
    persistent: false,
    env: params.env,
    tags: params.tags,
  });
  return sandbox as unknown as SandboxLike;
};

export type FoundSandbox = SandboxLike & {
  readonly status: string;
  readonly tags?: Record<string, string>;
};

// Finds a sandbox another server process started (F104's sign-in window).
export type SandboxFinder = (name: string) => Promise<FoundSandbox | null>;

export const vercelSandboxFinder: SandboxFinder = async (name) => {
  const { Sandbox } = await import('@vercel/sandbox');
  try {
    return (await Sandbox.get({ name })) as unknown as FoundSandbox;
  } catch (error) {
    if ((error as { response?: { status?: number } } | null)?.response?.status === 404) return null;
    throw error;
  }
};

export type StartSandboxInput = {
  purpose: SandboxPurpose;
  name?: string;
  image?: string;
  timeoutMs: number;
  vcpus?: number;
  network: SandboxNetworkInput;
  env?: Record<string, string>;
  tags?: Record<string, string>;
  factory?: SandboxFactory;
  onTimeout?: () => void;
};

export type StartedSandbox = {
  name: string;
  purpose: SandboxPurpose;
  timeoutMs: number;
  startedAt: string;
  expiresAt: string;
  sandbox: SandboxLike;
  readonly state: 'running' | 'expired' | 'destroyed' | 'destroy_failed';
  readonly timedOut: boolean;
  readonly stopCalls: number;
  destroy(reason?: string): Promise<void>;
};

function checkTimeoutMs(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) refuse('a sandbox needs a time limit');
  const ms = Math.floor(value);
  if (ms < 1 || ms > MAX_SANDBOX_TIME_LIMIT_MS) refuse('a sandbox time limit must be within one day');
  return ms;
}

// Every sandbox the app starts goes through here: saved copies off, the
// allowed-address network policy, the job's env only, and a watchdog that
// destroys it when its time limit runs out.
export async function startSandbox(input: StartSandboxInput): Promise<StartedSandbox> {
  if (input.purpose !== 'job' && input.purpose !== 'sign_in') refuse('an unknown sandbox purpose');
  const timeoutMs = checkTimeoutMs(input.timeoutMs);
  const vcpus = Math.floor(input.vcpus ?? DEFAULT_SANDBOX_VCPUS);
  if (!Number.isFinite(vcpus) || vcpus < 1 || vcpus > 8) refuse('a sandbox needs 1 to 8 vcpus');
  const networkPolicy = buildNetworkPolicy(input.network);
  const credential = input.network.modelCredential ?? null;
  const env = checkEnv(input.env, credential);
  const name = input.name ?? `ufa-${input.purpose === 'sign_in' ? 'signin' : 'job'}-${randomUUID().slice(0, 8)}`;
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) {
    refuse('a sandbox name must be lower-case letters, digits and hyphens');
  }
  const tags: Record<string, string> = { purpose: input.purpose, ...(input.tags ?? {}) };
  if (Object.keys(tags).length > 5) refuse('a sandbox carries at most 5 tags');

  const factory = input.factory ?? vercelSandboxFactory;
  const sandbox = await factory({
    image: input.image ?? DEFAULT_SANDBOX_IMAGE,
    name,
    timeout: timeoutMs,
    resources: { vcpus },
    networkPolicy,
    persistent: false,
    env: Object.keys(env).length > 0 ? env : undefined,
    tags,
  });

  const startedAtDate = new Date();
  const startedAt = utcSeconds(startedAtDate);
  const expiresAt = utcSeconds(new Date(startedAtDate.getTime() + timeoutMs));
  let state: StartedSandbox['state'] = 'running';
  let timedOut = false;
  let stopCalls = 0;
  let stopPromise: Promise<void> | null = null;

  const stopOnce = async (): Promise<void> => {
    if (!stopPromise) {
      if (state !== 'running') return;
      stopCalls += 1;
      stopPromise = sandbox.stop().then(
        () => {
          state = timedOut ? 'expired' : 'destroyed';
        },
        (error) => {
          state = 'destroy_failed';
          throw error;
        },
      );
    }
    await stopPromise;
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const handle: StartedSandbox = {
    name,
    purpose: input.purpose,
    timeoutMs,
    startedAt,
    expiresAt,
    sandbox,
    get state() {
      return state;
    },
    get timedOut() {
      return timedOut;
    },
    get stopCalls() {
      return stopCalls;
    },
    async destroy(_reason = 'ended'): Promise<void> {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      await stopOnce();
    },
  };

  timer = setTimeout(() => {
    timer = null;
    if (state !== 'running') return;
    timedOut = true;
    try {
      input.onTimeout?.();
    } catch {
      // the time limit still destroys the sandbox
    }
    void handle.destroy('time limit').catch(() => undefined);
  }, timeoutMs);

  return handle;
}

export type StartJobSandboxInput = {
  jobId: string;
  companyId: string;
  runId: string;
  timeoutMs: number;
  image?: string;
  vcpus?: number;
  network: SandboxNetworkInput;
  env?: Record<string, string>;
  factory?: SandboxFactory;
  onTimeout?: () => void;
};

export async function startJobSandbox(input: StartJobSandboxInput): Promise<StartedSandbox> {
  idSchema.parse(input.jobId);
  idSchema.parse(input.companyId);
  idSchema.parse(input.runId);
  return startSandbox({
    purpose: 'job',
    timeoutMs: input.timeoutMs,
    image: input.image,
    vcpus: input.vcpus,
    network: input.network,
    env: input.env,
    tags: { job_id: input.jobId, run_id: input.runId },
    factory: input.factory,
    onTimeout: input.onTimeout,
  });
}

// F104's sign-in window starts its sandbox through this one starter, so saved
// copies stay off there too.
export type StartSignInSandboxInput = {
  name?: string;
  tags?: Record<string, string>;
  timeoutMs?: number;
  image?: string;
  vcpus?: number;
  network: SandboxNetworkInput;
  env?: Record<string, string>;
  factory?: SandboxFactory;
  onTimeout?: () => void;
};

export async function startSignInSandbox(input: StartSignInSandboxInput): Promise<StartedSandbox> {
  return startSandbox({
    purpose: 'sign_in',
    name: input.name,
    timeoutMs: input.timeoutMs ?? DEFAULT_SIGNIN_TIME_LIMIT_MS,
    image: input.image,
    vcpus: input.vcpus,
    network: input.network,
    env: input.env,
    tags: input.tags,
    factory: input.factory,
    onTimeout: input.onTimeout,
  });
}

// ---------------------------------------------------------------------------
// The heavy-job runner (the keeper's JobRunner for a sandbox job)
// ---------------------------------------------------------------------------

// SIGN_IN_OVER in engine/host/compose.py: Skill 6 says the sign-in token is dead.
export const SIGN_IN_OVER_EXIT_CODE = 77;

export type RunnerJobSpec = {
  job_id: string;
  company_id: string;
  run_id: string;
  attempt: number;
  command: string[];
  work_dir: string;
  heartbeat_path: string;
  heartbeat_interval_seconds: number;
  secret_env_names: string[];
  files: { url: string; bucket: string };
};

export type BuildJobSpecOptions = {
  files?: { url: string; bucket?: string };
};

function commandFromPayload(job: JobRow, companyId: string): string[] {
  const payload = job.payload ?? {};
  if (payload.company_id !== undefined && payload.company_id !== companyId) {
    refuse('the job payload names another company');
  }
  const command = payload.command;
  if (!Array.isArray(command) || command.length === 0 || command.length > 64) {
    refuse('the job names no work to run');
  }
  const clean: string[] = [];
  for (const part of command) {
    if (typeof part !== 'string' || !part || part.length > 1024 || part.includes('\0')) {
      refuse('the job work must be a list of plain arguments');
    }
    clean.push(part);
  }
  return clean;
}

export function buildJobSpec(
  job: JobRow,
  addresses: SandboxAddresses,
  secretNames: string[],
  options: BuildJobSpecOptions = {},
): RunnerJobSpec {
  idSchema.parse(job.job_id);
  idSchema.parse(job.company_id);
  if (!job.run_id) refuse('the heavy job has no run to build');
  const runId = idSchema.parse(job.run_id);
  const command = commandFromPayload(job, job.company_id);
  const filesUrl = options.files?.url ?? `https://${addresses.supabase[0]}`;
  const bucket = options.files?.bucket ?? DEFAULT_FILES_BUCKET;
  if (!/^https:\/\/[A-Za-z0-9.-]+(?::\d+)?$/.test(filesUrl)) refuse('the company files address must be an https address');
  if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(bucket)) refuse('the company files bucket name is not a plain name');
  return {
    job_id: job.job_id,
    company_id: job.company_id,
    run_id: runId,
    attempt: job.attempts,
    command,
    work_dir: '/vercel/sandbox/ufa/run',
    heartbeat_path: RUNNER_HEARTBEAT_PATH,
    heartbeat_interval_seconds: 20,
    secret_env_names: [...new Set(secretNames)].sort(),
    files: { url: filesUrl, bucket },
  };
}

export function buildJobEnv(
  job: JobRow,
  secrets: Record<string, string>,
  credential?: ModelCredential | null,
): Record<string, string> {
  idSchema.parse(job.job_id);
  idSchema.parse(job.company_id);
  if (!job.run_id) refuse('the heavy job has no run to build');
  const clean = sanitizeJobSecrets(secrets, credential);
  const env: Record<string, string> = {
    ...clean,
    UFA_JOB_ID: job.job_id,
    UFA_COMPANY_ID: job.company_id,
    COMPANY_SLUG: job.company_id, // whose yes Skill 44's plan check asks for
    UFA_RUN_ID: job.run_id,
    UFA_ATTEMPT: String(job.attempts),
    UFA_PREVIEW_ASK: PREVIEW_ASK_PATH,
  };
  assertNoModelKey(env, credential);
  return env;
}

export type SandboxJobRunnerOptions = {
  addresses: SandboxAddresses | RawAddresses | ((job: JobRow) => RawAddresses | Promise<RawAddresses>);
  readJobSecrets: (job: JobRow) => Record<string, string> | Promise<Record<string, string>>;
  readModelCredential?: (job: JobRow) => ModelCredential | null | Promise<ModelCredential | null>;
  createSandbox?: SandboxFactory;
  image?: string;
  vcpus?: number;
  timeLimitSeconds?: number;
  heartbeatEveryMs?: number;
  pollMs?: number;
  files?: BuildJobSpecOptions['files'];
  // The host to open for a Preview link the job could not reach, or null to leave it closed.
  confirmPreview?: (job: JobRow, link: string) => Promise<string | null>;
};

function safeReason(error: unknown, secrets: string[], credential?: ModelCredential | null): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  let cleaned = raw;
  for (const secret of [...secrets, ...secretValuesOf(credential)]) {
    if (secret.length >= 4) cleaned = cleaned.split(secret).join('[hidden]');
  }
  cleaned = cleaned.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!cleaned) cleaned = 'The sandbox job failed.';
  for (const secret of [...secrets, ...secretValuesOf(credential)]) {
    if (secret.length >= 4 && cleaned.includes(secret)) cleaned = 'The sandbox job failed.';
  }
  return cleaned;
}

async function readRunnerHeartbeat(sandbox: SandboxLike): Promise<Record<string, unknown> | null> {
  try {
    const raw = await sandbox.readFileToBuffer({ path: RUNNER_HEARTBEAT_PATH });
    if (!raw) return null;
    const parsed = JSON.parse(raw.toString('utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

// Answers a job that waits for its page's Preview link. Whatever goes wrong here leaves the address closed.
async function answerPreviewAsk(
  sandbox: SandboxLike,
  network: { addresses: SandboxAddresses; modelCredential: ModelCredential | null },
  confirm: (link: string) => Promise<string | null>,
): Promise<void> {
  const asked = await sandbox.readFileToBuffer({ path: PREVIEW_ASK_PATH }).catch(() => null);
  if (!asked) return;
  let answer = 'closed';
  try {
    const host = await confirm(asked.toString('utf8'));
    if (host) {
      const convertAndFlow = [...network.addresses.convertAndFlow, host];
      await sandbox.update({ networkPolicy: buildNetworkPolicy({ ...network, addresses: { ...network.addresses, convertAndFlow } }) });
      answer = 'open';
    }
  } catch {
    // stays closed
  }
  await sandbox.writeFiles([{ path: `${PREVIEW_ASK_PATH}.answer`, content: Buffer.from(answer) }]).catch(() => undefined);
}

async function outputText(result: SandboxCommandResult): Promise<string> {
  try {
    const stderr = await result.stderr();
    if (stderr && stderr.trim()) return stderr;
  } catch {
    // try stdout
  }
  try {
    return await result.stdout();
  } catch {
    return '';
  }
}

// Returns a JobRunner for one heavy job: start one sandbox with the short
// allowed-address list, hand over only that job's secrets, set the time limit,
// run the inside runner, and destroy the sandbox when the job ends. A sandbox
// that outlives its time limit is destroyed and the job is left for the keeper
// to take back.
export function createSandboxJobRunner(options: SandboxJobRunnerOptions): JobRunner {
  const timeLimitSeconds = options.timeLimitSeconds ?? DEFAULT_JOB_TIME_LIMIT_SECONDS;
  if (!Number.isFinite(timeLimitSeconds) || timeLimitSeconds <= 0) {
    refuse('the sandbox time limit must be positive');
  }
  const limitMs = Math.max(1, Math.round(timeLimitSeconds * 1000));
  if (limitMs > MAX_SANDBOX_TIME_LIMIT_MS) refuse('the sandbox time limit must be within one day');
  const heartbeatEveryMs = Math.max(1, Math.floor(options.heartbeatEveryMs ?? DEFAULT_HEARTBEAT_EVERY_MS));
  const pollMs = Math.max(1, Math.floor(options.pollMs ?? DEFAULT_POLL_MS));

  return async function sandboxJobRunner(job: JobRow, ctx: JobRunContext): Promise<JobOutcome> {
    if (job.kind !== 'heavy') {
      return { state: 'failed', reason: 'The sandbox runner takes heavy jobs only.' };
    }
    let addresses: SandboxAddresses;
    let credential: ModelCredential | null = null;
    let secrets: Record<string, string>;
    let spec: RunnerJobSpec;
    let env: Record<string, string>;
    try {
      const rawAddresses =
        typeof options.addresses === 'function' ? await options.addresses(job) : options.addresses;
      addresses = normalizeAddresses(rawAddresses);
      if (options.readModelCredential) {
        const raw = await options.readModelCredential(job);
        credential = raw ? checkModelCredential(raw, addresses) : null;
      }
      secrets = sanitizeJobSecrets(await options.readJobSecrets(job), credential);
      env = buildJobEnv(job, secrets, credential);
      spec = buildJobSpec(job, addresses, Object.keys(secrets), { files: options.files });
      const specText = JSON.stringify(spec);
      assertNoModelKey(specText, credential);
      for (const value of Object.values(secrets)) {
        if (value.length >= 4 && specText.includes(value)) {
          refuse('the job specification would carry a secret');
        }
      }
    } catch (error) {
      return { state: 'failed', reason: safeReason(error, [], null) };
    }

    const secretValues = [...Object.values(secrets), ...secretValuesOf(credential)];
    const controller = new AbortController();
    let handle: StartedSandbox | null = null;
    let commandStarted = false;
    let stoppedByRequest = false;
    let leaseLost = false;
    let heartbeatBusy = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let stopTimer: ReturnType<typeof setInterval> | null = null;
    try {
      handle = await startJobSandbox({
        jobId: job.job_id,
        companyId: job.company_id,
        runId: job.run_id as string,
        timeoutMs: limitMs,
        image: options.image,
        vcpus: options.vcpus,
        network: { addresses, modelCredential: credential },
        env,
        factory: options.createSandbox,
        onTimeout: () => {
          controller.abort();
        },
      });
      const sandbox = handle.sandbox;
      await sandbox.mkDir('/vercel/sandbox/ufa');
      await sandbox.writeFiles([{ path: RUNNER_SPEC_PATH, content: Buffer.from(JSON.stringify(spec), 'utf8') }]);

      heartbeatTimer = setInterval(() => {
        if (heartbeatBusy || !handle || handle.state !== 'running' || handle.timedOut || stoppedByRequest) return;
        heartbeatBusy = true;
        void (async () => {
          try {
            await ctx.heartbeat();
            await readRunnerHeartbeat(handle!.sandbox);
            if (options.confirmPreview) {
              const confirm = (link: string) => options.confirmPreview!(job, link);
              await answerPreviewAsk(handle!.sandbox, { addresses, modelCredential: credential }, confirm);
            }
          } catch {
            // a lost lease means another attempt owns the job; destroy this sandbox
            leaseLost = true;
            controller.abort();
            await handle?.destroy('lease lost').catch(() => undefined);
          } finally {
            heartbeatBusy = false;
          }
        })();
      }, heartbeatEveryMs);

      stopTimer = setInterval(() => {
        if (stoppedByRequest || !handle || handle.state !== 'running') return;
        void (async () => {
          try {
            if (await ctx.shouldStop()) {
              stoppedByRequest = true;
              controller.abort();
              await handle?.destroy('stop requested').catch(() => undefined);
            }
          } catch {
            // the next keeper run decides
          }
        })();
      }, pollMs);

      commandStarted = true;
      const result = await sandbox.runCommand({
        cmd: 'python3',
        args: ['-m', 'engine.host.runner', 'run', '--spec', RUNNER_SPEC_PATH],
        signal: controller.signal,
        timeoutMs: limitMs,
      });

      if (handle.timedOut) {
        // The time limit destroyed the sandbox; the keeper takes the job back
        // once its lease runs out (Design 3).
        return { state: 'running' };
      }
      if (stoppedByRequest) return { state: 'stopped' };
      if (leaseLost) return { state: 'running' };
      if (result.exitCode === 0) return { state: 'done' };
      if (result.exitCode === SIGN_IN_OVER_EXIT_CODE) {
        return { state: 'waiting', waiting_on: 'sign-in', reason: CAF_NEEDS_SIGN_IN_LINE };
      }
      const text = await outputText(result);
      const reason = safeReason(
        text || `The sandbox job exited with code ${result.exitCode}.`,
        secretValues,
        credential,
      );
      return { state: 'failed', reason };
    } catch (error) {
      if (handle?.timedOut) return { state: 'running' };
      if (stoppedByRequest) return { state: 'stopped' };
      if (leaseLost) return { state: 'running' };
      // A command that died mid-run (VM died, connection lost) leaves the job
      // running so the keeper takes it back; a failure before the command
      // started is a real failure.
      if (handle && commandStarted) return { state: 'running' };
      return { state: 'failed', reason: safeReason(error, secretValues, credential) };
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (stopTimer) clearInterval(stopTimer);
      if (handle) {
        await handle.destroy('job ended').catch(() => undefined);
      }
    }
  };
}
