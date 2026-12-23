import type { SupabaseClient } from '@supabase/supabase-js';
import type { IssueOwnerResult, SessionIssuer, SessionVerifier, VerifySignInResult } from './issuer';
import { isoSeconds, jwtExpSeconds, type RawIssuedSession, type SessionClaims } from './session';
import {
  EMPTY_GUARD,
  type AuthStore,
  type MembershipRow,
  type PairedBoxRow,
  type PairingCodeRow,
  type SignInGuard,
  type UsedPassRow,
} from './store';

// The production adapter: the auth server place (trading a pass, pairing a box
// and the frame rule's paired addresses) is the only place the server key is
// used here. Every failure throws or fails closed; no secret is logged.

type AuthErrorLike = { status?: number; code?: string; message?: string };

function isUniqueViolation(error: AuthErrorLike): boolean {
  return error.code === '23505' || /duplicate key/i.test(error.message ?? '');
}

function toPairingCodeRow(row: Record<string, unknown>): PairingCodeRow {
  return {
    company_id: String(row.company_id),
    code_hash: String(row.code_hash),
    created_by: String(row.created_by),
    created_at: String(row.created_at),
    expires_at: String(row.expires_at),
    used_at: row.used_at === null || row.used_at === undefined ? null : String(row.used_at),
    used_by_box_id: row.used_by_box_id === null || row.used_by_box_id === undefined ? null : String(row.used_by_box_id),
  };
}

function toPairedBoxRow(row: Record<string, unknown>): PairedBoxRow {
  return {
    id: String(row.id),
    company_id: String(row.company_id),
    public_key: String(row.public_key),
    box_address: String(row.box_address),
    paired_at: String(row.paired_at),
    revoked_at: row.revoked_at === null || row.revoked_at === undefined ? null : String(row.revoked_at),
  };
}

function guardFromMetadata(meta: Record<string, unknown> | undefined): SignInGuard {
  const raw = meta?.sign_in_guard;
  if (!raw || typeof raw !== 'object') return { ...EMPTY_GUARD, codes_sent: [] };
  const candidate = raw as Record<string, unknown>;
  const wrong = typeof candidate.wrong_codes === 'number' && candidate.wrong_codes >= 0 ? Math.floor(candidate.wrong_codes) : 0;
  const locked = typeof candidate.locked_until === 'string' ? candidate.locked_until : null;
  const sent = Array.isArray(candidate.codes_sent)
    ? candidate.codes_sent.filter((value): value is string => typeof value === 'string')
    : [];
  return { wrong_codes: wrong, locked_until: locked, codes_sent: sent };
}

const PAIRING_COLUMNS = 'company_id, code_hash, created_by, created_at, expires_at, used_at, used_by_box_id';
const BOX_COLUMNS = 'id, company_id, public_key, box_address, paired_at, revoked_at';

export class SupabaseAuthStore implements AuthStore {
  constructor(private readonly client: SupabaseClient) {}

  async insertPairingCode(row: PairingCodeRow): Promise<void> {
    const { error } = await this.client.from('pairing_codes').insert(row);
    if (error) throw new Error('pairing code could not be stored');
  }

  async consumePairingCode(
    codeHash: string,
    nowIso: string,
  ): Promise<{ ok: true; row: PairingCodeRow } | { ok: false; reason: 'unknown' | 'used' | 'expired' }> {
    const { data, error } = await this.client
      .from('pairing_codes')
      .update({ used_at: nowIso })
      .eq('code_hash', codeHash)
      .is('used_at', null)
      .gt('expires_at', nowIso)
      .select(PAIRING_COLUMNS);
    if (error) throw new Error('pairing code could not be checked');
    const rows = (data ?? []) as Record<string, unknown>[];
    if (rows.length === 1) return { ok: true, row: toPairingCodeRow(rows[0]) };
    if (rows.length > 1) throw new Error('pairing code matched more than one row');

    const { data: existing, error: readError } = await this.client
      .from('pairing_codes')
      .select(PAIRING_COLUMNS)
      .eq('code_hash', codeHash)
      .maybeSingle();
    if (readError) throw new Error('pairing code could not be checked');
    if (!existing) return { ok: false, reason: 'unknown' };
    const row = toPairingCodeRow(existing as Record<string, unknown>);
    if (row.used_at !== null) return { ok: false, reason: 'used' };
    return { ok: false, reason: 'expired' };
  }

