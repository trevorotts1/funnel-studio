-- LISTS — where one person's last accept or discard on the changes bar is kept:
-- { "<chat id>": { "marker": {...}, "undone": ["<change id>", ...] } }.
-- The row rules of screen_prefs (0001_core.sql, 0002_walls.sql) already cover
-- the column. Safe to apply twice.
alter table public.screen_prefs
  add column if not exists change_marks jsonb not null default '{}'::jsonb
  check (jsonb_typeof(change_marks) = 'object');
