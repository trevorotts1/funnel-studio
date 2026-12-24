-- F105 — events and live updates (Design 3, C13; Design 12 proof 2).
--
-- Screens read stored events from the table, then listen on one private
-- Realtime channel for their company. This file:
--   * names the one topic, company:<company_id>;
--   * lets a signed-in session receive broadcasts on its own company's topic
--     only, never another company's and never send its own;
--   * sends each newly stored event to that private topic as it is written
--     (a broadcast, never a table-change update and never a public channel).
-- It creates no table: the engine's own events table is made by the pinned
-- engine's store (F95). Everything is guarded so the file also applies, twice,
-- to a plain PostgreSQL database with no realtime schema.

create or replace function public.app_live_topic(p_company_id text)
returns text
language sql
immutable
as $$
  select case
    when p_company_id is null or p_company_id = '' then null
    else 'company:' || p_company_id
  end;
$$;

-- One newly stored event goes to the company's private topic only. The row may
-- come from the engine's store (company in client_id) or from the app's own
-- shape (company in company_id); the whole row is carried as the event.
create or replace function public.app_live_broadcast_event()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row jsonb;
  v_company text;
  v_topic text;
begin
  v_row := to_jsonb(NEW);
  v_company := coalesce(v_row ->> 'company_id', v_row ->> 'client_id');
  v_topic := public.app_live_topic(v_company);
  if v_topic is null then
    return NEW;
  end if;
  if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is null then
    return NEW;
  end if;
  -- private = true: public channels carry nothing of this app.
  perform realtime.send(v_row, 'event', v_topic, true);
  return NEW;
end;
$$;

-- Attach the broadcast to the engine's events table when it is already there.
-- The pinned engine's store creates its tables through F95, after migrations
-- run; app_live_attach_events() attaches the same trigger once they exist.
create or replace function public.app_live_attach_events()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_table text;
begin
  foreach v_table in array array['public.events', 'engine.events', 'ufa.events'] loop
    if to_regclass(v_table) is not null then
      execute format('drop trigger if exists app_live_events_broadcast on %s', v_table);
      execute format(
        'create trigger app_live_events_broadcast after insert on %s for each row execute function public.app_live_broadcast_event()',
        v_table
      );
    end if;
  end loop;
end;
$$;

do $$
begin
  perform public.app_live_attach_events();
end;
$$;

-- Private channel authorization (Supabase Realtime). A signed-in session may
-- receive broadcast messages on its own company's private topic and nothing
-- else. No send policy is granted: events come from the database trigger.
do $$
begin
  if to_regclass('realtime.messages') is not null then
    -- Its row rules are on already, and the table is Supabase's own: "alter table" here stops the migration (42501).

    if not exists (
      select 1 from pg_policies
      where schemaname = 'realtime' and tablename = 'messages' and policyname = 'app_live_company_receive'
    ) then
      execute $policy$
        create policy app_live_company_receive on realtime.messages
        for select to authenticated
        using (
          extension = 'broadcast'
          and (select realtime.topic()) = public.app_live_topic((select public.app_company_id())::text)
        )
      $policy$;
    end if;
  end if;
end;
$$;
