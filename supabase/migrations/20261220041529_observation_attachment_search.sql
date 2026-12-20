begin;

-- Only completed individual operations with the current catalogue and their
-- durable evidence can account for a past attachment on a live Observation.
create function private.observation_search_terminal_media(
  j private.test_delete_jobs, p_subject uuid, p_actor uuid, p_survey uuid
) returns boolean language sql stable security invoker set search_path='' as $$
  select case
    when j.parent_job_id is not null or j.media_id is null or j.state<>'done'
      or j.auth_subject is distinct from p_subject
      or j.identity_manifest->>'creator_participant_id' is distinct from p_actor::text
      or j.identity_manifest->>'survey_id' is distinct from p_survey::text
      or exists(select 1 from public.media_assets where id=j.media_id)
      then false
    when private.media_disposal_is_parent(j.target_kind) then
      private.media_disposal_job_status(j)->>'state'='done'
    when j.target_kind='t0_photo' then
      j.cleanup_evidence->-1->>'result'='done'
      and j.cleanup_evidence @> '[{"storage":"absent"}]'::jsonb
      and j.identity_manifest->'original'->>'path' is not null
      and not exists(select 1 from storage.objects s where s.bucket_id='v2-media'
        and s.name in (j.identity_manifest->'original'->>'path',j.identity_manifest->'thumbnail'->>'path'))
      and exists(select 1 from private.test_delete_tombstones t
        where t.auth_subject=p_subject and t.id_kind='media' and t.target_id=j.media_id)
    else false
  end
$$;

-- NULL covers live, pending and unproved attachments. No reason, count or
-- identity for an excluded attachment crosses the search boundary.
create function private.observation_search_empty_state(
  o public.observations, p_subject uuid, p_actor uuid
) returns text language plpgsql stable security invoker set search_path='' as $$
declare
  proved uuid[];
  r record;
  snapshot jsonb;
  parent_sealed boolean;
  saw_parent boolean := false;
begin
  if exists(select 1 from public.media_assets a where a.observation_id=o.id)
    or exists(select 1 from private.test_delete_jobs j where j.observation_id=o.id and j.state='active')
    or exists(select 1 from private.media_delivery_preparations d where d.observation_id=o.id)
    or exists(select 1 from private.test_delete_tombstones t where t.id_kind='observation' and t.target_id=o.id)
  then return null; end if;

  select coalesce(array_agg(j.media_id),'{}'::uuid[]) into proved
    from private.test_delete_jobs j
    where j.observation_id=o.id and private.observation_search_terminal_media(j,p_subject,p_actor,o.survey_id);

  if exists(select 1 from private.test_delete_jobs j where j.observation_id=o.id
      and j.parent_job_id is null and not coalesce(j.media_id=any(proved),false))
    or exists(select 1 from private.owner_preview_sources s where s.observation_id=o.id and (
      s.subject<>p_subject or s.creator_id<>p_actor or not (s.media_id=any(proved))
      or exists(select 1 from storage.objects k where k.bucket_id='v2-previews' and k.name=s.storage_path)
    ))
    or exists(select 1 from private.original_retirements t where t.observation_id=o.id and (
      t.subject<>p_subject or t.participant_id<>p_actor or t.state<>'server_original_retired'
      or t.live_media_id is not null or not (t.media_id=any(proved))
      or private.media_disposal_catalog(t.bucket,t.path) is not null
    ))
    or exists(select 1 from private.media_upload_reservations u where u.observation_id=o.id and (
      u.auth_subject<>p_subject or u.participant_id<>p_actor or u.live_observation_id is not null
      or not exists(select 1 from private.media_creator_attributions a
        where a.source_reservation_id=u.id and a.media_asset_id=any(proved))
    ))
  then return null; end if;

  select exists(select 1 from private.legacy_survey_cutover_completions c
    where c.survey_id=o.survey_id) into parent_sealed;
  -- A cutover receipt is the inventory for pre-cutover attachments. A receipt
  -- from another survey containing this ID also has to be accounted for.
  for r in
    select c.survey_id, k.source_snapshot
    from private.legacy_survey_cutover_completions c
    join private.m6_selected_seal_receipts k
      on (k.readiness_id,k.survey_id)=(c.readiness_id,c.survey_id)
    where c.survey_id=o.survey_id
      or k.source_snapshot->'observations' @> jsonb_build_array(jsonb_build_object('id',o.id))
  loop
    snapshot:=r.source_snapshot;
    saw_parent:=saw_parent or r.survey_id=o.survey_id;
    if jsonb_typeof(snapshot->'observations') is distinct from 'array'
      or jsonb_typeof(snapshot->'media_assets') is distinct from 'array'
      or exists(select 1 from jsonb_array_elements(snapshot->'media_assets') a
        where a->>'observation_id'=o.id::text and not exists(
          select 1 from unnest(proved) m where m::text=a->>'id'))
    then return null; end if;
  end loop;
  if parent_sealed and not saw_parent then return null; end if;

  return case when cardinality(proved)>0 then 'history_only' else 'none' end;
