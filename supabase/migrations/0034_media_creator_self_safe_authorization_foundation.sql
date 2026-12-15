-- M3: relational identity only. No raw policies, Storage, backfill or cutover.
begin;

-- Closed invoker predicate for reuse inside trusted postgres-owned call chains.
-- Always resolve the current parent; preservation attribution carries no Survey
-- snapshot authority. Session archive does not revoke effective contributor read.
create function private.can_read_media_creator_self_v2(p_media_asset_id uuid)
returns boolean language plpgsql stable security invoker set search_path = '' as $$
declare v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return exists (
    select 1 from public.media_assets ma
    join public.observations o on o.id = ma.observation_id
    join public.surveys s on s.id = o.survey_id
    join private.media_creator_attributions a on a.media_asset_id = ma.id
    where ma.id = p_media_asset_id and ma.archived_at is null
      and o.archived_at is null and s.authz_version = 2
      and private.has_session_membership(s.id, true)
      and a.participant_id = v_identity.participant_id
  );
exception when others then return false;
end;
$$;

-- Definer is required to read client-closed raw/provenance tables. Authorize
-- the Observation's current Survey before serializing the exact five fields.
create function public.get_observation_media_creator_safe(p_observation_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_survey_id uuid;
begin
  select s.id into v_survey_id from public.observations o
    join public.surveys s on s.id = o.survey_id
    where o.id = p_observation_id and o.archived_at is null and s.authz_version = 2;
  if not found or not private.has_session_membership(v_survey_id, true) then
    raise exception 'observation_media_unavailable' using errcode = '42501';
  end if;
  return coalesce((
    select pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
      'media_asset_id', ma.id, 'observation_id', ma.observation_id,
      'media_type', ma.media_type, 'media_role', ma.media_role,
      'display_order', ma.display_order) order by ma.display_order, ma.created_at, ma.id)
    from public.media_assets ma
    where ma.observation_id = p_observation_id
      and private.can_read_media_creator_self_v2(ma.id)
  ), '[]'::jsonb);
end;
$$;

alter function private.can_read_media_creator_self_v2(uuid) owner to postgres;
revoke all on function private.can_read_media_creator_self_v2(uuid) from public, anon, authenticated, service_role;
alter function public.get_observation_media_creator_safe(uuid) owner to postgres;
revoke all on function public.get_observation_media_creator_safe(uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_observation_media_creator_safe(uuid) to authenticated;

commit;
