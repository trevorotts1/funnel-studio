-- F64 — the app's own tables (docs/CONTRACT.md section 7).
--
-- Every table belongs to one company: it is created with company_id, has row
-- rules switched on in this same file, and its one policy compares company_id
-- with the company written in the signed-in session by public.app_company_id().
-- No table has a column for a secret value, a person's name or a contact
-- detail. Every statement is safe to apply twice: the second run creates and
-- changes nothing.

-- Supabase provides the authenticated role; a plain PostgreSQL test database
-- gets it here so the same file applies there too.
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
end
$$;

-- The company of the signed-in person, read from the session's app_metadata
-- claim (put there by Supabase's access token hook from memberships, F94).
create or replace function public.app_company_id()
returns uuid
language plpgsql
stable
as $$
declare
  claim text;
begin
  claim := coalesce(
    auth.jwt() -> 'app_metadata' ->> 'company_id',
    auth.jwt() ->> 'company_id'
  );
  return nullif(claim, '')::uuid;
end
$$;

grant usage on schema public to authenticated;

-- ---------------------------------------------------------------------------
-- Companies and people
-- ---------------------------------------------------------------------------

create table if not exists public.companies (
  company_id uuid primary key default gen_random_uuid(),
  company_name text not null check (char_length(company_name) between 1 and 200),
  app_on boolean not null default false,
  created_at timestamptz not null default now()
);
alter table public.companies enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'companies' and policyname = 'companies_company_isolation'
  ) then
    execute $policy$create policy companies_company_isolation on public.companies for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.companies to authenticated;

create table if not exists public.memberships (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  user_id uuid not null,
  role text not null default 'member' check (role in ('owner', 'member')),
  created_at timestamptz not null default now(),
  unique (company_id, user_id)
);
create index if not exists memberships_company_idx on public.memberships (company_id);
alter table public.memberships enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'memberships' and policyname = 'memberships_company_isolation'
  ) then
    execute $policy$create policy memberships_company_isolation on public.memberships for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.memberships to authenticated;

create table if not exists public.paired_boxes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  public_key text not null check (char_length(public_key) between 16 and 8192),
  box_address text not null check (box_address ~ '^https://'),
  paired_at timestamptz not null default now(),
  last_seen_at timestamptz,
  revoked_at timestamptz,
  unique (company_id, public_key)
);
create index if not exists paired_boxes_company_idx on public.paired_boxes (company_id);
alter table public.paired_boxes enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'paired_boxes' and policyname = 'paired_boxes_company_isolation'
  ) then
    execute $policy$create policy paired_boxes_company_isolation on public.paired_boxes for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.paired_boxes to authenticated;

create table if not exists public.pairing_codes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  code_hash text not null check (char_length(code_hash) between 16 and 512),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  used_by_box_id uuid references public.paired_boxes(id) on delete set null,
  unique (code_hash),
  check (expires_at > created_at),
  check (expires_at <= created_at + interval '10 minutes')
);
create index if not exists pairing_codes_company_idx on public.pairing_codes (company_id);
alter table public.pairing_codes enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'pairing_codes' and policyname = 'pairing_codes_company_isolation'
  ) then
    execute $policy$create policy pairing_codes_company_isolation on public.pairing_codes for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.pairing_codes to authenticated;

create table if not exists public.used_passes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  pass_id text not null check (char_length(pass_id) between 1 and 128),
  box_id uuid not null references public.paired_boxes(id) on delete restrict,
  owner_id uuid not null,
  issued_at timestamptz not null,
  expires_at timestamptz not null,
  used_at timestamptz not null default now(),
  unique (pass_id),
  check (expires_at > issued_at)
);
create index if not exists used_passes_company_idx on public.used_passes (company_id);
alter table public.used_passes enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'used_passes' and policyname = 'used_passes_company_isolation'
  ) then
    execute $policy$create policy used_passes_company_isolation on public.used_passes for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.used_passes to authenticated;

-- ---------------------------------------------------------------------------
-- App records
-- ---------------------------------------------------------------------------

create table if not exists public.chats (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  title text not null default '' check (char_length(title) <= 200),
  state text not null default 'idle' check (state in ('idle', 'working', 'waiting')),
  last_activity_at timestamptz not null default now(),
  hidden boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, company_id)
);
create index if not exists chats_company_activity_idx on public.chats (company_id, hidden, last_activity_at desc);
alter table public.chats enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'chats' and policyname = 'chats_company_isolation'
  ) then
    execute $policy$create policy chats_company_isolation on public.chats for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.chats to authenticated;

create table if not exists public.turns (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  chat_id uuid not null,
  seq integer not null check (seq >= 1),
  role text not null check (role in ('owner', 'agent')),
  text text not null check (char_length(text) between 1 and 20000),
  page_ref text,
  request_key text,
  edited_from_id uuid references public.turns(id) on delete set null,
  origin_tag text not null check (origin_tag like 'studio:%'),
  created_at timestamptz not null default now(),
  unique (chat_id, seq),
  unique (id, company_id),
  foreign key (chat_id, company_id) references public.chats(id, company_id) on delete cascade
);
create unique index if not exists turns_company_request_key_uidx on public.turns (company_id, request_key) where request_key is not null;
create index if not exists turns_chat_seq_idx on public.turns (chat_id, seq);
alter table public.turns enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'turns' and policyname = 'turns_company_isolation'
  ) then
    execute $policy$create policy turns_company_isolation on public.turns for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.turns to authenticated;

