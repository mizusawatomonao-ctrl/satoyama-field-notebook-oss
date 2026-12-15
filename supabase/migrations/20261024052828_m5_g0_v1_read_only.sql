-- M5-G0: final relational write boundary. No operational migration exception.
-- main merge automatically applies this freeze on Hosted: separate approval required.
begin;

create function private.guard_g0_v1_write()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_old jsonb; v_new jsonb; v_row jsonb; v_ids uuid[] := '{}';
  v_survey_id uuid; v_observation_id uuid; v_media_id uuid; v_version smallint;
begin
  if tg_op <> 'INSERT' then v_old := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then v_new := to_jsonb(new); end if;
  if tg_table_name = 'surveys' then
    if (v_old->>'authz_version')::int = 1 or (v_new->>'authz_version')::int = 1 then
      raise exception 'legacy_v1_read_only' using errcode = '42501';
    end if;
  else
    -- Resolve BOTH endpoints without caller RLS. The existing guards still
    -- authorize v2; this function never grants authority or changes a row.
    for v_row in select x from unnest(array[v_old,v_new]) x where x is not null loop
      if tg_table_name in ('observations','place_change_events',
          'observation_time_change_events','survey_time_change_events',
          'v1_archive_state_events') then
        v_survey_id := (v_row->>'survey_id')::uuid;
        -- History can carry its historical Survey as well as a current
        -- Observation parent. Neither reference may overwrite the other.
        if v_survey_id is not null then v_ids := array_append(v_ids,v_survey_id); end if;
        v_observation_id := (v_row->>'observation_id')::uuid;
        if v_observation_id is not null then
          select survey_id into v_survey_id from public.observations where id=v_observation_id;
        end if;
      elsif tg_table_name = 'observation_survey_change_events' then
        v_ids := v_ids || array[(v_row->>'old_survey_id')::uuid,(v_row->>'new_survey_id')::uuid];
        continue;
      else
        if tg_table_name = 'media_assets' then
          v_observation_id := (v_row->>'observation_id')::uuid;
        else
          v_media_id := (v_row->>'media_asset_id')::uuid;
          select observation_id into v_observation_id from public.media_assets where id=v_media_id;
        end if;
        select survey_id into v_survey_id from public.observations where id=v_observation_id;
      end if;
      if v_survey_id is not null then v_ids := array_append(v_ids,v_survey_id); end if;
    end loop;
    -- Same deterministic parent lock family as 0023. Re-read after waiting.
    for v_survey_id in select distinct x from unnest(v_ids) x where x is not null order by x loop
      select authz_version into v_version from public.surveys where id=v_survey_id for update;
      if v_version = 1 then
        raise exception 'legacy_v1_read_only' using errcode = '42501';
      end if;
    end loop;
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
alter function private.guard_g0_v1_write() owner to postgres;
revoke all on function private.guard_g0_v1_write() from public,anon,authenticated,service_role;

-- Preserve the existing reviewed Site-only upgrade, which copies legacy values
-- to protected storage before replacing public labels. This is NOT M7 authority.
-- The only producer encloses that exact pre-existing operation, with no SQL or
-- callback supplied by its caller. Invalid reviews roll back gate and operation.
create table private.g0_site_preservation_gate (
  transaction_id xid8 not null, backend integer not null, site_id uuid not null,
  primary key(transaction_id,backend,site_id)
);
alter table private.g0_site_preservation_gate enable row level security;
revoke all on private.g0_site_preservation_gate from public,anon,authenticated,service_role;
alter function public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid)
  rename to upgrade_site_authorization_pre_g0;
alter function public.upgrade_site_authorization_pre_g0(uuid,jsonb,jsonb,text,uuid) set schema private;
revoke all on function private.upgrade_site_authorization_pre_g0(uuid,jsonb,jsonb,text,uuid)
  from public,anon,authenticated,service_role;
create function public.upgrade_site_authorization(
  p_site_id uuid,p_site_review jsonb,p_location_reviews jsonb,p_reason text,p_correlation_id uuid default null
) returns void language plpgsql security definer set search_path = '' as $$
begin
  perform private.lock_site_authority_scope(p_site_id);
  insert into private.g0_site_preservation_gate values(pg_current_xact_id(),pg_backend_pid(),p_site_id);
  perform private.upgrade_site_authorization_pre_g0(p_site_id,p_site_review,p_location_reviews,p_reason,p_correlation_id);
  delete from private.g0_site_preservation_gate where transaction_id=pg_current_xact_id()
    and backend=pg_backend_pid() and site_id=p_site_id;
end;
$$;
revoke all on function public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.upgrade_site_authorization(uuid,jsonb,jsonb,text,uuid) to authenticated;

