-- Selected Survey capability; deployment never approves, seals or cuts over data.
begin;
do $$ begin
  if exists(select 1 from private.media_storage_seals) then
    raise exception 'existing_inert_seal_must_not_be_implicitly_activated';
  end if;
end $$;
alter table private.media_storage_seals drop constraint media_storage_seals_fixed_cohort;

create table private.m6_selected_seal_receipts (
  survey_id uuid not null references public.surveys(id) on delete restrict,
  approval_revision bigint not null,
  readiness_id uuid not null references private.cutover_readiness_artifacts(id) on delete restrict,
  operation_id uuid not null unique,
  source_snapshot jsonb not null,
  byte_evidence jsonb not null,
  sealed_at timestamptz not null,
  primary key(survey_id,approval_revision),
  foreign key(survey_id,approval_revision) references private.media_cutover_target_registrations(survey_id,revision) on delete restrict
);
create table private.m6_transition_gate (
  backend integer not null, transaction_id xid8 not null,
  survey_id uuid not null, stage text not null check(stage in('seal','cutover')),
  old_row jsonb, new_row jsonb, marker jsonb, consumed boolean not null default false,
  primary key(backend,transaction_id)
);
alter table private.m6_selected_seal_receipts owner to postgres;
alter table private.m6_transition_gate owner to postgres;
alter table private.m6_selected_seal_receipts enable row level security;
alter table private.m6_transition_gate enable row level security;
revoke all on private.m6_selected_seal_receipts,private.m6_transition_gate from public,anon,authenticated,service_role,m6_approval_writer;
create trigger selected_seal_immutable before update or delete or truncate on private.m6_selected_seal_receipts
  for each statement execute function private.reject_preservation_mutation();

create function private.m7_gate_matches(p_old public.surveys,p_new public.surveys)
returns boolean language sql volatile security definer set search_path='' as $$
  select p_old.authz_version=1 and p_new.authz_version=2 and exists(
    select 1 from private.m6_transition_gate where backend=pg_backend_pid()
      and transaction_id=pg_current_xact_id() and stage='cutover' and not consumed
      and survey_id=p_old.id and old_row=to_jsonb(p_old)
      and new_row-'updated_at'=to_jsonb(p_new)-'updated_at')
$$;
create function private.consume_m7_survey_transition()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  if old.authz_version=1 and new.authz_version=2 then
    update private.m6_transition_gate set consumed=true where backend=pg_backend_pid()
      and transaction_id=pg_current_xact_id() and stage='cutover' and not consumed
      and old_row=to_jsonb(old) and new_row=to_jsonb(new);
    if not found then raise exception 'm7_exact_transition_required' using errcode='42501'; end if;
  end if;
  return new;
end $$;
create trigger surveys_zzz_m7_exact before update on public.surveys
  for each row execute function private.consume_m7_survey_transition();
create function private.guard_selected_seal_marker()
returns trigger language plpgsql security definer set search_path='' as $$
begin
  update private.m6_transition_gate set consumed=true where backend=pg_backend_pid()
    and transaction_id=pg_current_xact_id() and stage='seal' and not consumed and marker=to_jsonb(new);
  if not found then raise exception 'trusted_selected_seal_required' using errcode='42501'; end if;
  return new;
end $$;
create trigger media_storage_seals_trusted_insert before insert on private.media_storage_seals
  for each row execute function private.guard_selected_seal_marker();