create table if not exists public.chat_campaign_links (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  chat_id uuid not null,
  run_id text not null check (char_length(run_id) between 1 and 128),
  linked_at timestamptz not null default now(),
  unique (chat_id, run_id),
  foreign key (chat_id, company_id) references public.chats(id, company_id) on delete cascade
);
create index if not exists chat_campaign_links_company_run_idx on public.chat_campaign_links (company_id, run_id);
alter table public.chat_campaign_links enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'chat_campaign_links' and policyname = 'chat_campaign_links_company_isolation'
  ) then
    execute $policy$create policy chat_campaign_links_company_isolation on public.chat_campaign_links for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.chat_campaign_links to authenticated;

create table if not exists public.dashboards (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  dashboard_name text not null check (char_length(dashboard_name) between 1 and 120),
  layout jsonb not null default '{}'::jsonb check (jsonb_typeof(layout) = 'object'),
  tiles jsonb not null default '[]'::jsonb check (jsonb_typeof(tiles) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, dashboard_name)
);
create index if not exists dashboards_company_idx on public.dashboards (company_id);
alter table public.dashboards enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'dashboards' and policyname = 'dashboards_company_isolation'
  ) then
    execute $policy$create policy dashboards_company_isolation on public.dashboards for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.dashboards to authenticated;

create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  scope text not null check (scope in ('me', 'company')),
  text text not null check (char_length(text) between 1 and 500),
  author_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists notes_company_scope_idx on public.notes (company_id, scope);
alter table public.notes enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'notes' and policyname = 'notes_company_isolation'
  ) then
    execute $policy$create policy notes_company_isolation on public.notes for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.notes to authenticated;

create table if not exists public.screen_prefs (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  user_id uuid not null,
  look text not null default 'dark' check (look in ('dark', 'light')),
  menu_width text not null default 'rail' check (menu_width in ('rail', 'wide')),
  dismissed_tips jsonb not null default '[]'::jsonb check (jsonb_typeof(dismissed_tips) = 'array'),
  setup_progress_seen jsonb not null default '[]'::jsonb check (jsonb_typeof(setup_progress_seen) = 'array'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, user_id)
);
create index if not exists screen_prefs_company_idx on public.screen_prefs (company_id);
alter table public.screen_prefs enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'screen_prefs' and policyname = 'screen_prefs_company_isolation'
  ) then
    execute $policy$create policy screen_prefs_company_isolation on public.screen_prefs for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.screen_prefs to authenticated;

create table if not exists public.answer_marks (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  turn_id uuid not null,
  user_id uuid not null,
  mark text not null check (mark in ('up', 'down')),
  created_at timestamptz not null default now(),
  unique (turn_id, user_id),
  foreign key (turn_id, company_id) references public.turns(id, company_id) on delete cascade
);
create index if not exists answer_marks_company_idx on public.answer_marks (company_id);
alter table public.answer_marks enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'answer_marks' and policyname = 'answer_marks_company_isolation'
  ) then
    execute $policy$create policy answer_marks_company_isolation on public.answer_marks for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.answer_marks to authenticated;

create table if not exists public.knowledge_files (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  kind text not null check (kind in ('offer', 'audience', 'brand', 'file')),
  file_name text not null check (char_length(file_name) between 1 and 240),
  storage_path text,
  mime_type text,
  bytes bigint check (bytes is null or bytes >= 0),
  created_at timestamptz not null default now(),
  removed_at timestamptz
);
create index if not exists knowledge_files_company_active_idx on public.knowledge_files (company_id) where removed_at is null;
alter table public.knowledge_files enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'knowledge_files' and policyname = 'knowledge_files_company_isolation'
  ) then
    execute $policy$create policy knowledge_files_company_isolation on public.knowledge_files for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.knowledge_files to authenticated;

create table if not exists public.queued_messages (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  chat_id uuid not null,
  text text not null check (char_length(text) between 1 and 20000),
  page_ref text,
  request_key text,
  created_at timestamptz not null default now(),
  consumed_at timestamptz,
  turn_id uuid references public.turns(id) on delete set null,
  foreign key (chat_id, company_id) references public.chats(id, company_id) on delete cascade
);
create unique index if not exists queued_messages_company_request_key_uidx on public.queued_messages (company_id, request_key) where request_key is not null;
create index if not exists queued_messages_pending_idx on public.queued_messages (chat_id, created_at) where consumed_at is null;
alter table public.queued_messages enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'queued_messages' and policyname = 'queued_messages_company_isolation'
  ) then
    execute $policy$create policy queued_messages_company_isolation on public.queued_messages for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.queued_messages to authenticated;
