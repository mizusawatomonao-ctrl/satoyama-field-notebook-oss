-- P1-01/02: self deletion has its own positive scope; contributor SELECT is
-- neither delegated nor widened. Cursor values are positions, never permits.
begin;

create function private.test_delete_ui_scope(p_subject uuid,p_participant uuid,p_scope uuid,p_survey uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  -- Read authorization uses a statement snapshot. Admission still obtains the
  -- PR1 scope/Observation/Survey locks and compares the sealed manifest there.
  select exists(select 1 from private.test_delete_scopes s join public.surveys v on v.id=s.survey_id
    left join private.official_survey_create_operations op on op.survey_id=v.id
    where s.id=p_scope and s.auth_subject=p_subject and s.participant_id=p_participant
      and s.survey_id=p_survey and s.enabled and s.scientific_nonadoption_confirmed
      and s.external_use_review_complete and v.authz_version=2 and v.creator_participant_id=p_participant
      and ((s.lineage='official_operation' and op.creator_participant_id=p_participant
        and op.program_id is not distinct from v.program_id and op.site_id is not distinct from v.site_id)
        or (s.lineage='reviewed_legacy_T0' and s.stage='T0' and op.survey_id is null
          and v.created_at<s.legacy_native_created_until))
      and not exists(select 1 from private.media_storage_seals where survey_id=v.id)
      and not exists(select 1 from private.legacy_survey_cutover_completions where survey_id=v.id)
      and not exists(select 1 from private.media_cutover_target_registrations where survey_id=v.id)
      and not exists(select 1 from private.cutover_readiness_artifacts where survey_id=v.id)
  );
$$;

create or replace function private.test_delete_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,
  p_session uuid,p_action text,p_observation uuid default null,p_request uuid default null,
  p_preview jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare participant uuid; o public.observations%rowtype; s private.test_delete_scopes%rowtype;
  j private.test_delete_jobs%rowtype; manifest jsonb; items jsonb='[]'; jobs jsonb='[]'; eligible boolean;
  cursor_at timestamptz; cursor_id uuid; stream text; last_item jsonb; last_job jsonb;
  next_item jsonb; next_job jsonb;
begin
  perform private.test_delete_assert_caller();
  participant:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
  if p_action='inspect' then
    select * into j from private.test_delete_jobs where request_id=p_request and observation_id=p_observation;
    if not found or j.auth_subject<>p_subject
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text
      or j.identity_manifest->>'observation_id' is distinct from p_observation::text
      or j.identity_manifest->>'creator_participant_id' is distinct from participant::text
      or j.identity_manifest->>'scope_id' is distinct from j.scope_id::text
      or j.identity_manifest->'scope'->>'auth_subject' is distinct from p_subject::text
      or j.identity_manifest->'scope'->>'participant_id' is distinct from participant::text
      or not private.test_delete_ui_scope(p_subject,participant,j.scope_id,(j.identity_manifest->>'survey_id')::uuid) then
      return jsonb_build_object('status','needs_check');
    end if;
    if j.state='done' and not exists(select 1 from public.observations where id=j.observation_id)
      and exists(select 1 from private.test_delete_tombstones where id_kind='observation' and target_id=j.observation_id and auth_subject=p_subject)
      and (j.identity_manifest->>'client_sync_id' is null or exists(select 1 from private.test_delete_tombstones
        where id_kind='client_sync' and target_id=(j.identity_manifest->>'client_sync_id')::uuid and auth_subject=p_subject)) then
      return jsonb_build_object('status','done');
    end if;
    begin
      manifest:=private.test_delete_manifest(j.scope_id,j.observation_id)||jsonb_build_object('scope_id',j.scope_id);
      if j.state<>'active' or (manifest-'scope') is distinct from (j.identity_manifest-'scope'-'request_binding'-'request_auth_session'-'request_auth_expires') then
        return jsonb_build_object('status','needs_check');
      end if;
    exception when no_data_found or insufficient_privilege or lock_not_available then
      return jsonb_build_object('status','needs_check');
    end;
    return jsonb_build_object('status','processing');
  elsif p_action='list' then
    stream:=coalesce(p_preview->>'stream','both');
    if stream not in ('both','observations','jobs') then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    cursor_at:=(p_preview->'cursor'->>'at')::timestamptz;
    cursor_id:=(p_preview->'cursor'->>'id')::uuid;
    if (cursor_at is null)<>(cursor_id is null) then raise exception 'test_delete_unavailable' using errcode='42501'; end if;
    if stream in ('both','observations') then
      for o in select x.* from public.observations x join private.test_delete_scopes sc
        on sc.auth_subject=p_subject and sc.participant_id=participant and sc.survey_id=x.survey_id
        where x.creator_participant_id=participant and x.observer_id=p_subject and x.observation_visibility='private'
          and x.created_at>=sc.created_from and x.created_at<sc.created_until
          and private.test_delete_ui_scope(p_subject,participant,sc.id,x.survey_id)
          and (cursor_at is null or (x.created_at,x.id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.id desc limit 21 loop
        if jsonb_array_length(items)=20 then next_item:=last_item; exit; end if;
        eligible:=false;
        begin
          select * into strict s from private.test_delete_scopes where auth_subject=p_subject
            and participant_id=participant and survey_id=o.survey_id;
          manifest:=private.test_delete_manifest(s.id,o.id);
          eligible:=not exists(select 1 from private.test_delete_jobs where observation_id=o.id);
        exception when no_data_found or insufficient_privilege or lock_not_available then eligible:=false;
        end;
        items:=items||jsonb_build_array(jsonb_build_object('observationId',o.id,
          'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at,'eligible',eligible));
        last_item:=jsonb_build_object('at',o.created_at,'id',o.id);
      end loop;
    end if;
    if stream in ('both','jobs') then
      -- A separate bounded continuation keeps older UNKNOWN jobs reachable even
      -- after their Observation is deleted and local receipts are lost.
      for j in select x.* from private.test_delete_jobs x where x.auth_subject=p_subject
        and x.identity_manifest->'request_binding'=p_binding
        and x.identity_manifest->>'request_auth_session'=p_session::text
        and x.identity_manifest->>'creator_participant_id'=participant::text
        and private.test_delete_ui_scope(p_subject,participant,x.scope_id,(x.identity_manifest->>'survey_id')::uuid)
        and (cursor_at is null or (x.created_at,x.request_id)<(cursor_at,cursor_id))
        order by x.created_at desc,x.request_id desc limit 21 loop
        if jsonb_array_length(jobs)=20 then next_job:=last_job; exit; end if;
        jobs:=jobs||jsonb_build_array(jsonb_build_object('observationId',j.observation_id,'requestId',j.request_id,
          'status',private.test_delete_ui(p_subject,p_expires,p_binding,p_session,'inspect',j.observation_id,j.request_id)->>'status'));
        last_job:=jsonb_build_object('at',j.created_at,'id',j.request_id);
      end loop;
    end if;
    return jsonb_build_object('items',items,'jobs',jobs,'nextCursor',next_item,'nextJobsCursor',next_job);
  elsif p_action not in ('preview','request') or p_action is null then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  select * into strict o from public.observations where id=p_observation;
  select * into strict s from private.test_delete_scopes where auth_subject=p_subject
    and participant_id=participant and survey_id=o.survey_id;
  if o.creator_participant_id is distinct from participant or o.observer_id is distinct from p_subject
    or not private.test_delete_ui_scope(p_subject,participant,s.id,o.survey_id) then
    raise exception 'test_delete_unavailable' using errcode='42501';
  end if;
  if p_action='request' then
    select * into j from private.test_delete_jobs where request_id=p_request;
    if found and (j.auth_subject<>p_subject or j.observation_id<>o.id or j.scope_id<>s.id
      or j.identity_manifest->'request_binding' is distinct from p_binding
      or j.identity_manifest->>'request_auth_session' is distinct from p_session::text) then
      raise exception 'test_delete_unavailable' using errcode='42501';
    end if;
    return private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,s.id,o.id,p_request,p_preview,false);
  end if;
  manifest:=private.test_delete_request_or_inspect(p_subject,p_expires,p_binding,p_session,s.id,o.id,null,null,true);
  select * into strict o from public.observations where id=p_observation;
  return jsonb_build_object('manifest',manifest,'summary',jsonb_build_object('observationId',o.id,
    'name',coalesce(nullif(o.current_vernacular_name,''),'名前未入力の観察'),'observedAt',o.observed_at));
end $$;

drop function private.test_delete_ui_membership(uuid,uuid);
revoke all on function private.test_delete_ui_scope(uuid,uuid,uuid,uuid),
  private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.test_delete_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb) to test_delete_server;
commit;
