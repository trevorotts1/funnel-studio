-- F98 — jobs, heartbeats and daily usage (Design 3, Design 9, Design 10).
--
-- Every table belongs to one company: it is created with company_id, has row
-- rules switched on in this same file, and its one policy compares company_id
-- with the company written in the signed-in session by public.app_company_id().
-- No table has a column for a secret value, a person's name or a contact
-- detail. Every statement is safe to apply twice: the second run creates and
-- changes nothing.

-- ---------------------------------------------------------------------------
-- Work: jobs
-- ---------------------------------------------------------------------------

create table if not exists public.jobs (
  id uuid primary key default gen_random_uuid(),
  sort_seq bigint generated always as identity unique not null,
  company_id uuid not null references public.companies(company_id) on delete restrict,
  kind text not null check (kind in ('turn', 'light', 'heavy')),
  state text not null default 'queued' check (state in ('queued', 'running', 'waiting', 'done', 'failed', 'stopped')),
  waiting_on text check (waiting_on is null or waiting_on in ('owner', 'model', 'approval', 'sign-in')),
  reason text check (reason is null or char_length(reason) between 1 and 300),
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  attempts integer not null default 0 check (attempts >= 0),
  request_key text not null check (char_length(request_key) between 1 and 128),
  chat_id uuid,
  run_id text check (run_id is null or char_length(run_id) between 1 and 128),
  payload jsonb not null default '{}'::jsonb check (jsonb_typeof(payload) = 'object'),
  stop_requested boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, request_key),
  unique (id, company_id),
  check ((state = 'waiting') = (waiting_on is not null))
);
create index if not exists jobs_company_created_idx on public.jobs (company_id, created_at, id);
create index if not exists jobs_state_created_idx on public.jobs (state, created_at, id);
create index if not exists jobs_company_state_idx on public.jobs (company_id, state);
create index if not exists jobs_company_run_idx on public.jobs (company_id, run_id) where run_id is not null;
-- One heavy job per company holds its slot while running or waiting on the
-- owner or an approval. A queued heavy job parked with a reason stays 'queued'
-- and does not count.
create unique index if not exists jobs_one_heavy_per_company
  on public.jobs (company_id)
  where kind = 'heavy' and state in ('running', 'waiting');
alter table public.jobs enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'jobs' and policyname = 'jobs_company_isolation'
  ) then
    execute $policy$create policy jobs_company_isolation on public.jobs for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.jobs to authenticated;

-- ---------------------------------------------------------------------------
-- Work: job_heartbeats
-- ---------------------------------------------------------------------------

create table if not exists public.job_heartbeats (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  job_id uuid not null,
  beat_at timestamptz not null default now(),
  lease_expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (job_id, company_id) references public.jobs(id, company_id) on delete cascade,
  check (lease_expires_at > beat_at)
);
create index if not exists job_heartbeats_company_job_idx on public.job_heartbeats (company_id, job_id, beat_at desc);
alter table public.job_heartbeats enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'job_heartbeats' and policyname = 'job_heartbeats_company_isolation'
  ) then
    execute $policy$create policy job_heartbeats_company_isolation on public.job_heartbeats for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select, insert, update, delete on public.job_heartbeats to authenticated;

-- One atomic heartbeat: only the current claim (running, same attempt) renews
-- its lease; a late heartbeat from a lost attempt changes nothing.
create or replace function public.app_heartbeat_job(
  p_job_id uuid,
  p_company_id uuid,
  p_attempt integer,
  p_beat_at timestamptz,
  p_lease_expires_at timestamptz
)
returns setof public.jobs
language plpgsql
as $$
declare
  updated public.jobs%rowtype;
begin
  update public.jobs
     set heartbeat_at = p_beat_at,
         lease_expires_at = p_lease_expires_at,
         updated_at = p_beat_at
   where id = p_job_id
     and company_id = p_company_id
     and state = 'running'
     and attempts = p_attempt
  returning * into updated;
  if not found then
    return;
  end if;
  insert into public.job_heartbeats (company_id, job_id, beat_at, lease_expires_at)
  values (p_company_id, p_job_id, p_beat_at, p_lease_expires_at);
  return next updated;
  return;
end
$$;

-- ---------------------------------------------------------------------------
-- Work: daily_usage
-- ---------------------------------------------------------------------------

create table if not exists public.daily_usage (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(company_id) on delete restrict,
  day date not null,
  jobs_started integer not null default 0 check (jobs_started >= 0),
  sandbox_seconds bigint not null default 0 check (sandbox_seconds >= 0),
  pictures integer not null default 0 check (pictures >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, day)
);
create index if not exists daily_usage_company_day_idx on public.daily_usage (company_id, day);
alter table public.daily_usage enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'daily_usage' and policyname = 'daily_usage_company_isolation'
  ) then
    execute $policy$create policy daily_usage_company_isolation on public.daily_usage for all to authenticated using (company_id = public.app_company_id()) with check (company_id = public.app_company_id())$policy$;
  end if;
end
$$;
grant select on public.daily_usage to authenticated;

-- One atomic usage bump for the keeper (service role) only. The keeper writes
-- with the server key; signed-in sessions and the worker cannot write daily
-- usage (see the rules at the end of this file).
create or replace function public.app_bump_daily_usage(
  p_company_id uuid,
  p_day date,
  p_jobs integer default 0,
  p_sandbox_seconds bigint default 0,
  p_pictures integer default 0
)
returns void
language sql
as $$
  insert into public.daily_usage (company_id, day, jobs_started, sandbox_seconds, pictures, created_at, updated_at)
  values (
    p_company_id,
    p_day,
    greatest(p_jobs, 0),
    greatest(p_sandbox_seconds, 0),
    greatest(p_pictures, 0),
    now(),
    now()
  )
  on conflict (company_id, day) do update set
    jobs_started = public.daily_usage.jobs_started + greatest(p_jobs, 0),
    sandbox_seconds = public.daily_usage.sandbox_seconds + greatest(p_sandbox_seconds, 0),
    pictures = public.daily_usage.pictures + greatest(p_pictures, 0),
    updated_at = now();
$$;

-- F94: give the tables created above the write-role and worker wall rules.
-- F98: 0002_walls.sql runs its table loop again for the three tables above and
-- gives the worker its access. Daily usage stays written only by the keeper
-- with the server key: people and the worker may read their company's row and
-- nothing more. The revoke comes after the loop because the loop grants the
-- worker write access again.
select public.app_apply_walls();
revoke insert, update, delete, truncate on public.daily_usage from authenticated, worker;
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'daily_usage' and policyname = 'daily_usage_server_only_insert'
  ) then
    execute $policy$create policy daily_usage_server_only_insert on public.daily_usage as restrictive for insert to authenticated, worker with check (false)$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'daily_usage' and policyname = 'daily_usage_server_only_update'
  ) then
    execute $policy$create policy daily_usage_server_only_update on public.daily_usage as restrictive for update to authenticated, worker using (false) with check (false)$policy$;
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public' and tablename = 'daily_usage' and policyname = 'daily_usage_server_only_delete'
  ) then
    execute $policy$create policy daily_usage_server_only_delete on public.daily_usage as restrictive for delete to authenticated, worker using (false)$policy$;
  end if;
end
$$;