-- Exact complete descendant sets, including cross-Survey correction provenance.
create function private.m6_live_science(p_survey uuid)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare obs uuid[]; media uuid[]; objects uuid[]; result jsonb:='{}'; name text; rows jsonb;
begin
  select coalesce(array_agg(o.id),'{}') into obs from public.observations o
    where o.survey_id=p_survey or exists(select 1 from public.observation_survey_change_events e
      where e.observation_id=o.id and p_survey in(e.old_survey_id,e.new_survey_id));
  select coalesce(array_agg(id),'{}') into media from public.media_assets where observation_id=any(obs);
  select coalesce(array_agg(id),'{}') into objects from private.protected_media_objects where media_asset_id=any(media);
  foreach name in array array['surveys','observations','media_assets','observation_survey_change_events',
    'observation_time_change_events','survey_time_change_events','place_change_events','v1_archive_state_events',
    'session_lifecycle_events','media_derivatives','media_metadata_extractions','media_creator_attributions',
    'protected_media_objects','protected_media_object_keys'] loop
    execute format('select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),''[]''::jsonb) from %s t where %s',
      case when name in('media_creator_attributions','protected_media_objects','protected_media_object_keys')
        then 'private.'||name else 'public.'||name end,
      case name when 'surveys' then 't.id=$1' when 'observations' then 't.id=any($2)'
        when 'media_assets' then 't.id=any($3)' when 'survey_time_change_events' then 't.survey_id=$1'
        when 'session_lifecycle_events' then 't.survey_id=$1'
        when 'place_change_events' then 't.survey_id=$1 or t.observation_id=any($2)'
        when 'v1_archive_state_events' then 't.survey_id=$1 or t.observation_id=any($2)'
        when 'observation_survey_change_events' then 't.observation_id=any($2)'
        when 'observation_time_change_events' then 't.observation_id=any($2)'
        when 'protected_media_object_keys' then 't.protected_media_object_id=any($4)'
        else 't.media_asset_id=any($3)' end)
      into rows using p_survey,obs,media,objects;
    result:=result||jsonb_build_object(name,rows);
  end loop;
  return result;
end $$;
create function private.m6_records_equal(a jsonb,b jsonb)
returns boolean language plpgsql immutable security invoker set search_path='' as $$
declare name text; left_rows jsonb; right_rows jsonb;
begin
  if a is null or b is null or (select array_agg(key order by key) from jsonb_object_keys(a) key)
    is distinct from (select array_agg(key order by key) from jsonb_object_keys(b) key) then return false; end if;
  for name,left_rows in select * from jsonb_each(a) loop
    right_rows:=b->name;
    if jsonb_typeof(left_rows)<>'array' or jsonb_typeof(right_rows)<>'array'
      or jsonb_array_length(left_rows)<>jsonb_array_length(right_rows)
      or exists((select value from jsonb_array_elements(left_rows) except select value from jsonb_array_elements(right_rows))
        union all (select value from jsonb_array_elements(right_rows) except select value from jsonb_array_elements(left_rows))) then return false; end if;
  end loop;
  return true;
end $$;