  async attachPairingCode(codeHash: string, boxId: string): Promise<void> {
    const { error } = await this.client
      .from('pairing_codes')
      .update({ used_by_box_id: boxId })
      .eq('code_hash', codeHash);
    if (error) throw new Error('pairing code could not be linked to its box');
  }

  async createPairedBox(row: {
    id: string;
    company_id: string;
    public_key: string;
    box_address: string;
    paired_at: string;
  }): Promise<PairedBoxRow> {
    const { data, error } = await this.client.from('paired_boxes').insert(row).select(BOX_COLUMNS).single();
    if (error || !data) throw new Error('paired box could not be stored');
    return toPairedBoxRow(data as Record<string, unknown>);
  }

  async listPairedBoxes(): Promise<PairedBoxRow[]> {
    const { data, error } = await this.client.from('paired_boxes').select(BOX_COLUMNS).is('revoked_at', null);
    if (error) throw new Error('paired boxes could not be read');
    return ((data ?? []) as Record<string, unknown>[]).map(toPairedBoxRow);
  }

  async getPairedBox(boxId: string): Promise<PairedBoxRow | null> {
    const { data, error } = await this.client.from('paired_boxes').select(BOX_COLUMNS).eq('id', boxId).maybeSingle();
    if (error) throw new Error('paired box could not be read');
    return data ? toPairedBoxRow(data as Record<string, unknown>) : null;
  }

  async recordUsedPass(row: UsedPassRow): Promise<{ ok: true } | { ok: false; reason: 'used' }> {
    const { error } = await this.client.from('used_passes').insert(row);
    if (!error) return { ok: true };
    if (isUniqueViolation(error as AuthErrorLike)) return { ok: false, reason: 'used' };
    throw new Error('used pass could not be recorded');
  }

  async getMembership(companyId: string, userId: string): Promise<MembershipRow | null> {
    const { data, error } = await this.client
      .from('memberships')
      .select('company_id, user_id, role')
      .eq('company_id', companyId)
      .eq('user_id', userId)
      .maybeSingle();
    if (error) throw new Error('membership could not be read');
    return data ? (data as MembershipRow) : null;
  }

  async getMembershipsForUser(userId: string): Promise<MembershipRow[]> {
    const { data, error } = await this.client
      .from('memberships')
      .select('company_id, user_id, role')
      .eq('user_id', userId);
    if (error) throw new Error('memberships could not be read');
    return ((data ?? []) as MembershipRow[]).map((row) => ({
      company_id: row.company_id,
      user_id: row.user_id,
      role: row.role,
    }));
  }

  private async findUserByEmail(email: string): Promise<{ id: string; app_metadata: Record<string, unknown> } | null> {
    const wanted = email.toLowerCase();
    let page = 1;
    for (let guard = 0; guard < 100; guard += 1) {
      const { data, error } = await this.client.auth.admin.listUsers({ page, perPage: 1000 });
      if (error) throw new Error('sign-in guard could not be read');
      const users = data?.users ?? [];
      const found = users.find((user) => (user.email ?? '').toLowerCase() === wanted);
      if (found) {
        return { id: found.id, app_metadata: (found.app_metadata ?? {}) as Record<string, unknown> };
      }
      const nextPage = (data as { nextPage?: number | null } | null)?.nextPage;
      if (!nextPage || nextPage <= page) break;
      page = nextPage;
    }
    return null;
  }

  // The guard lives in Supabase's server-owned app_metadata, so it survives a
  // restart and is shared by every server instance without a new table.
  // shortcut: finds a user by paging auth.users; add an indexed guard table if
  // the user count grows large enough for a page scan to matter.
  async readSignInGuard(email: string): Promise<SignInGuard> {
    const user = await this.findUserByEmail(email);
    if (!user) return { ...EMPTY_GUARD, codes_sent: [] };
    return guardFromMetadata(user.app_metadata);
  }

  async writeSignInGuard(email: string, guard: SignInGuard): Promise<void> {
    const user = await this.findUserByEmail(email);
    // An unknown email has no account to guard; nothing is stored or revealed.
    if (!user) return;
    const { error } = await this.client.auth.admin.updateUserById(user.id, {
      app_metadata: { ...user.app_metadata, sign_in_guard: guard },
    });
    if (error) throw new Error('sign-in guard could not be stored');
  }
}

