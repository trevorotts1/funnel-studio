-- A waiting turn's saved state holds what the model sent with its steps, its own thinking included,
-- which no person may read. A signed-in session keeps the row's name and time and loses the state;
-- the engine's worker and the app's server read it as before. Safe to run again.
revoke select on public.turn_states from authenticated;
grant select (company_id, state_key, updated_at) on public.turn_states to authenticated;