-- Resolve both endpoints before checking the persisted seal, then lock/re-read.
-- This never derives read authority from historical Survey references.
create function private.guard_selected_seal_mutation()
returns trigger language plpgsql security definer set search_path='' as $$
declare row_data jsonb; ids uuid[]:='{}'; obs_id uuid; media_id uuid; object_id uuid; sid uuid;
begin
  if tg_table_name='surveys' and tg_op='UPDATE' then
    if private.m7_gate_matches(old,new) then return new; end if;
  end if;
  for row_data in select x from unnest(array[case when tg_op<>'INSERT' then to_jsonb(old) end,
    case when tg_op<>'DELETE' then to_jsonb(new) end]) x where x is not null loop
    if tg_table_name='surveys' then ids:=ids||array[(row_data->>'id')::uuid];
    elsif tg_table_name='objects' then
      ids:=ids||array(select unnest(array[o.survey_id]
          ||array(select old_survey_id from public.observation_survey_change_events where observation_id=o.id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=o.id))
        from private.protected_media_object_keys k join private.protected_media_objects po on po.id=k.protected_media_object_id
        join public.media_assets m on m.id=po.media_asset_id join public.observations o on o.id=m.observation_id
        where k.storage_bucket=row_data->>'bucket_id' and k.storage_path=row_data->>'name');
    else
      ids:=ids||array[(row_data->>'survey_id')::uuid,(row_data->>'old_survey_id')::uuid,(row_data->>'new_survey_id')::uuid];
      obs_id:=(row_data->>'observation_id')::uuid;
      if tg_table_name='observations' then obs_id:=(row_data->>'id')::uuid; end if;
      media_id:=(row_data->>'media_asset_id')::uuid;
      if tg_table_name='media_assets' then media_id:=(row_data->>'id')::uuid; obs_id:=(row_data->>'observation_id')::uuid; end if;
      if tg_table_name='protected_media_object_keys' then
        object_id:=(row_data->>'protected_media_object_id')::uuid;
        select media_asset_id into media_id from private.protected_media_objects where id=object_id;
      end if;
      if obs_id is null and media_id is not null then select observation_id into obs_id from public.media_assets where id=media_id; end if;
      if obs_id is not null then
        select survey_id into sid from public.observations where id=obs_id;
        ids:=ids||array[sid]||array(select old_survey_id from public.observation_survey_change_events where observation_id=obs_id)
          ||array(select new_survey_id from public.observation_survey_change_events where observation_id=obs_id);
      end if;
    end if;
  end loop;
  for sid in select distinct x from unnest(ids) x where x is not null order by x loop
    perform 1 from public.surveys where id=sid for update;
    if exists(select 1 from private.media_storage_seals where survey_id=sid) then
      raise exception 'selected_survey_is_sealed' using errcode='42501';
    end if;
  end loop;
  if tg_op='DELETE' then return old; end if; return new;
end $$;
do $$ declare name text; schema_name text; begin
  foreach name in array array['surveys','observations','media_assets','media_derivatives','media_metadata_extractions',
    'place_change_events','observation_time_change_events','observation_survey_change_events','survey_time_change_events',
    'v1_archive_state_events','session_lifecycle_events','media_creator_attributions','protected_media_objects','protected_media_object_keys','objects'] loop
    schema_name:=case when name='objects' then 'storage' when name in('media_creator_attributions','protected_media_objects','protected_media_object_keys') then 'private' else 'public' end;
    execute format('create trigger %I before insert or update or delete on %I.%I for each row execute function private.guard_selected_seal_mutation()',name||'_0000_selected_seal',schema_name,name);
  end loop;
end $$;

create function private.m6_selected_barrier_active()
returns boolean language sql stable security invoker set search_path='' as $$
  select current_setting('session_replication_role')='origin'
    and (select count(*) from pg_trigger t join pg_class c on c.oid=t.tgrelid
      join pg_namespace n on n.oid=c.relnamespace
      where t.tgfoid='private.guard_selected_seal_mutation()'::regprocedure
        and t.tgenabled='O' and t.tgname=c.relname||'_0000_selected_seal'
        and c.relrowsecurity and n.nspname in('public','private','storage'))=15
    and exists(select 1 from pg_trigger where tgrelid='public.surveys'::regclass
      and tgname='surveys_zzz_m7_exact' and tgenabled='O'
      and tgfoid='private.consume_m7_survey_transition()'::regprocedure)
$$;

