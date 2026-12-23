// F110: the build-environment guard behind apps/web/next.config.mjs.
// Reads the names per environment from environments.json (names only, never a
// value) and refuses a preview, development or check build that holds a
// setting that exists only in Live. A production Vercel build is the only one
// allowed a Live-only name.

import { readFileSync } from 'node:fs';

const FILE = new URL('./environments.json', import.meta.url);
const MARKERS = new Set(['checks', 'test', 'live']);

export function readEnvironments() {
  return JSON.parse(readFileSync(FILE, 'utf8'));
}

export function liveOnlyNames(config = readEnvironments()) {
  const testNames = new Set(config.environments.test.names);
  return config.environments.live.names.filter((name) => !testNames.has(name));
}

export function previewNames(config = readEnvironments()) {
  return config.environments.test.preview_names;
}

export function assertBuildEnvironment(env = process.env, config = readEnvironments()) {
  const vercelEnv = String(env.VERCEL_ENV ?? '').toLowerCase();
  const declared = env.UFA_ENVIRONMENT;
  if (declared !== undefined && declared !== '' && !MARKERS.has(declared)) {
    throw new Error('UFA_ENVIRONMENT must be checks, test or live.');
  }
  if (vercelEnv === 'production') {
    if (declared && declared !== 'live') {
      throw new Error(`A production build must not declare UFA_ENVIRONMENT=${declared}.`);
    }
    return 'live';
  }
  const liveOnly = liveOnlyNames(config);
  const present = liveOnly.filter((name) => env[name] !== undefined && env[name] !== '');
  if (present.length > 0) {
    throw new Error(`A preview or local build holds a Live-only setting: ${present.join(', ')}.`);
  }
  if (declared === 'live') {
    throw new Error('A preview or local build must not declare UFA_ENVIRONMENT=live.');
  }
  if (vercelEnv === 'preview' && declared !== 'test') {
    throw new Error('A preview build must declare UFA_ENVIRONMENT=test.');
  }
  return declared || 'test';
}
