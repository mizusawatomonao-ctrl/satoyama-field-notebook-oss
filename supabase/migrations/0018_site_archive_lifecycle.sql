-- S1.5: one-way Site archive and Survey/Site lifecycle serialization.
-- PostgreSQL requires a newly added enum value to commit before it is used.
alter type public.security_audit_action add value if not exists 'site_archived';

begin;

alter table public.audit_events drop constraint audit_events_action_target_match;
alter table public.audit_events add constraint audit_events_action_target_match check (
  (action::text in ('participant_backfilled', 'participant_provisioned') and target_type::text = 'participant')
  or (action::text in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type::text = 'auth_binding')
  or (action::text in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type::text = 'global_administrator')
  or (action::text in ('program_created', 'program_archived') and target_type::text = 'program')
  or (action::text = 'program_leader_granted' and target_type::text = 'program_role')
  or (action::text = 'program_leader_revoked' and target_type::text = 'program_role')
  or (action::text = 'survey_authz_upgraded' and target_type::text = 'survey')
  or (action::text in ('site_authz_upgraded', 'site_archived') and target_type::text = 'site')
);

-- Applies to legacy Sites too. An archived v1 Site may still undergo the
-- S1.4 cutover, provided the archive timestamp is preserved.
create function private.guard_site_unarchive()
returns trigger language plpgsql security invoker set search_path = ''
as $$
begin
  if old.archived_at is not null and new.archived_at is distinct from old.archived_at then
    raise exception 'site_unarchive_forbidden' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_site_unarchive() from public, anon, authenticated;
create trigger sites_02_guard_unarchive before update on public.sites
  for each row execute function private.guard_site_unarchive();

-- A Survey insertion or move into a Site must serialize with Site archive.
-- Reopening an ended/archived Survey on an archived Site is also forbidden.
-- Other authorized edits to retained historical Surveys remain available.
create function private.guard_survey_site_lifecycle()
returns trigger language plpgsql security definer set search_path = ''
as $$
declare v_site public.sites%rowtype;
begin
  begin v_site := private.lock_site_authority_scope(new.site_id);
  exception when no_data_found then
    raise exception 'site_unavailable' using errcode = '23503';
  end;
  -- Existing S1.4 consistency rejects foreign Sites. Do not reveal an
  -- inaccessible Site's archive state before that authorization check.
  if v_site.owner_id is distinct from new.owner_id
    or v_site.owner_id is distinct from auth.uid() then return new; end if;
  if v_site.archived_at is null then return new; end if;
  if tg_op = 'INSERT' then
    raise exception 'archived_site_unavailable' using errcode = '23514';
  end if;
  if new.site_id is distinct from old.site_id
    or (new.ended_at is null and new.archived_at is null
      and (old.ended_at is not null or old.archived_at is not null)) then
    raise exception 'archived_site_unavailable' using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke execute on function private.guard_survey_site_lifecycle() from public, anon, authenticated;
create trigger surveys_01_guard_site_lifecycle
  before insert or update of site_id, ended_at, archived_at on public.surveys
  for each row execute function private.guard_survey_site_lifecycle();

create function public.archive_site_v2(
  p_site_id uuid, p_reason text, p_correlation_id uuid default null
)
returns void language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_site public.sites%rowtype;
  v_actor record;
  v_correlation uuid := coalesce(p_correlation_id, gen_random_uuid());
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'site_archive_reason_required' using errcode = '22023';
  end if;
  select * into strict v_actor from private.current_identity();
  begin v_site := private.lock_site_authority_scope(p_site_id);
  exception when no_data_found then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end;
  -- Hold the canonical identity through commit, after acquiring the Site lock.
  perform 1 from public.participants p
    join public.participant_auth_bindings b on b.participant_id = p.id
    join auth.users u on u.id = b.auth_user_id
    where p.id = v_actor.participant_id and b.id = v_actor.binding_id
      and b.revoked_at is null for share of p, b, u;
  if not found then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  select * into strict v_actor from private.current_identity();
  if v_actor.auth_kind <> 'permanent'
    or not private.is_active_site_steward(p_site_id, v_actor.participant_id) then
    raise exception 'active_site_steward_required' using errcode = '42501';
  end if;
  if v_site.authz_version <> 2 or v_site.archived_at is not null then
    raise exception 'active_v2_site_required' using errcode = '23514';
  end if;
  if exists (select 1 from public.surveys
    where site_id = p_site_id and ended_at is null and archived_at is null) then
    raise exception 'open_site_survey_exists' using errcode = '23514';
  end if;
  update public.sites set archived_at = now() where id = p_site_id;
  perform private.insert_security_audit('site_archived', 'participant',
    v_actor.participant_id, auth.uid(), v_actor.binding_id, v_actor.binding_epoch,
    'site', p_site_id, p_reason, v_correlation);
end;
$$;
revoke execute on function public.archive_site_v2(uuid, text, uuid) from public, anon;
grant execute on function public.archive_site_v2(uuid, text, uuid) to authenticated;

commit;