create function private.prepare_selected_survey_transition(p_intent jsonb,p_manifest jsonb,p_records jsonb,p_stage text,p_operation uuid)
returns void language plpgsql volatile security definer set search_path='' as $$
declare sid uuid:=(p_intent->'target'->>'survey_id')::uuid; receipt jsonb;
begin
  if not private.m6_approval_caller_is_safe() or current_setting('role')<>'m6_approval_writer'
    or p_stage not in('seal','cutover') or p_operation is null or not private.m6_selected_barrier_active()
    then raise exception 'm6_transition_rejected' using errcode='42501'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_operation::text,1));
  perform 1 from public.surveys where id=sid for update;
  if exists(select 1 from private.legacy_survey_cutover_completions where survey_id=sid)
    or not exists(select 1 from private.media_cutover_target_registrations where operation_id=(p_intent->'target'->>'operation_id')::uuid) then
    raise exception 'm6_transition_rejected' using errcode='42501'; end if;
  receipt:=private.register_m6_survey_approval(p_intent,p_manifest);
  if receipt->>'status'<>'replayed' then raise exception 'approval_required' using errcode='42501'; end if;
  if p_stage='seal' and not private.m6_records_equal(private.m6_live_science(sid),p_records) then
    raise exception 'm6_descendant_manifest_mismatch' using errcode='22023'; end if;
  if p_stage='cutover' and not exists(select 1 from private.m6_selected_seal_receipts r
    join private.cutover_readiness_artifacts a on a.id=r.readiness_id
    where r.survey_id=sid and r.approval_revision=(p_intent->'target'->>'approval_revision')::bigint
      and a.revision=(p_intent->'target'->>'intended_manifest_revision')::bigint
      and a.manifest_digest_sha256=p_manifest->>'manifest_digest_sha256'
      and private.m6_records_equal(r.source_snapshot,private.m6_live_science(sid))
      and exists(select 1 from private.media_storage_seals where survey_id=sid)) then
    raise exception 'current_seal_and_barrier_required' using errcode='42501'; end if;
end $$;

create function private.seal_selected_survey(p_intent jsonb,p_manifest jsonb,p_records jsonb,p_evidence jsonb,p_operation uuid)
returns uuid language plpgsql volatile security definer set search_path='' as $$
declare sid uuid:=(p_intent->'target'->>'survey_id')::uuid; approval_rev bigint:=(p_intent->'target'->>'approval_revision')::bigint;
  ready uuid; m record; creator uuid; object_id uuid; marker private.media_storage_seals%rowtype; at_time timestamptz:=clock_timestamp();
