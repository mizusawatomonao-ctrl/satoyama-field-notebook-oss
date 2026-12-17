begin;

-- Decorate only the already authorized, bounded list page. In particular this
-- does not rerun eligibility checks or create previews to sort or count rows.
alter function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  rename to test_delete_bundle_ui_before_display;
revoke all on function private.test_delete_bundle_ui_before_display(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public,anon,authenticated,service_role,test_delete_server;

create function private.test_delete_bundle_ui(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_action text,p_observation uuid default null,p_request uuid default null,p_preview jsonb default null)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare page jsonb; items jsonb;
begin
  page:=private.test_delete_bundle_ui_before_display(
    p_subject,p_expires,p_binding,p_session,p_action,p_observation,p_request,p_preview
  );
  if p_action<>'list' or p_preview->'displayVersion' is distinct from '1'::jsonb then
    return page;
  end if;
  select coalesce(jsonb_agg(i.item||jsonb_build_object(
    'locationLabel',l.name,
    'mediaCounts',jsonb_build_object('photos',counts.photos,'videos',counts.videos))
    order by i.position),'[]'::jsonb)
  into items
  from jsonb_array_elements(page->'items') with ordinality i(item,position)
  join public.observations o on o.id=(i.item->>'observationId')::uuid
  left join public.locations l on l.id=o.location_id
  cross join lateral (
    select count(*) filter (where media.kind='image') photos,
      count(*) filter (where media.kind='video') videos
    from (
      select a.id,a.media_type::text kind from public.media_assets a where a.observation_id=o.id
      union
      select s.media_id,split_part(s.source_mime,'/',1)
      from private.owner_preview_sources s
      join private.owner_preview_receipts r using (media_id,operation_id,storage_path)
      where s.observation_id=o.id and s.subject=p_subject
    ) media
  ) counts;
  return jsonb_set(page,'{items}',items);
end $$;

revoke all on function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  from public,anon,authenticated,service_role;
grant execute on function private.test_delete_bundle_ui(uuid,timestamptz,jsonb,uuid,text,uuid,uuid,jsonb)
  to test_delete_server;

-- A stop is an owner action on the migrated record. Its availability does
-- not require an active disposal configuration, an open scope, or a seal token.
create function private.test_delete_candidate_for_display(p_subject uuid,p_expires timestamptz,p_binding jsonb,p_session uuid,
  p_observation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare result jsonb; o public.observations%rowtype;
begin
  result:=private.test_delete_candidate(
    p_subject,p_expires,p_binding,p_session,p_observation,null
  );
  select * into strict o from public.observations where id=p_observation;
  if not exists(select 1 from private.legacy_survey_cutover_completions where survey_id=o.survey_id)
    or exists(select 1 from private.migrated_disposal_stops where observation_id=o.id)
    or exists(select 1 from private.test_delete_jobs where observation_id=o.id)
  then return result; end if;
  begin
    perform private.test_delete_closed_membership(o.survey_id,p_subject,o.creator_participant_id);
    perform private.migrated_disposal_lineage(o.survey_id,o.id,p_subject,o.creator_participant_id);
  exception when insufficient_privilege or lock_not_available then
    return result;
  end;
  return result||jsonb_build_object('stopAvailable',true);
end $$;

revoke all on function private.test_delete_candidate_for_display(uuid,timestamptz,jsonb,uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function private.test_delete_candidate_for_display(uuid,timestamptz,jsonb,uuid,uuid)
  to test_delete_server;

commit;
