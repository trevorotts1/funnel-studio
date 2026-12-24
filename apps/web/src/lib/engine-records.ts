// The engine's stored records of the signed-in company. Server only.

import type { CapabilityReport } from './brain';
import { callEngine, EngineRefusal } from './engine';
import type { CapabilityReportView, PackSkill } from './library';
import type { StoreSession } from './store';

export type EngineRecord = Record<string, unknown>;

// The latest stored record of each named kind. The engine answers
// { records: [...] }. The company comes from the session only.
export async function readEngineRecords(
  session: StoreSession,
  kinds: readonly string[],
  options: { fetchImpl?: typeof fetch } = {},
): Promise<EngineRecord[]> {
  const answer = await callEngine('records', { company_id: session.companyId, kinds: [...kinds] }, options);
  const records = (answer as { records?: unknown } | null)?.records;
  if (!Array.isArray(records)) throw new EngineRefusal('The engine gave no records.', 502);
  // A record of another company is a broken wall, so nothing is shown at all.
  if (records.some((record) => record?.client_id !== session.companyId)) {
    throw new EngineRefusal('The engine gave no records.', 502);
  }
  return records as EngineRecord[];
}

export type EngineAbilities = {
  capability_report: (CapabilityReport & CapabilityReportView) | null; // null: no account is connected yet
  pack_skills: PackSkill[];
  design_linked: boolean;
};

// F02's capability report, F103's pack skill list and F106's design link state of the signed-in company.
export async function readEngineAbilities(session: StoreSession): Promise<EngineAbilities> {
  const answer = (await callEngine('abilities', { company_id: session.companyId })) as EngineAbilities | null;
  const report = answer?.capability_report;
  if (!answer || !Array.isArray(answer.pack_skills) || (report && report.client_id !== session.companyId)) {
    throw new EngineRefusal('The engine gave no capability report.', 502);
  }
  return answer;
}
