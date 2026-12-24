import { randomUUID } from 'node:crypto';
import { emailHash } from './keys';

// The three auth tables of F64's 0001_core.sql (paired_boxes, pairing_codes,
// used_passes) plus the membership lookup a session needs, reached through one
// small interface. Tests use the in-memory stand-in below; production uses the
// server-key Supabase adapter (production.ts), one of the three server places
// Design 2 allows to hold that key.

export type PairedBoxRow = {
  id: string;
  company_id: string;
  public_key: string;
  box_address: string;
  paired_at: string;
  revoked_at: string | null;
  // The auth user this box signs in; null when it was paired with no owner.
  owner_user_id: string | null;
};

export type PairingCodeRow = {
  company_id: string;
  code_hash: string;
  created_by: string;
  created_at: string;
  expires_at: string;
  used_at: string | null;
  used_by_box_id: string | null;
  owner_user_id: string | null;
};

export type UsedPassRow = {
  company_id: string;
  pass_id: string;
  box_id: string;
  owner_id: string;
  issued_at: string;
  expires_at: string;
  used_at: string;
};

export type MembershipRow = {
  company_id: string;
  user_id: string;
  role: 'owner' | 'member';
};

// The company record the frame needs for its gate and switch (F96 fix 1).
export type CompanyRecord = {
  company_id: string;
  company_name: string;
  app_on: boolean;
};

// The guard for the direct sign-in (F96-A6, Design 9). Keyed by the email's
// hash, never the email itself.
export type SignInGuard = {
  wrong_codes: number;
  locked_until: string | null;
  codes_sent: string[];
};

export const EMPTY_GUARD: SignInGuard = { wrong_codes: 0, locked_until: null, codes_sent: [] };

export interface AuthStore {
  insertPairingCode(row: PairingCodeRow): Promise<void>;
  // Atomic: exactly one caller can claim a code row.
  consumePairingCode(
    codeHash: string,
    nowIso: string,
  ): Promise<{ ok: true; row: PairingCodeRow } | { ok: false; reason: 'unknown' | 'used' | 'expired' }>;
  attachPairingCode(codeHash: string, boxId: string): Promise<void>;
  createPairedBox(row: {
    id: string;
    company_id: string;
    public_key: string;
    box_address: string;
    paired_at: string;
    owner_user_id: string | null;
  }): Promise<PairedBoxRow>;
  listPairedBoxes(): Promise<PairedBoxRow[]>;
  getPairedBox(boxId: string): Promise<PairedBoxRow | null>;
  getCompanyRecord(companyId: string): Promise<CompanyRecord | null>;
  getLiveBoxAddress(companyId: string): Promise<string | null>;
  // Atomic: the unique pass_id makes a pass trade once.
  recordUsedPass(row: UsedPassRow): Promise<{ ok: true } | { ok: false; reason: 'used' }>;
  getMembership(companyId: string, userId: string): Promise<MembershipRow | null>;
  getMembershipsForUser(userId: string): Promise<MembershipRow[]>;
  findUserId(email: string): Promise<string | null>;
  // Finds or makes the auth user for this email, gives them the owner seat in
  // the company and returns their user id. `email` is the normalised address.
  ensureCompanyOwner(companyId: string, email: string): Promise<string>;
  // `email` is the normalised address; the store keys its guard by its hash
  // and never keeps or returns the plain address.
  readSignInGuard(email: string): Promise<SignInGuard>;
  writeSignInGuard(email: string, guard: SignInGuard): Promise<void>;
  // Atomic: one statement adds the wrong code and locks at the limit.
  recordWrongSignInCode(
    email: string,
    nowIso: string,
    lockUntilIso: string,
  ): Promise<{ wrong_codes: number; locked_until: string | null }>;
}

export class MemoryAuthStore implements AuthStore {
  boxes: PairedBoxRow[] = [];
  codes: PairingCodeRow[] = [];
  usedPasses: UsedPassRow[] = [];
  memberships: MembershipRow[] = [];
  companies: CompanyRecord[] = [];
  users = new Map<string, string>();
  guards = new Map<string, SignInGuard>();

  addCompany(input: CompanyRecord): CompanyRecord {
    const row = { ...input };
    this.companies.push(row);
    return { ...row };
  }

  addUser(email: string, userId: string): void {
    this.users.set(email.trim().toLowerCase(), userId);
  }

  addBox(input: {
    company_id: string;
    public_key: string;
    box_address: string;
    id?: string;
    paired_at?: string;
    revoked_at?: string | null;
    owner_user_id?: string | null;
  }): PairedBoxRow {
    const row: PairedBoxRow = {
      id: input.id ?? `box_${randomUUID()}`,
      company_id: input.company_id,
      public_key: input.public_key,
      box_address: input.box_address,
      paired_at: input.paired_at ?? new Date().toISOString(),
      revoked_at: input.revoked_at ?? null,
      owner_user_id: input.owner_user_id ?? null,
    };
    this.boxes.push(row);
    return row;
  }

