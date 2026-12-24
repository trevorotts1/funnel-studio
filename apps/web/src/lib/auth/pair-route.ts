import type { AuthDeps } from './deps';
import { jsonResponse } from './http';
import { pairBox, type PairingRefusal } from './pairing';

// POST /api/pair: Command Center sends the one-time code, the box's public
// key and its own address. The company comes from the code row. No session is
// needed; the one-time code is the gate.

function statusFor(refusal: PairingRefusal): number {
  if (refusal === 'pairing_code_used') return 409;
  if (refusal === 'pairing_code_expired') return 410;
  if (refusal === 'pairing_code_unknown') return 404;
  return 400;
}

export function makePairRoute(getDeps: () => AuthDeps | null) {
  async function POST(request: Request): Promise<Response> {
    const deps = getDeps();
    if (!deps) {
      return jsonResponse({ ok: false, refusal: 'pairing_unavailable', message: 'Pairing is not available right now.' }, 503);
    }
    const nowMs = deps.now ? deps.now() : Date.now();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Send JSON.' }, 400);
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return jsonResponse({ ok: false, refusal: 'bad_request', message: 'Send a code, a public key and an address.' }, 400);
    }
    const fields = body as Record<string, unknown>;
    try {
      const result = await pairBox(
        deps.store,
        {
          code: typeof fields.code === 'string' ? fields.code : '',
          publicKey: typeof fields.public_key === 'string' ? fields.public_key : '',
          boxAddress: typeof fields.box_address === 'string' ? fields.box_address : '',
        },
        nowMs,
      );
      if (!result.ok) {
        return jsonResponse({ ok: false, refusal: result.refusal, message: result.message }, statusFor(result.refusal));
      }
      const box = result.box;
      return jsonResponse(
        {
          ok: true,
          box: {
            box_id: box.id,
            company_id: box.company_id,
            public_key: box.public_key,
            box_address: box.box_address,
            paired_at: box.paired_at,
          },
        },
        201,
      );
    } catch {
      return jsonResponse({ ok: false, refusal: 'pairing_unavailable', message: 'Pairing is not available right now.' }, 503);
    }
  }

  return { POST };
}