begin
  perform private.prepare_selected_survey_transition(p_intent,p_manifest,p_records,'seal',p_operation);
  if p_evidence->>'execution_mode' is distinct from 'storage'
    or (jsonb_array_length(p_evidence->'results')=0 and jsonb_array_length(p_records->'media_assets')>0)
    or exists(select 1 from jsonb_array_elements(p_evidence->'results') e where e->>'status' is distinct from 'MATCH'
      or (e->>'retrieval_complete')::boolean is distinct from true)
    or exists(select 1 from public.media_assets ma join public.observations o on o.id=ma.observation_id
      where o.id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'observations'))
      and not exists(select 1 from jsonb_array_elements(p_evidence->'results') e where e->>'media_id'=ma.id::text
        and e->>'bucket'=ma.storage_bucket and e->>'key'=ma.storage_path
        and (e->>'observed_byte_size')::bigint=ma.file_size_bytes and e->>'observed_sha256'=ma.checksum_sha256))
    or exists(select 1 from jsonb_array_elements(p_records->'media_derivatives') d
      where not exists(select 1 from jsonb_array_elements(p_evidence->'results') e where e->>'object_class'='derivative'
        and e->>'media_id'=d->>'media_asset_id' and e->>'key'=d->>'storage_path' and e->>'status'='MATCH')) then
    raise exception 'verified_storage_bytes_required' using errcode='22023'; end if;
  if exists(select 1 from private.m6_selected_seal_receipts where survey_id=sid and approval_revision=approval_rev) then
    raise exception 'seal_already_exists' using errcode='23505'; end if;
  -- Preserve identities; attribution and registry facts are additions, never copies.
  for m in select ma.* from public.media_assets ma where ma.id in
    (select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets')) loop
    select id into strict creator from public.participants where legacy_profile_id=m.owner_id;
    if not exists(select 1 from private.media_creator_attributions where media_asset_id=m.id) then
      insert into private.media_creator_attributions(media_asset_id,participant_id,source_kind,source_legacy_owner_id)
        values(m.id,creator,'legacy_owner_mapping',m.owner_id);
    elsif not exists(select 1 from private.media_creator_attributions where media_asset_id=m.id and participant_id=creator
      and source_legacy_owner_id=m.owner_id) then raise exception 'creator_attribution_mismatch'; end if;
    select id into object_id from private.protected_media_objects where media_asset_id=m.id and object_class='original';
    if object_id is null then insert into private.protected_media_objects(media_asset_id,object_class) values(m.id,'original') returning id into object_id; end if;
    if not exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and storage_bucket=m.storage_bucket and storage_path=m.storage_path) then
      insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        values(object_id,m.storage_bucket,m.storage_path);
    end if;
  end loop;
  -- M1 owns logical identity/FK and exact-key validation. Preserve derivatives
  -- in this same transaction, before any readiness/seal becomes visible.
  for m in select d.*,ma.storage_bucket from public.media_derivatives d
    join public.media_assets ma on ma.id=d.media_asset_id
    where ma.id in(select (value->>'id')::uuid from jsonb_array_elements(p_records->'media_assets')) loop
    select id into object_id from private.protected_media_objects where media_asset_id=m.media_asset_id
      and object_class='derivative' and derivative_kind=m.kind and profile_version=m.profile_version;
    if object_id is null then
      insert into private.protected_media_objects(media_asset_id,object_class,derivative_kind,profile_version)
        values(m.media_asset_id,'derivative',m.kind,m.profile_version) returning id into object_id;
    end if;
    if exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and (storage_bucket,storage_path) is distinct from (m.storage_bucket,m.storage_path)) then
      raise exception 'derivative_protection_key_mismatch' using errcode='23514';
    end if;
    if not exists(select 1 from private.protected_media_object_keys where protected_media_object_id=object_id
      and storage_bucket=m.storage_bucket and storage_path=m.storage_path) then
      insert into private.protected_media_object_keys(protected_media_object_id,storage_bucket,storage_path)
        values(object_id,m.storage_bucket,m.storage_path);
    end if;
  end loop;
  insert into private.cutover_readiness_artifacts(survey_id,intended_program_id,revision,manifest_format_version,manifest_digest_sha256,verified_at)
    values(sid,(p_intent->'target'->>'intended_program_id')::uuid,(p_intent->'target'->>'intended_manifest_revision')::bigint,
      (p_manifest->>'manifest_format_version')::int,p_manifest->>'manifest_digest_sha256',clock_timestamp())
    on conflict(survey_id,revision) do nothing;
  select id into strict ready from private.cutover_readiness_artifacts where survey_id=sid
    and revision=(p_intent->'target'->>'intended_manifest_revision')::bigint
    and manifest_digest_sha256=p_manifest->>'manifest_digest_sha256';
  if not exists(select 1 from private.media_storage_seals where survey_id=sid) then
    marker:=row(sid,p_operation,(p_intent->'actor'->>'participant_id')::uuid,at_time,
      (select approval_audit_reference from private.media_cutover_target_registrations where survey_id=sid and revision=approval_rev))::private.media_storage_seals;
    insert into private.m6_transition_gate(backend,transaction_id,survey_id,stage,marker)
      values(pg_backend_pid(),pg_current_xact_id(),sid,'seal',to_jsonb(marker));
    insert into private.media_storage_seals select (marker).*;
    delete from private.m6_transition_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id() and consumed;
  end if;
  insert into private.m6_selected_seal_receipts values(sid,approval_rev,ready,p_operation,private.m6_live_science(sid),p_evidence,clock_timestamp());
  return ready;
end $$;

-- Existing RPC remains closed to all API roles. Only its exact private producer
-- can reach the version change; knowing UUIDs or setting GUCs never suffices.
create or replace function public.upgrade_survey_authorization(p_survey_id uuid,p_program_id uuid,p_reason text,p_correlation_id uuid default null)
returns void language plpgsql security definer set search_path='' as $$
begin
  if not exists(select 1 from private.m6_transition_gate where backend=pg_backend_pid()
    and transaction_id=pg_current_xact_id() and stage='cutover' and survey_id=p_survey_id
    and new_row->>'program_id'=p_program_id::text and not consumed) then
    raise exception 'trusted_m7_operation_required' using errcode='42501'; end if;
  update public.surveys set authz_version=2,program_id=p_program_id where id=p_survey_id;
