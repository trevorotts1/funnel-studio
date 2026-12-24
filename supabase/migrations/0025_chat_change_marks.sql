-- F79 — the last accept or discard on the changes bar belongs to the chat, for
-- the whole company, not to one person (0012 kept it in screen_prefs):
-- { "marker": {...}, "undone": ["<change id>", ...], "jobs": {...} }.
-- The row rules of chats (0001_core.sql, 0002_walls.sql) already cover the
-- column. A mark already kept moves over; where two people marked one chat,
-- the one that went further wins. Safe to apply twice.
alter table public.chats
  add column if not exists change_mark jsonb not null default '{}'::jsonb
  check (jsonb_typeof(change_mark) = 'object');

update public.chats c
set change_mark = kept.mark
from (
  select distinct on (p.company_id, m.key) p.company_id, m.key as chat_id, m.value as mark
  from public.screen_prefs p, jsonb_each(p.change_marks) m
  where jsonb_typeof(m.value) = 'object'
  order by p.company_id, m.key, coalesce((m.value #>> '{marker,through_seq}')::bigint, 0) desc
) kept
where c.company_id = kept.company_id
  and c.id::text = kept.chat_id
  and c.change_mark = '{}'::jsonb;