create function private.guard_g0_v1_parent()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_site uuid; v_protected boolean;
begin
  if tg_table_name='sites' then
    v_site:=old.id;
    select exists(select 1 from public.surveys where site_id=old.id and authz_version=1)
      or exists(select 1 from public.place_change_events e
        left join public.observations o on o.id=e.observation_id
        join public.surveys s on s.id=coalesce(e.survey_id,o.survey_id)
        where s.authz_version=1 and old.id in(e.old_site_id,e.new_site_id)) into v_protected;
  else
    v_site:=old.site_id;
    -- Include ancestors of referenced locations. Unrelated locations and
    -- ordinary v2 membership/revocation/Session management remain independent.
    with recursive used(id) as (
      select location_id from public.surveys where authz_version=1
      union
      select o.location_id from public.observations o join public.surveys s on s.id=o.survey_id where s.authz_version=1
      union
      select e.old_location_id from public.place_change_events e
        left join public.observations o on o.id=e.observation_id
        join public.surveys s on s.id=coalesce(e.survey_id,o.survey_id) where s.authz_version=1
      union
      select e.new_location_id from public.place_change_events e
        left join public.observations o on o.id=e.observation_id
        join public.surveys s on s.id=coalesce(e.survey_id,o.survey_id) where s.authz_version=1
    ), ancestors(id,parent_location_id) as (
      select l.id,l.parent_location_id from public.locations l join used u on u.id=l.id
      union
      select l.id,l.parent_location_id from public.locations l join ancestors a on a.parent_location_id=l.id
    ) select exists(select 1 from ancestors where id=old.id) into v_protected;
  end if;
  if v_protected and not exists(select 1 from private.g0_site_preservation_gate
      where transaction_id=pg_current_xact_id() and backend=pg_backend_pid() and site_id=v_site) then
    raise exception 'legacy_v1_parent_read_only' using errcode='42501';
  end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end;
$$;
revoke all on function private.guard_g0_v1_parent() from public,anon,authenticated,service_role;
create trigger sites_000_g0_parent before update or delete on public.sites
  for each row execute function private.guard_g0_v1_parent();
create trigger locations_02_g0_parent before update or delete on public.locations
  for each row execute function private.guard_g0_v1_parent();

do $$
declare v_table text;
begin
  foreach v_table in array array['surveys','observations','media_assets',
    'media_metadata_extractions','media_derivatives','place_change_events',
    'observation_time_change_events','observation_survey_change_events',
    'survey_time_change_events','v1_archive_state_events'] loop
    execute format('create trigger %I before insert or update or delete on public.%I
      for each row execute function private.guard_g0_v1_write()',
      v_table || '_000_g0_v1_read_only',v_table);
  end loop;
end;
$$;

-- Fail closed even for indirect calls from an existing definer. There is no
-- GUC/role exemption. M7 must replace this boundary in a separately reviewed
-- forward migration with exact transaction/revision/approval/audit authority.
create or replace function public.upgrade_survey_authorization(
  p_survey_id uuid,p_program_id uuid,p_reason text,p_correlation_id uuid default null
) returns void language plpgsql security definer set search_path = '' as $$
begin raise exception 'legacy_v1_read_only' using errcode='42501'; end;
$$;
revoke all on function public.upgrade_survey_authorization(uuid,uuid,text,uuid)
  from public,anon,authenticated,service_role;

-- Close v1-only mutation RPCs BEFORE their historical receipt/replay branches.
-- Read-only history SELECT remains governed by the existing policies.
create or replace function private.change_v1_archive_state(
  p_entity_kind text,p_target_id uuid,p_archive boolean,p_reason text,p_request_id uuid
) returns uuid language plpgsql security invoker set search_path = '' as $$
begin raise exception 'legacy_v1_read_only' using errcode='42501'; end;
$$;
create or replace function public.correct_observation_survey_v1(
  p_observation_id uuid,p_old_survey_id uuid,p_new_survey_id uuid,p_reason text,p_request_id uuid
) returns uuid language plpgsql security definer set search_path = '' as $$
begin raise exception 'legacy_v1_read_only' using errcode='42501'; end;
$$;
create or replace function public.correct_survey_time_v1(
  p_survey_id uuid,p_started_at timestamptz,p_ended_at timestamptz,p_reason text,
  p_request_id uuid,p_review_receipt text,p_confirm_outside_window boolean
) returns uuid language plpgsql security definer set search_path = '' as $$
begin raise exception 'legacy_v1_read_only' using errcode='42501'; end;
$$;
revoke all on function public.correct_observation_survey_v1(uuid,uuid,uuid,text,uuid),
  public.correct_survey_time_v1(uuid,timestamptz,timestamptz,text,uuid,text,boolean),
  public.archive_observation_v1(uuid,text,uuid),public.restore_observation_v1(uuid,text,uuid),
  public.archive_survey_v1(uuid,text,uuid),public.restore_survey_v1(uuid,text,uuid)
  from public,anon,authenticated,service_role;

commit;