end $$;
revoke all on function public.upgrade_survey_authorization(uuid,uuid,text,uuid) from public,anon,authenticated,service_role;

create function private.cutover_selected_survey(p_intent jsonb,p_manifest jsonb,p_records jsonb,p_operation uuid)
returns uuid language plpgsql volatile security definer set search_path='' as $$
declare sid uuid:=(p_intent->'target'->>'survey_id')::uuid; s public.surveys%rowtype; expected public.surveys%rowtype;
  ready uuid; at_time timestamptz; program uuid:=(p_intent->'target'->>'intended_program_id')::uuid;
begin
  perform private.prepare_selected_survey_transition(p_intent,p_manifest,p_records,'cutover',p_operation);
  select * into strict s from public.surveys where id=sid;
  if exists(select 1 from public.session_memberships where survey_id=sid) then raise exception 'unexpected_membership'; end if;
  select readiness_id into strict ready from private.m6_selected_seal_receipts where survey_id=sid
    and approval_revision=(p_intent->'target'->>'approval_revision')::bigint;
  at_time:=clock_timestamp();
  expected:=s; expected.authz_version:=2; expected.program_id:=program; expected.updated_at:=transaction_timestamp();
  insert into private.m6_transition_gate(backend,transaction_id,survey_id,stage,old_row,new_row)
    values(pg_backend_pid(),pg_current_xact_id(),sid,'cutover',to_jsonb(s),to_jsonb(expected));
  insert into public.session_memberships(survey_id,participant_id,role,status,generation,valid_from,valid_until,granted_by_participant_id,grant_reason)
    values(sid,s.creator_participant_id,'contributor','active',1,at_time,null,s.creator_participant_id,'legacy_media_cutover');
  insert into public.session_membership_events(survey_id,participant_id,action,role_after,status_after,valid_from,generation,actor_participant_id,reason)
    values(sid,s.creator_participant_id,'granted','contributor','active',at_time,1,s.creator_participant_id,'legacy_media_cutover');
  perform public.upgrade_survey_authorization(sid,program,'selected media-aware cutover',p_operation);
  if not exists(select 1 from private.m6_transition_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id() and consumed) then
    raise exception 'm7_transition_not_consumed'; end if;
  insert into private.legacy_survey_cutover_completions(survey_id,operation_id,correlation_id,readiness_id,program_id,manifest_digest_sha256,
    actor_participant_id,recorded_creator_participant_id,creator_membership_generation,cutover_at,from_authz_version,to_authz_version,
    legacy_started_at,legacy_ended_at,legacy_field_ended_at,legacy_field_end_version,actual_field_finish_known)
    values(sid,p_operation,p_operation,ready,program,p_manifest->>'manifest_digest_sha256',(p_intent->'actor'->>'participant_id')::uuid,
      s.creator_participant_id,1,at_time,1,2,s.started_at,s.ended_at,s.field_ended_at,s.field_end_version,s.field_ended_at is not null);
  perform private.insert_security_audit('survey_authz_upgraded','participant',(p_intent->'actor'->>'participant_id')::uuid,
    (p_intent->'actor'->>'auth_subject')::uuid,(p_intent->'actor'->>'binding_id')::uuid,(p_intent->'actor'->>'binding_epoch')::bigint,
    'survey',sid,'selected media-aware cutover',p_operation);
  delete from private.m6_transition_gate where backend=pg_backend_pid() and transaction_id=pg_current_xact_id();
  return sid;
end $$;

-- Preserve ordinary guards verbatim; only the exact private M7 transition passes.
create or replace function private.guard_g0_v1_write()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_old jsonb; v_new jsonb; v_row jsonb; v_ids uuid[] := '{}';
  v_survey_id uuid; v_observation_id uuid; v_media_id uuid; v_version smallint;