  addMembership(company_id: string, user_id: string, role: 'owner' | 'member' = 'owner'): MembershipRow {
    const row = { company_id, user_id, role };
    this.memberships.push(row);
    return row;
  }

  async insertPairingCode(row: PairingCodeRow): Promise<void> {
    this.codes.push({ ...row });
  }

  async consumePairingCode(
    codeHash: string,
    nowIso: string,
  ): Promise<{ ok: true; row: PairingCodeRow } | { ok: false; reason: 'unknown' | 'used' | 'expired' }> {
    const row = this.codes.find((candidate) => candidate.code_hash === codeHash);
    if (!row) return { ok: false, reason: 'unknown' };
    if (row.used_at !== null) return { ok: false, reason: 'used' };
    if (Date.parse(nowIso) >= Date.parse(row.expires_at)) return { ok: false, reason: 'expired' };
    row.used_at = nowIso;
    return { ok: true, row: { ...row } };
  }

  async attachPairingCode(codeHash: string, boxId: string): Promise<void> {
    const row = this.codes.find((candidate) => candidate.code_hash === codeHash);
    if (row) row.used_by_box_id = boxId;
  }

  async createPairedBox(row: {
    id: string;
    company_id: string;
    public_key: string;
    box_address: string;
    paired_at: string;
    owner_user_id: string | null;
  }): Promise<PairedBoxRow> {
    const created: PairedBoxRow = { ...row, revoked_at: null };
    this.boxes.push(created);
    return { ...created };
  }

  async listPairedBoxes(): Promise<PairedBoxRow[]> {
    return this.boxes.filter((box) => box.revoked_at === null).map((box) => ({ ...box }));
  }

  async getPairedBox(boxId: string): Promise<PairedBoxRow | null> {
    const box = this.boxes.find((candidate) => candidate.id === boxId);
    return box ? { ...box } : null;
  }

  async getCompanyRecord(companyId: string): Promise<CompanyRecord | null> {
    const row = this.companies.find((candidate) => candidate.company_id === companyId);
    return row ? { ...row } : null;
  }

  async getLiveBoxAddress(companyId: string): Promise<string | null> {
    const live = this.boxes
      .filter((box) => box.company_id === companyId && box.revoked_at === null)
      .sort((a, b) => Date.parse(a.paired_at) - Date.parse(b.paired_at));
    return live[0]?.box_address ?? null;
  }

  async recordUsedPass(row: UsedPassRow): Promise<{ ok: true } | { ok: false; reason: 'used' }> {
    if (this.usedPasses.some((candidate) => candidate.pass_id === row.pass_id)) {
      return { ok: false, reason: 'used' };
    }
    this.usedPasses.push({ ...row });
    return { ok: true };
  }

  async getMembership(companyId: string, userId: string): Promise<MembershipRow | null> {
    return this.memberships.find((row) => row.company_id === companyId && row.user_id === userId) ?? null;
  }

  async getMembershipsForUser(userId: string): Promise<MembershipRow[]> {
    return this.memberships.filter((row) => row.user_id === userId).map((row) => ({ ...row }));
  }

  async findUserId(email: string): Promise<string | null> {
    return this.users.get(email.trim().toLowerCase()) ?? null;
  }

  async ensureCompanyOwner(companyId: string, email: string): Promise<string> {
    let userId = await this.findUserId(email);
    if (!userId) {
      userId = randomUUID();
      this.addUser(email, userId);
    }
    const seat = this.memberships.find((row) => row.company_id === companyId && row.user_id === userId);
    if (seat) seat.role = 'owner';
    else this.addMembership(companyId, userId, 'owner');
    return userId;
  }

  async readSignInGuard(email: string): Promise<SignInGuard> {
    const guard = this.guards.get(emailHash(email));
    return guard ? { ...guard, codes_sent: [...guard.codes_sent] } : { ...EMPTY_GUARD, codes_sent: [] };
  }

  async writeSignInGuard(email: string, guard: SignInGuard): Promise<void> {
    this.guards.set(emailHash(email), { ...guard, codes_sent: [...guard.codes_sent] });
  }

  async recordWrongSignInCode(
    email: string,
    _nowIso: string,
    lockUntilIso: string,
  ): Promise<{ wrong_codes: number; locked_until: string | null }> {
    const key = emailHash(email);
    const current = this.guards.get(key) ?? { ...EMPTY_GUARD, codes_sent: [] };
    const wrong = current.wrong_codes + 1;
    const locked = wrong >= 3 ? lockUntilIso : current.locked_until;
    this.guards.set(key, { ...current, codes_sent: [...current.codes_sent], wrong_codes: wrong, locked_until: locked });
    return { wrong_codes: wrong, locked_until: locked };
  }
}

export function createMemoryAuthStore(): MemoryAuthStore {
  return new MemoryAuthStore();
}
