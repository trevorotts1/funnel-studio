// The app's own tables created by supabase/migrations/0001_core.sql (Design 10,
// apart from the engine's own, which the pinned engine's store creates).
// Every table has company_id and row rules switched on in the same file.
export const CORE_TABLES = [
  { table: 'companies', purpose: 'one row per company; app_on starts false for every company' },
  { table: 'memberships', purpose: 'which signed-in account belongs to which company and with which role' },
  { table: 'paired_boxes', purpose: 'a paired Command Center box: its public key and address, never a secret' },
  { table: 'pairing_codes', purpose: 'one-time pairing codes, kept as a hash; ten minutes, one use, one company' },
  { table: 'used_passes', purpose: 'the pass ids already traded, so a pass works once' },
  { table: 'chats', purpose: 'a chat: title, state, last activity, hidden' },
  { table: 'turns', purpose: 'one stored turn of a chat; the owner\'s words never carry the header line' },
  { table: 'chat_campaign_links', purpose: 'which campaigns a chat is linked to' },
  { table: 'dashboards', purpose: 'a named dashboard: its layout and its tiles' },
  { table: 'notes', purpose: 'About me and Company rules notes: scope "me" or "company", text up to 500 characters' },
  { table: 'screen_prefs', purpose: 'app preferences (screen_prefs): look, menu width, dismissed tips, setup progress seen' },
  { table: 'answer_marks', purpose: 'one thumbs-up or thumbs-down mark per turn and person' },
  { table: 'knowledge_files', purpose: 'knowledge files and the offer, audiences and brand on file (F87)' },
  { table: 'queued_messages', purpose: 'messages sent while a turn runs, in order, for F75\'s queue' },
] as const;