begin
  if tg_op='UPDATE' and tg_table_name='surveys' then
    if private.m7_gate_matches(old,new) then return new; end if;
  end if;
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

create or replace function private.guard_survey_mutation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_identity record;
  v_gate_consumed boolean := false;
begin
  if tg_op='UPDATE' and tg_table_name='surveys' then
    if private.m7_gate_matches(old,new) then return new; end if;
  end if;
  select * into strict v_identity from private.current_identity();
  if tg_op = 'INSERT' then
    new.creator_participant_id := v_identity.participant_id;
    if new.authz_version = 1 then
      if new.program_id is not null or v_identity.auth_kind <> 'permanent' then
        raise exception 'legacy_survey_insert_invalid' using errcode = '42501';
      end if;
    elsif new.authz_version = 2 then
      delete from private.official_survey_create_gate g
       where g.survey_id = new.id
         and g.creator_participant_id = v_identity.participant_id
         and g.auth_subject = auth.uid()
         and g.auth_subject = new.owner_id
         and g.auth_subject = new.observer_id
         and g.operation_id = new.client_sync_id
         and g.program_id = new.program_id
         and g.site_id = new.site_id
         and g.location_id is not distinct from new.location_id
         and g.started_at = new.started_at
         and g.time_zone = new.time_zone
         and g.weather is not distinct from new.weather
         and g.air_temperature_c is not distinct from new.air_temperature_c
         and g.notes is not distinct from new.notes
      returning true into v_gate_consumed;
      if not coalesce(v_gate_consumed, false) then
        raise exception 'official_session_rpc_required' using errcode = '42501';
      end if;
    else
      raise exception 'unknown_survey_authz_version' using errcode = '42501';
    end if;
    return new;
  end if;

  if new.authz_version <> old.authz_version
     and current_setting('satoyama.authz_cutover', true) <> 'on' then
    raise exception 'survey_authz_version_server_controlled' using errcode = '42501';
  end if;
  if old.authz_version = 2 and new.authz_version <> 2 then
    raise exception 'survey_authz_downgrade_forbidden' using errcode = 'check_violation';
  end if;
  if new.program_id is distinct from old.program_id
     and current_setting('satoyama.authz_cutover', true) <> 'on' then
    raise exception 'survey_program_immutable' using errcode = 'check_violation';
  end if;
  if new.creator_participant_id <> old.creator_participant_id then
    raise exception 'survey_creator_participant_immutable' using errcode = 'check_violation';
  end if;
  if old.authz_version = 2 and old.ended_at is not null
     and new.ended_at is distinct from old.ended_at then
    raise exception 'ended_session_cannot_reopen' using errcode = 'check_violation';
  end if;
  if old.authz_version = 2 and old.archived_at is not null
     and new.archived_at is distinct from old.archived_at then
    raise exception 'archived_session_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

do $$ declare name text; signature text; begin
  foreach name in array array['m7_gate_matches','consume_m7_survey_transition','guard_selected_seal_marker',
    'm6_live_science','m6_records_equal','guard_selected_seal_mutation','m6_selected_barrier_active','prepare_selected_survey_transition',
    'seal_selected_survey','cutover_selected_survey'] loop
    for signature in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid=p.pronamespace
      where n.nspname='private' and p.proname=name loop
      execute 'alter function '||signature||' owner to postgres';
      execute 'revoke all on function '||signature||' from public,anon,authenticated,service_role,m6_approval_writer';
    end loop;
  end loop;
end $$;
grant execute on function private.prepare_selected_survey_transition(jsonb,jsonb,jsonb,text,uuid),
  private.seal_selected_survey(jsonb,jsonb,jsonb,jsonb,uuid),private.cutover_selected_survey(jsonb,jsonb,jsonb,uuid) to m6_approval_writer;
commit;
