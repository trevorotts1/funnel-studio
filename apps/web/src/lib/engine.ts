// The app server's one door to the engine function (api/engine.py). Server only:
// it carries the shared secret, so no browser code may import it.

import { normalizedAddress } from './auth/address';

export type EngineOp = 'command' | 'turn' | 'test_model' | 'records' | 'emit' | 'abilities' | 'connect';

export const ENGINE_ROUTE = '/api/engine';

const NOT_CONNECTED = 'The engine is not connected right now.';
const NO_ANSWER = 'The engine could not do that right now.';

// Thrown for every answer that is not a 200. It never carries the engine's own
// words, an address or a secret.
export class EngineRefusal extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'EngineRefusal';
    this.status = status;
  }
}

// Resolves with the engine's JSON answer; throws EngineRefusal otherwise.
export async function callEngine(
  op: EngineOp,
  body: { company_id: string } & Record<string, unknown>,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<unknown> {
  if (typeof window !== 'undefined') throw new EngineRefusal(NOT_CONNECTED, 503);
  const address = normalizedAddress(process.env.APP_ADDRESS ?? '');
  const secret = process.env.UFA_ENGINE_SECRET;
  if (!address || !secret) throw new EngineRefusal(NOT_CONNECTED, 503);
  try {
    const response = await (options.fetchImpl ?? fetch)(`${address}${ENGINE_ROUTE}`, {
      method: 'POST',
      cache: 'no-store',
      redirect: 'manual', // a redirect is not an answer, and the secret goes nowhere else
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({ ...body, op }),
    });
    if (response.status === 200) return await response.json();
  } catch {
    // an unreachable engine and an unreadable answer are the same plain refusal
  }
  throw new EngineRefusal(NO_ANSWER, 502);
}
