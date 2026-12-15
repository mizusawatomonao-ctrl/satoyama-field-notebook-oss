begin;

-- Keep the existing target and authorization reader as the source of each
-- observation/request pair. Add historical evidence only to its authorized rows.
alter function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  rename to test_delete_bundle_ui_fixed;
revoke all on function private.test_delete_bundle_ui_fixed(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public, anon, authenticated, service_role, test_delete_server;

create function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  result jsonb;
  history jsonb;
begin
  result:=private.test_delete_bundle_ui_fixed(p_subject,p_expires,p_binding,p_session,
    p_action,p_observation,p_request,p_preview);
  -- The previously deployed app uses a strict response schema. It may still
  -- serve requests while Hosted applies this migration and Vercel rolls out.
  if p_preview->'showHistory' is distinct from 'true'::jsonb then return result; end if;
  if p_action='list' then
    select coalesce(jsonb_agg(entry.value ||
      case when proof.checked_at is not null
        then jsonb_build_object('lastConfirmedAt',proof.checked_at)
        else '{}'::jsonb end order by entry.position),'[]'::jsonb)
    into history
    from jsonb_array_elements(result->'jobs') with ordinality entry(value,position)
    left join private.test_delete_jobs job
      on job.request_id=(entry.value->>'requestId')::uuid
      and job.observation_id=(entry.value->>'observationId')::uuid
      and job.auth_subject=p_subject and job.target_kind='t0_observation' and job.state='done'
    left join lateral (
      select event.value->>'at' as checked_at
      from jsonb_array_elements(job.cleanup_evidence) with ordinality event(value,position)
      where event.value->>'result'='done'
      order by event.position desc limit 1
    ) proof on true;
    return jsonb_set(result,'{jobs}',history);
  elsif p_action='inspect' and result->>'state'='done' and result ? 'job_id' then
    select jsonb_build_object('lastConfirmedAt',event.value->>'at') into history
    from private.test_delete_jobs job
    cross join lateral jsonb_array_elements(job.cleanup_evidence) with ordinality event(value,position)
    where job.id=(result->>'job_id')::uuid and job.request_id=(result->>'requestId')::uuid
      and job.observation_id=p_observation and job.auth_subject=p_subject
      and job.target_kind='t0_observation' and job.state='done' and event.value->>'result'='done'
      and event.value->>'at' is not null
    order by event.position desc limit 1;
    return result || coalesce(history,'{}'::jsonb);
  end if;
  return result;
end $$;

revoke all on function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public, anon, authenticated, service_role;
grant execute on function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  to test_delete_server;

-- A deleted observation still proves that the referenced parents had an
-- observation. Until a trusted source classifies its use, it must stay unknown.
create table private.test_delete_parent_provenance (
  job_id uuid not null references private.test_delete_jobs(id) on delete restrict,
  parent_kind text not null check (parent_kind in ('survey','site','location','program')),
  parent_id uuid not null,
  evidence_kind text not null check (evidence_kind in ('observation','place_change')),
  evidence_id uuid not null,
  recorded_at timestamptz not null default clock_timestamp(),
  primary key (job_id,parent_kind,parent_id,evidence_kind,evidence_id)
);
comment on table private.test_delete_parent_provenance is
  'Version 1 observation use evidence. The referenced parent has unclassified use, not proof of pure test use or non-use.';
create index test_delete_parent_provenance_parent_idx
  on private.test_delete_parent_provenance(parent_kind,parent_id);
alter table private.test_delete_parent_provenance enable row level security;
revoke all on table private.test_delete_parent_provenance from public, anon, authenticated, service_role, test_delete_server;

create function private.test_delete_save_parent_provenance() returns trigger
language plpgsql security definer set search_path='' as $$
declare
  target_observation_id uuid;
  disposing_job uuid;
begin
  if tg_relid='public.observations'::regclass then
    target_observation_id:=old.id;
  else
    target_observation_id:=old.observation_id;
  end if;
  select job.id into disposing_job
  from private.test_delete_jobs job
  where job.observation_id=target_observation_id
    and job.target_kind in ('t0_observation','observation_no_media') and job.state='active'
    and job.executor_backend=pg_backend_pid() and job.executor_xid=pg_current_xact_id_if_assigned();
  if disposing_job is null then return old; end if;

  if tg_relid='public.observations'::regclass then
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'observation', old.id
    from public.surveys survey
    left join public.locations location on location.id=old.location_id
    cross join lateral (values
      ('survey',survey.id),('program',survey.program_id),('site',survey.site_id),
      ('site',location.site_id),('location',survey.location_id),('location',old.location_id)
    ) parent(kind,id)
    where survey.id=old.survey_id and parent.id is not null;
  else
    insert into private.test_delete_parent_provenance(job_id,parent_kind,parent_id,evidence_kind,evidence_id)
    select distinct disposing_job, parent.kind, parent.id, 'place_change', old.id
    from (values
      ('site',old.old_site_id),('site',old.new_site_id),
      ('location',old.old_location_id),('location',old.new_location_id)
    ) parent(kind,id)
    where parent.id is not null;
  end if;
  return old;
end $$;
revoke all on function private.test_delete_save_parent_provenance() from public, anon, authenticated, service_role, test_delete_server;
create trigger test_delete_observation_parent_provenance before delete on public.observations
  for each row execute function private.test_delete_save_parent_provenance();
create trigger test_delete_place_parent_provenance before delete on public.place_change_events
  for each row execute function private.test_delete_save_parent_provenance();

create function private.test_delete_parent_provenance_immutable() returns trigger
language plpgsql set search_path='' as $$
begin
  raise exception 'test_delete_parent_provenance_immutable' using errcode='42501';
end $$;
revoke all on function private.test_delete_parent_provenance_immutable() from public, anon, authenticated, service_role, test_delete_server;
create trigger test_delete_parent_provenance_immutable before update or delete on private.test_delete_parent_provenance
  for each row execute function private.test_delete_parent_provenance_immutable();
create trigger test_delete_parent_provenance_no_truncate before truncate on private.test_delete_parent_provenance
  for each statement execute function private.test_delete_parent_provenance_immutable();
commit;
