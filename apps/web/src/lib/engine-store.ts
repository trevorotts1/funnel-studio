// The database schema the pinned engine keeps its own tables in (events,
// records, ...). Every read or write of an engine table names it:
// client.schema(ENGINE_SCHEMA).from('events'). Row rules: 0011_engine_store.sql.
export const ENGINE_SCHEMA = 'ufa';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// The engine stores the agent's own messages and questions as named events
// (EngineBridge.emit in engine/host/compose.py): the chat's fields sit in body.
// They read as flat events here, and a question as the card it is.
export function liftChatEvent(event: Record<string, unknown>): Record<string, unknown> {
  const { body } = event;
  if (!isRecord(body) || typeof body.chat_id !== 'string') return event;
  return { ...event, ...body, event_id: event.event_id, event_type: body.kind === 'card' ? 'card' : event.event_type };
}

const PAGE_ROWS = 1000;

// Supabase answers at most 1,000 rows a read, so the newest rows of a long list need the later pages.
export async function readAllRows(
  read: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<{ data: unknown[]; error: unknown }> {
  const rows: unknown[] = [];
  for (;;) {
    const { data, error } = await read(rows.length, rows.length + PAGE_ROWS - 1);
    if (error) return { data: rows, error };
    const page: unknown[] = Array.isArray(data) ? data : [];
    for (const row of page) rows.push(row);
    if (page.length < PAGE_ROWS) return { data: rows, error: null };
  }
}
