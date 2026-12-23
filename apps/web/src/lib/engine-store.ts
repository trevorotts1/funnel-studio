// The database schema the pinned engine keeps its own tables in (events,
// records, ...). Every read or write of an engine table names it:
// client.schema(ENGINE_SCHEMA).from('events'). Row rules: 0011_engine_store.sql.
export const ENGINE_SCHEMA = 'ufa';