function toRawSession(session: {
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  expires_at?: number;
  user: { id: string; app_metadata?: Record<string, unknown> };
}): RawIssuedSession {
  return {
    access_token: session.access_token,
    refresh_token: session.refresh_token ?? null,
    token_type: session.token_type,
    expires_in: session.expires_in,
    expires_at: session.expires_at,
    user: { id: session.user.id, app_metadata: session.user.app_metadata },
  };
}

export class SupabaseSessionIssuer implements SessionIssuer {
  constructor(private readonly client: SupabaseClient) {}

  // Design 12 lesson 6: the server makes a one-time code for the owner and
  // checks it to get a normal Supabase session for that owner in that company.
  async issueForOwner(ownerId: string): Promise<IssueOwnerResult> {
    try {
      const { data: got, error: getError } = await this.client.auth.admin.getUserById(ownerId);
      const email = got?.user?.email;
      if (getError || !email) return { ok: false, reason: 'unknown_owner' };
      const { data: link, error: linkError } = await this.client.auth.admin.generateLink({ type: 'magiclink', email });
      const hashed = link?.properties?.hashed_token;
      if (linkError || !hashed) return { ok: false, reason: 'unavailable' };
      const { data: verified, error: verifyError } = await this.client.auth.verifyOtp({
        token_hash: hashed,
        type: 'magiclink',
      });
      if (verifyError || !verified?.session) return { ok: false, reason: 'unavailable' };
      return { ok: true, raw: toRawSession(verified.session) };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  async sendSignInCode(email: string): Promise<{ ok: true } | { ok: false; reason: 'unavailable' }> {
    try {
      const { error } = await this.client.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: false },
      });
      if (!error) return { ok: true };
      const status = (error as AuthErrorLike).status;
      // No account for that address: answer the same generic way, send nothing.
      if (status === 400 || status === 422) return { ok: true };
      return { ok: false, reason: 'unavailable' };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  async verifySignInCode(email: string, code: string): Promise<VerifySignInResult> {
    try {
      const { data, error } = await this.client.auth.verifyOtp({ email, token: code, type: 'email' });
      if (error) {
        const status = (error as AuthErrorLike).status;
        if (status === 400 || status === 401 || status === 403 || status === 422) {
          return { ok: false, reason: 'wrong_code' };
        }
        return { ok: false, reason: 'unavailable' };
      }
      if (!data?.session) return { ok: false, reason: 'wrong_code' };
      return { ok: true, raw: toRawSession(data.session) };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }
}

export class SupabaseSessionVerifier implements SessionVerifier {
  constructor(private readonly client: SupabaseClient) {}

  async verify(token: string): Promise<{ ok: true; claims: SessionClaims } | { ok: false }> {
    try {
      const { data, error } = await this.client.auth.getClaims(token);
      if (error || !data?.claims) return { ok: false };
      const claims = data.claims as Record<string, unknown>;
      const ownerId = typeof claims.sub === 'string' ? claims.sub : null;
      const meta = (claims.app_metadata ?? {}) as Record<string, unknown>;
      const companyId = typeof meta.company_id === 'string' ? meta.company_id : null;
      if (!ownerId || !companyId) return { ok: false };
      const exp = typeof claims.exp === 'number' ? claims.exp : jwtExpSeconds(token);
      if (!exp || exp * 1000 <= Date.now()) return { ok: false };
      let role: 'owner' | 'member' | null = meta.role === 'owner' || meta.role === 'member' ? meta.role : null;
      if (!role) {
        const { data: membership } = await this.client
          .from('memberships')
          .select('role')
          .eq('company_id', companyId)
          .eq('user_id', ownerId)
          .maybeSingle();
        const found = (membership as { role?: unknown } | null)?.role;
        if (found === 'owner' || found === 'member') role = found;
      }
      if (!role) return { ok: false };
      return {
        ok: true,
        claims: { company_id: companyId, owner_id: ownerId, role, expires_at: isoSeconds(exp * 1000) },
      };
    } catch {
      return { ok: false };
    }
  }
}