end $$;

create function private.search_own_observations_without_attachments(
  p_subject uuid, p_expires timestamptz, p_binding jsonb, p_session uuid,
  p_survey uuid, p_from timestamptz, p_through timestamptz, p_unnamed boolean,
  p_after_at timestamptz, p_after_id uuid
) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid; result jsonb;
begin
  perform private.test_delete_assert_caller();
  if p_unnamed is null or (p_after_at is null)<>(p_after_id is null) or p_from>p_through then
    raise exception 'observation_search_unavailable' using errcode='42501';
  end if;
  begin
    actor:=private.test_delete_identity(p_subject,p_expires,p_binding,p_session);
    perform private.test_delete_assert_account_available(p_subject);
  exception when no_data_found or insufficient_privilege then
    raise exception 'observation_search_unavailable' using errcode='42501';
  end;

  with matches as materialized (
    select o.id,o.observed_at,o.survey_id,s.started_at,s.time_zone,
      coalesce(nullif(btrim(o.current_vernacular_name),''),nullif(btrim(o.current_scientific_name),'')) name,
      nullif(left(btrim(o.notes),180),'') note,
      st.name site_name,
      empty.state
    from public.observations o
    join public.surveys s on s.id=o.survey_id and s.authz_version=2
    join public.session_memberships m on m.survey_id=s.id and m.participant_id=actor
      and m.role='contributor' and m.status='active' and m.valid_from<=statement_timestamp()
      and (m.valid_until is null or m.valid_until>statement_timestamp())
    left join public.sites st on st.id=s.site_id and st.authz_version=1 and st.owner_id=p_subject
    cross join lateral (select private.observation_search_empty_state(o,p_subject,actor) state offset 0) empty
    where o.creator_participant_id=actor and o.owner_id=p_subject and o.observer_id=p_subject
      and o.archived_at is null
      and (p_survey is null or o.survey_id=p_survey)
      and (p_from is null or o.observed_at>=p_from)
      and (p_through is null or o.observed_at<=p_through)
      and (not p_unnamed or (coalesce(o.current_vernacular_name,'')='' and coalesce(o.current_scientific_name,'')=''))
      and (p_after_at is null or (o.observed_at,o.id)<(p_after_at,p_after_id))
      and empty.state is not null
    order by o.observed_at desc,o.id desc
    limit 21
  ), page as (select * from matches order by observed_at desc,id desc limit 20)
  select jsonb_build_object(
    'rows',coalesce((select jsonb_agg(jsonb_build_object(
      'id',id,'observedAt',observed_at,'name',name,'note',note,
      'surveyId',survey_id,'surveyStartedAt',started_at,'surveyTimeZone',time_zone,
      'surveyLabel',site_name,'attachmentState',state
    ) order by observed_at desc,id desc) from page),'[]'::jsonb),
    'next',case when (select count(*) from matches)>20 then (
      select jsonb_build_object('at',observed_at,'id',id) from page order by observed_at,id limit 1
    ) end
  ) into result;
  return result;
end $$;

revoke all on function private.observation_search_terminal_media(private.test_delete_jobs,uuid,uuid,uuid),
  private.observation_search_empty_state(public.observations,uuid,uuid),
  private.search_own_observations_without_attachments(uuid,timestamptz,jsonb,uuid,uuid,timestamptz,timestamptz,boolean,timestamptz,uuid)
  from public,anon,authenticated,service_role,test_delete_server;
grant execute on function private.search_own_observations_without_attachments(uuid,timestamptz,jsonb,uuid,uuid,timestamptz,timestamptz,boolean,timestamptz,uuid)
  to test_delete_server;

commit;
