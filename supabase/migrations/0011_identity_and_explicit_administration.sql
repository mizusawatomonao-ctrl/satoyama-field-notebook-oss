-- 0011_identity_and_explicit_administration
-- Separate Supabase Auth credentials from scientific participants and move
-- operational administrator authority out of profiles.role.
--
-- This migration is intentionally one fail-closed transaction. Existing
-- owner_id columns and their RLS policies remain unchanged until PR3.

begin;

comment on column public.profiles.role is
  'Legacy/display compatibility only. Never use as authorization authority; global_administrators is canonical.';

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

create type public.participant_kind as enum ('guest', 'account');
create type public.participant_status as enum ('active', 'claimed', 'disabled', 'retained');
create type public.participant_auth_kind as enum ('anonymous', 'permanent');
create type public.security_audit_actor_kind as enum ('system', 'participant');
create type public.security_audit_action as enum (
  'participant_backfilled',
  'participant_provisioned',
  'auth_binding_backfilled',
  'auth_binding_created',
  'auth_binding_revoked',
  'global_admin_backfilled',
  'global_admin_granted',
  'global_admin_revoked'
);
create type public.security_audit_target_type as enum (
  'participant',
  'auth_binding',
  'global_administrator'
);

create table public.participants (
  id uuid primary key default gen_random_uuid(),
  origin_kind public.participant_kind not null,
  current_kind public.participant_kind not null,
  status public.participant_status not null default 'active',
  -- Historical migration key only. It deliberately has no FK: deleting an
  -- Auth credential/profile must never delete the scientific participant.
  legacy_profile_id uuid unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint participants_kind_progression check (
    origin_kind = 'guest' or current_kind = 'account'
  ),
  constraint participants_claimed_origin check (
    status <> 'claimed' or origin_kind = 'guest'
  )
);

comment on table public.participants is
  'Stable scientific identities. Supabase Auth credentials are linked through participant_auth_bindings; participant IDs are never caller authority by themselves.';
comment on column public.participants.legacy_profile_id is
  'One-time/idempotent mapping from a legacy profile. Compatibility evidence only, never an authorization key.';

create trigger participants_set_updated_at
  before update on public.participants
  for each row execute function public.set_updated_at();

create table public.participant_auth_bindings (
  id uuid primary key default gen_random_uuid(),
  auth_subject uuid not null,
  -- Nullable live FK plus retained auth_subject preserves history after Auth
  -- deletion. The canonical resolver requires this live FK to be present.
  auth_user_id uuid references auth.users (id) on delete set null,
  participant_id uuid not null references public.participants (id) on delete restrict,
  auth_kind public.participant_auth_kind not null,
  binding_epoch bigint not null check (binding_epoch > 0),
  bound_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoke_reason text check (
    revoke_reason is null or char_length(btrim(revoke_reason)) between 1 and 2000
  ),
  constraint participant_auth_bindings_subject_epoch_key
    unique (auth_subject, binding_epoch),
  constraint participant_auth_bindings_live_auth_reference check (
    revoked_at is not null or auth_user_id is not null
  ),
  constraint participant_auth_bindings_revocation_complete check (
    (revoked_at is null and revoke_reason is null)
    or (revoked_at is not null and revoke_reason is not null)
  )
);

-- Both directions are mandatory. A claim will be a separate immutable edge;
-- direct bindings never become many-to-one or one-to-many while live.
create unique index participant_auth_bindings_live_subject_uidx
  on public.participant_auth_bindings (auth_subject)
  where revoked_at is null;
create unique index participant_auth_bindings_live_participant_uidx
  on public.participant_auth_bindings (participant_id)
  where revoked_at is null;
create index participant_auth_bindings_participant_history_idx
  on public.participant_auth_bindings (participant_id, binding_epoch desc);

comment on table public.participant_auth_bindings is
  'Retained direct Auth-subject bindings. At most one live binding exists in either direction; revoked subjects are not auto-provisioned again.';

create table public.global_administrators (
  id uuid primary key default gen_random_uuid(),
  participant_id uuid not null references public.participants (id) on delete restrict,
  granted_at timestamptz not null default now(),
  grant_reason text not null check (char_length(btrim(grant_reason)) between 1 and 2000),
  granted_by_participant_id uuid references public.participants (id) on delete restrict,
  revoked_at timestamptz,
  revoke_reason text check (
    revoke_reason is null or char_length(btrim(revoke_reason)) between 1 and 2000
  ),
  revoked_by_participant_id uuid references public.participants (id) on delete restrict,
  constraint global_administrators_revocation_complete check (
    (revoked_at is null and revoke_reason is null and revoked_by_participant_id is null)
    or (revoked_at is not null and revoke_reason is not null)
  )
);

create unique index global_administrators_live_participant_uidx
  on public.global_administrators (participant_id)
  where revoked_at is null;

comment on table public.global_administrators is
  'Explicit operational administrator grants. They confer no Survey, Observation, exact-location, or media access.';

create table public.audit_events (
  id uuid primary key default gen_random_uuid(),
  action public.security_audit_action not null,
  actor_kind public.security_audit_actor_kind not null,
  actor_participant_id uuid references public.participants (id) on delete restrict,
  actor_auth_subject uuid,
  actor_binding_id uuid references public.participant_auth_bindings (id) on delete restrict,
  actor_binding_epoch bigint,
  target_type public.security_audit_target_type not null,
  target_id uuid not null,
  occurred_at timestamptz not null default now(),
  reason text not null check (char_length(btrim(reason)) between 1 and 2000),
  correlation_id uuid not null,
  constraint audit_events_actor_shape check (
    (
      actor_kind = 'system'
      and actor_participant_id is null
      and actor_auth_subject is null
      and actor_binding_id is null
      and actor_binding_epoch is null
    )
    or (
      actor_kind = 'participant'
      and actor_participant_id is not null
      and actor_auth_subject is not null
      and actor_binding_id is not null
      and actor_binding_epoch is not null
    )
  ),
  constraint audit_events_binding_epoch_positive check (
    actor_binding_epoch is null or actor_binding_epoch > 0
  ),
  constraint audit_events_action_target_match check (
    (action in ('participant_backfilled', 'participant_provisioned') and target_type = 'participant')
    or (action in ('auth_binding_backfilled', 'auth_binding_created', 'auth_binding_revoked') and target_type = 'auth_binding')
    or (action in ('global_admin_backfilled', 'global_admin_granted', 'global_admin_revoked') and target_type = 'global_administrator')
  )
);

create index audit_events_actor_idx
  on public.audit_events (actor_participant_id, occurred_at desc)
  where actor_participant_id is not null;
create index audit_events_target_idx
  on public.audit_events (target_type, target_id, occurred_at desc);
create index audit_events_correlation_idx on public.audit_events (correlation_id);

comment on table public.audit_events is
  'Typed, append-only security audit for identity/binding/global-admin operations. It is not a generic JSON event bus.';

-- -------------------------------------------------------------------------
-- Lifecycle guard triggers.
-- -------------------------------------------------------------------------
create or replace function private.enforce_participant_identity_transition()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.origin_kind <> old.origin_kind then
    raise exception 'participant_origin_kind_immutable' using errcode = 'check_violation';
  end if;

  if new.current_kind <> old.current_kind
     and not (
       old.current_kind = 'guest'
       and new.current_kind = 'account'
       and current_setting('satoyama.same_subject_conversion', true) = 'on'
     ) then
    raise exception 'participant_kind_change_requires_verified_conversion'
      using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_participant_identity_transition() from public, anon, authenticated;

create trigger participants_enforce_identity_transition
  before update of origin_kind, current_kind on public.participants
  for each row execute function private.enforce_participant_identity_transition();

create or replace function private.enforce_binding_history()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.auth_subject <> old.auth_subject
     or new.participant_id <> old.participant_id
     or new.auth_kind <> old.auth_kind
     or new.binding_epoch <> old.binding_epoch
     or new.bound_at <> old.bound_at then
    raise exception 'auth_binding_identity_immutable' using errcode = 'check_violation';
  end if;

  if new.auth_user_id is distinct from old.auth_user_id
     and not (old.auth_user_id = old.auth_subject and new.auth_user_id is null) then
    raise exception 'auth_binding_live_reference_immutable' using errcode = 'check_violation';
  end if;

  if old.revoked_at is not null
     and (new.revoked_at is distinct from old.revoked_at
          or new.revoke_reason is distinct from old.revoke_reason) then
    raise exception 'auth_binding_revocation_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_binding_history() from public, anon, authenticated;

create trigger participant_auth_bindings_enforce_history
  before update on public.participant_auth_bindings
  for each row execute function private.enforce_binding_history();

create or replace function private.enforce_global_administrator_history()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.participant_id <> old.participant_id
     or new.granted_at <> old.granted_at
     or new.grant_reason <> old.grant_reason
     or new.granted_by_participant_id is distinct from old.granted_by_participant_id then
    raise exception 'global_administrator_grant_immutable' using errcode = 'check_violation';
  end if;

  if old.revoked_at is not null
     and (new.revoked_at is distinct from old.revoked_at
          or new.revoke_reason is distinct from old.revoke_reason
          or new.revoked_by_participant_id is distinct from old.revoked_by_participant_id) then
    raise exception 'global_administrator_revocation_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_global_administrator_history() from public, anon, authenticated;

create trigger global_administrators_enforce_history
  before update on public.global_administrators
  for each row execute function private.enforce_global_administrator_history();

create or replace function private.reject_audit_event_mutation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'security_audit_is_append_only' using errcode = '42501';
end;
$$;

revoke execute on function private.reject_audit_event_mutation() from public, anon, authenticated;

create trigger audit_events_append_only
  before update or delete on public.audit_events
  for each row execute function private.reject_audit_event_mutation();

-- -------------------------------------------------------------------------
-- Client surface: all authority tables are closed. Self-resolution and
-- authorized admin mutations are exposed only through the narrow functions
-- defined below.
-- -------------------------------------------------------------------------
alter table public.participants enable row level security;
alter table public.participant_auth_bindings enable row level security;
alter table public.global_administrators enable row level security;
alter table public.audit_events enable row level security;

revoke all on table public.participants from anon, authenticated;
revoke all on table public.participant_auth_bindings from anon, authenticated;
revoke all on table public.global_administrators from anon, authenticated;
revoke all on table public.audit_events from anon, authenticated;

-- -------------------------------------------------------------------------
-- Canonical identity and eligibility helpers.
-- -------------------------------------------------------------------------
create or replace function private.current_identity()
returns table (
  participant_id uuid,
  binding_id uuid,
  binding_epoch bigint,
  auth_kind public.participant_auth_kind,
  origin_kind public.participant_kind,
  current_kind public.participant_kind
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_subject uuid := auth.uid();
  v_anonymous_claim jsonb := auth.jwt() -> 'is_anonymous';
  v_is_anonymous boolean;
  v_matches integer;
begin
  if v_subject is null
     or v_anonymous_claim is null
     or jsonb_typeof(v_anonymous_claim) <> 'boolean' then
    raise exception 'current_participant_unavailable' using errcode = '42501';
  end if;
  v_is_anonymous := (v_anonymous_claim #>> '{}')::boolean;

  select count(*) into v_matches
  from public.participant_auth_bindings b
  join public.participants p on p.id = b.participant_id
  join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
  where b.auth_subject = v_subject
    and b.revoked_at is null
    and u.deleted_at is null
    and u.is_anonymous = v_is_anonymous
    and b.auth_kind = case
      when v_is_anonymous then 'anonymous'::public.participant_auth_kind
      else 'permanent'::public.participant_auth_kind
    end
    and p.status = 'active'
    and (
      (b.auth_kind = 'anonymous' and p.current_kind = 'guest')
      or (b.auth_kind = 'permanent' and p.current_kind = 'account')
    );

  if v_matches <> 1 then
    raise exception 'current_participant_unavailable' using errcode = '42501';
  end if;

  return query
  select p.id, b.id, b.binding_epoch, b.auth_kind, p.origin_kind, p.current_kind
  from public.participant_auth_bindings b
  join public.participants p on p.id = b.participant_id
  join auth.users u on u.id = b.auth_user_id and u.id = b.auth_subject
  where b.auth_subject = v_subject
    and b.revoked_at is null
    and u.deleted_at is null
    and u.is_anonymous = v_is_anonymous
    and b.auth_kind = case
      when v_is_anonymous then 'anonymous'::public.participant_auth_kind
      else 'permanent'::public.participant_auth_kind
    end
    and p.status = 'active'
    and (
      (b.auth_kind = 'anonymous' and p.current_kind = 'guest')
      or (b.auth_kind = 'permanent' and p.current_kind = 'account')
    );
end;
$$;

revoke execute on function private.current_identity() from public, anon, authenticated;

create or replace function private.participant_is_admin_eligible(p_participant_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select count(*) = 1
  from public.participants p
  join public.participant_auth_bindings b
    on b.participant_id = p.id and b.revoked_at is null
  join auth.users u
    on u.id = b.auth_user_id and u.id = b.auth_subject
  where p.id = p_participant_id
    and p.status = 'active'
    and p.current_kind = 'account'
    and b.auth_kind = 'permanent'
    and u.is_anonymous is false
    and u.deleted_at is null
    and u.confirmed_at is not null
$$;

revoke execute on function private.participant_is_admin_eligible(uuid) from public, anon, authenticated;

create or replace function private.lock_global_administrator_set()
returns void
language sql
volatile
security definer
set search_path = ''
as $$
  select pg_catalog.pg_advisory_xact_lock(831749205117::bigint)
$$;

revoke execute on function private.lock_global_administrator_set() from public, anon, authenticated;

create or replace function private.insert_security_audit(
  p_action public.security_audit_action,
  p_actor_kind public.security_audit_actor_kind,
  p_actor_participant_id uuid,
  p_actor_auth_subject uuid,
  p_actor_binding_id uuid,
  p_actor_binding_epoch bigint,
  p_target_type public.security_audit_target_type,
  p_target_id uuid,
  p_reason text,
  p_correlation_id uuid
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.audit_events (
    action,
    actor_kind,
    actor_participant_id,
    actor_auth_subject,
    actor_binding_id,
    actor_binding_epoch,
    target_type,
    target_id,
    reason,
    correlation_id
  ) values (
    p_action,
    p_actor_kind,
    p_actor_participant_id,
    p_actor_auth_subject,
    p_actor_binding_id,
    p_actor_binding_epoch,
    p_target_type,
    p_target_id,
    btrim(p_reason),
    coalesce(p_correlation_id, gen_random_uuid())
  )
  returning id into v_id;
  return v_id;
end;
$$;

revoke execute on function private.insert_security_audit(
  public.security_audit_action,
  public.security_audit_actor_kind,
  uuid,
  uuid,
  uuid,
  bigint,
  public.security_audit_target_type,
  uuid,
  text,
  uuid
) from public, anon, authenticated;

create or replace function public.current_participant()
returns table (
  participant_id uuid,
  binding_id uuid,
  binding_epoch bigint,
  auth_kind public.participant_auth_kind,
  origin_kind public.participant_kind,
  current_kind public.participant_kind
)
language sql
stable
security definer
set search_path = ''
as $$
  select * from private.current_identity()
$$;

revoke execute on function public.current_participant() from public, anon;
grant execute on function public.current_participant() to authenticated;

create or replace function public.is_current_global_administrator()
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_identity record;
begin
  select * into strict v_identity from private.current_identity();
  return exists (
    select 1
    from public.global_administrators ga
    where ga.participant_id = v_identity.participant_id
      and ga.revoked_at is null
  ) and private.participant_is_admin_eligible(v_identity.participant_id);
exception
  when no_data_found then
    return false;
end;
$$;

revoke execute on function public.is_current_global_administrator() from public, anon;
grant execute on function public.is_current_global_administrator() to authenticated;

create or replace function public.grant_global_administrator(
  p_participant_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_existing uuid;
  v_grant_id uuid;
  v_correlation_id uuid := coalesce(p_correlation_id, gen_random_uuid());
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'administrator_reason_required' using errcode = '22023';
  end if;

  perform private.lock_global_administrator_set();
  select * into strict v_actor from private.current_identity();

  if not exists (
    select 1
    from public.global_administrators ga
    where ga.participant_id = v_actor.participant_id
      and ga.revoked_at is null
  ) or not private.participant_is_admin_eligible(v_actor.participant_id) then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;

  if not private.participant_is_admin_eligible(p_participant_id) then
    raise exception 'administrator_target_ineligible' using errcode = '22023';
  end if;

  select id into v_existing
  from public.global_administrators
  where participant_id = p_participant_id and revoked_at is null;
  if v_existing is not null then
    return v_existing;
  end if;

  insert into public.global_administrators (
    participant_id, grant_reason, granted_by_participant_id
  ) values (
    p_participant_id, btrim(p_reason), v_actor.participant_id
  ) returning id into v_grant_id;

  perform private.insert_security_audit(
    'global_admin_granted',
    'participant',
    v_actor.participant_id,
    auth.uid(),
    v_actor.binding_id,
    v_actor.binding_epoch,
    'global_administrator',
    v_grant_id,
    p_reason,
    v_correlation_id
  );
  return v_grant_id;
end;
$$;

revoke execute on function public.grant_global_administrator(uuid, text, uuid) from public, anon;
grant execute on function public.grant_global_administrator(uuid, text, uuid) to authenticated;

create or replace function public.revoke_global_administrator(
  p_participant_id uuid,
  p_reason text,
  p_correlation_id uuid default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_actor record;
  v_grant_id uuid;
  v_correlation_id uuid := coalesce(p_correlation_id, gen_random_uuid());
  v_remaining integer;
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'administrator_reason_required' using errcode = '22023';
  end if;

  perform private.lock_global_administrator_set();
  select * into strict v_actor from private.current_identity();

  if not exists (
    select 1
    from public.global_administrators ga
    where ga.participant_id = v_actor.participant_id
      and ga.revoked_at is null
  ) or not private.participant_is_admin_eligible(v_actor.participant_id) then
    raise exception 'global_administrator_required' using errcode = '42501';
  end if;

  select id into v_grant_id
  from public.global_administrators
  where participant_id = p_participant_id and revoked_at is null
  for update;
  if v_grant_id is null then
    raise exception 'global_administrator_not_active' using errcode = '22023';
  end if;

  update public.global_administrators
     set revoked_at = now(),
         revoke_reason = btrim(p_reason),
         revoked_by_participant_id = v_actor.participant_id
   where id = v_grant_id;

  perform private.insert_security_audit(
    'global_admin_revoked',
    'participant',
    v_actor.participant_id,
    auth.uid(),
    v_actor.binding_id,
    v_actor.binding_epoch,
    'global_administrator',
    v_grant_id,
    p_reason,
    v_correlation_id
  );

  select count(*) into v_remaining
  from public.global_administrators ga
  where ga.revoked_at is null
    and private.participant_is_admin_eligible(ga.participant_id);
  if v_remaining < 1 then
    raise exception 'last_eligible_global_administrator' using errcode = 'check_violation';
  end if;
end;
$$;

revoke execute on function public.revoke_global_administrator(uuid, text, uuid) from public, anon;
grant execute on function public.revoke_global_administrator(uuid, text, uuid) to authenticated;

-- Operator-only bootstrap for a genuinely empty installation. No Data API
-- role receives schema usage or EXECUTE on this function.
create or replace function private.bootstrap_global_administrator(
  p_participant_id uuid,
  p_reason text
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_correlation_id uuid := gen_random_uuid();
begin
  if nullif(btrim(coalesce(p_reason, '')), '') is null then
    raise exception 'administrator_reason_required' using errcode = '22023';
  end if;
  perform private.lock_global_administrator_set();
  if exists (
    select 1 from public.global_administrators ga
    where ga.revoked_at is null
      and private.participant_is_admin_eligible(ga.participant_id)
  ) then
    raise exception 'administrator_bootstrap_already_complete' using errcode = 'check_violation';
  end if;
  if not private.participant_is_admin_eligible(p_participant_id) then
    raise exception 'administrator_target_ineligible' using errcode = '22023';
  end if;

  insert into public.global_administrators (participant_id, grant_reason)
  values (p_participant_id, btrim(p_reason))
  returning id into v_id;
  perform private.insert_security_audit(
    'global_admin_granted', 'system', null, null, null, null,
    'global_administrator', v_id, p_reason, v_correlation_id
  );
  return v_id;
end;
$$;

revoke execute on function private.bootstrap_global_administrator(uuid, text) from public, anon, authenticated;

-- -------------------------------------------------------------------------
-- Auth deletion containment. A deleted credential revokes its binding and
-- any active global-admin grant in the same transaction. Deleting the last
-- eligible administrator is rejected by the shared advisory lock invariant.
-- -------------------------------------------------------------------------
create or replace function private.handle_auth_user_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_binding record;
  v_grant record;
  v_correlation_id uuid := gen_random_uuid();
  v_remaining integer;
begin
  perform private.lock_global_administrator_set();

  for v_binding in
    update public.participant_auth_bindings
       set revoked_at = now(), revoke_reason = 'credential_deleted'
     where auth_subject = old.id and revoked_at is null
     returning id, participant_id, binding_epoch
  loop
    perform private.insert_security_audit(
      'auth_binding_revoked', 'system', null, null, null, null,
      'auth_binding', v_binding.id, 'credential_deleted', v_correlation_id
    );

    for v_grant in
      update public.global_administrators
         set revoked_at = now(), revoke_reason = 'credential_deleted'
       where participant_id = v_binding.participant_id and revoked_at is null
       returning id
    loop
      perform private.insert_security_audit(
        'global_admin_revoked', 'system', null, null, null, null,
        'global_administrator', v_grant.id, 'credential_deleted', v_correlation_id
      );
    end loop;
  end loop;

  if exists (select 1 from public.global_administrators) then
    select count(*) into v_remaining
    from public.global_administrators ga
    where ga.revoked_at is null
      and private.participant_is_admin_eligible(ga.participant_id);
    if v_remaining < 1 then
      raise exception 'last_eligible_global_administrator' using errcode = 'check_violation';
    end if;
  end if;
  return old;
end;
$$;

revoke execute on function private.handle_auth_user_deleted() from public, anon, authenticated;

drop trigger if exists on_auth_user_deleted_identity on auth.users;
create trigger on_auth_user_deleted_identity
  before delete on auth.users
  for each row execute function private.handle_auth_user_deleted();

-- -------------------------------------------------------------------------
-- Idempotent operator validation/backfill. The migration invokes it while the
-- auth.users/profiles locks serialize sign-up. It remains private for a
-- read/repair runbook and hostile migration tests.
-- -------------------------------------------------------------------------
create or replace function private.assert_identity_foundation(p_require_administrator boolean)
returns void
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_profiles integer;
  v_mapped_participants integer;
  v_live_bindings integer;
  v_eligible_admins integer;
begin
  if exists (
    select 1
    from public.profiles p
    left join auth.users u on u.id = p.id
    where u.id is null or u.deleted_at is not null
  ) then
    raise exception 'identity_backfill_missing_auth_user' using errcode = 'check_violation';
  end if;

  if exists (
    select 1
    from public.profiles p
    join auth.users u on u.id = p.id
    where u.is_anonymous
  ) then
    raise exception 'identity_backfill_unexpected_anonymous_user' using errcode = 'check_violation';
  end if;

  select count(*) into v_profiles from public.profiles;
  select count(*) into v_mapped_participants
  from public.participants p
  where p.legacy_profile_id is not null;

  if v_mapped_participants <> v_profiles
     or exists (
       select 1
       from public.profiles profile
       left join public.participants participant
         on participant.legacy_profile_id = profile.id
       where participant.id is null
          or participant.origin_kind <> 'account'
          or participant.current_kind <> 'account'
          or participant.status <> 'active'
     ) then
    raise exception 'identity_backfill_participant_count_mismatch' using errcode = 'check_violation';
  end if;

  select count(*) into v_live_bindings
  from public.participant_auth_bindings b
  where b.revoked_at is null;
  if v_live_bindings <> v_profiles
     or exists (
       select 1
       from public.profiles profile
       join public.participants participant on participant.legacy_profile_id = profile.id
       left join public.participant_auth_bindings binding
         on binding.participant_id = participant.id and binding.revoked_at is null
       where binding.id is null
          or binding.auth_subject <> profile.id
          or binding.auth_user_id <> profile.id
          or binding.auth_kind <> 'permanent'
     ) then
    raise exception 'identity_backfill_binding_count_mismatch' using errcode = 'check_violation';
  end if;

  if exists (
    select 1
    from public.profiles profile
    join public.participants participant on participant.legacy_profile_id = profile.id
    join auth.users u on u.id = profile.id
    where profile.role = 'admin'
      and (
        u.is_anonymous
        or u.deleted_at is not null
        or u.confirmed_at is null
        or not private.participant_is_admin_eligible(participant.id)
      )
  ) then
    raise exception 'identity_backfill_legacy_admin_ineligible' using errcode = 'check_violation';
  end if;

  if exists (
    select 1
    from public.profiles profile
    join public.participants participant on participant.legacy_profile_id = profile.id
    where profile.role = 'admin'
      and not exists (
        select 1 from public.global_administrators ga
        where ga.participant_id = participant.id and ga.revoked_at is null
      )
  ) then
    raise exception 'identity_backfill_admin_mapping_missing' using errcode = 'check_violation';
  end if;

  select count(*) into v_eligible_admins
  from public.global_administrators ga
  where ga.revoked_at is null
    and private.participant_is_admin_eligible(ga.participant_id);
  if p_require_administrator and v_eligible_admins < 1 then
    raise exception 'identity_backfill_zero_eligible_administrators' using errcode = 'check_violation';
  end if;
end;
$$;

revoke execute on function private.assert_identity_foundation(boolean) from public, anon, authenticated;

create or replace function private.backfill_identity_foundation(p_require_administrator boolean)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_correlation_id uuid := gen_random_uuid();
begin
  lock table auth.users in share row exclusive mode;
  lock table public.profiles in share row exclusive mode;

  if exists (
    select 1
    from public.profiles p
    left join auth.users u on u.id = p.id
    where u.id is null or u.deleted_at is not null
  ) then
    raise exception 'identity_backfill_missing_auth_user' using errcode = 'check_violation';
  end if;
  if exists (
    select 1
    from public.profiles p
    join auth.users u on u.id = p.id
    where u.is_anonymous
  ) then
    raise exception 'identity_backfill_unexpected_anonymous_user' using errcode = 'check_violation';
  end if;
  if exists (
    select 1
    from public.profiles p
    join auth.users u on u.id = p.id
    where p.role = 'admin'
      and (u.confirmed_at is null or u.deleted_at is not null or u.is_anonymous)
  ) then
    raise exception 'identity_backfill_legacy_admin_ineligible' using errcode = 'check_violation';
  end if;

  with inserted as (
    insert into public.participants (
      origin_kind, current_kind, status, legacy_profile_id
    )
    select 'account', 'account', 'active', p.id
    from public.profiles p
    on conflict (legacy_profile_id) do nothing
    returning id
  )
  insert into public.audit_events (
    action, actor_kind, target_type, target_id, reason, correlation_id
  )
  select 'participant_backfilled', 'system', 'participant', id,
         'legacy_profile_backfill', v_correlation_id
  from inserted;

  with inserted as (
    insert into public.participant_auth_bindings (
      auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
    )
    select p.id, p.id, participant.id, 'permanent', 1
    from public.profiles p
    join auth.users u on u.id = p.id
    join public.participants participant on participant.legacy_profile_id = p.id
    where not exists (
      select 1
      from public.participant_auth_bindings existing
      where existing.auth_subject = p.id
         or (existing.participant_id = participant.id and existing.revoked_at is null)
    )
    returning id
  )
  insert into public.audit_events (
    action, actor_kind, target_type, target_id, reason, correlation_id
  )
  select 'auth_binding_backfilled', 'system', 'auth_binding', id,
         'legacy_profile_backfill', v_correlation_id
  from inserted;

  with inserted as (
    insert into public.global_administrators (
      participant_id, grant_reason
    )
    select participant.id, 'legacy_profile_admin_backfill'
    from public.profiles p
    join public.participants participant on participant.legacy_profile_id = p.id
    where p.role = 'admin'
      and not exists (
        select 1 from public.global_administrators ga
        where ga.participant_id = participant.id and ga.revoked_at is null
      )
    returning id
  )
  insert into public.audit_events (
    action, actor_kind, target_type, target_id, reason, correlation_id
  )
  select 'global_admin_backfilled', 'system', 'global_administrator', id,
         'legacy_profile_admin_backfill', v_correlation_id
  from inserted;

  perform private.assert_identity_foundation(p_require_administrator);
end;
$$;

revoke execute on function private.backfill_identity_foundation(boolean) from public, anon, authenticated;

-- An existing installation must retain at least one eligible administrator.
-- A genuinely empty database is allowed to migrate; its first permanent
-- account is later bootstrapped only through the operator-only function.
do $$
declare
  v_has_profiles boolean;
begin
  select exists (select 1 from public.profiles) into v_has_profiles;
  perform private.backfill_identity_foundation(v_has_profiles);
end;
$$;

-- -------------------------------------------------------------------------
-- Atomic signup provisioning. Anonymous Auth remains disabled; an unexpected
-- anonymous insert fails closed instead of creating a partial Guest identity.
-- -------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_display_name text;
  v_participant_id uuid;
  v_binding_id uuid;
  v_correlation_id uuid := gen_random_uuid();
begin
  if new.is_anonymous then
    raise exception 'anonymous_identity_provisioning_disabled' using errcode = '42501';
  end if;

  v_display_name := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    split_part(coalesce(new.email, ''), '@', 1)
  );

  insert into public.profiles (id, display_name, role)
  values (new.id, left(v_display_name, 100), 'member');

  insert into public.participants (
    origin_kind, current_kind, status, legacy_profile_id
  ) values (
    'account', 'account', 'active', new.id
  ) returning id into v_participant_id;

  insert into public.participant_auth_bindings (
    auth_subject, auth_user_id, participant_id, auth_kind, binding_epoch
  ) values (
    new.id, new.id, v_participant_id, 'permanent', 1
  ) returning id into v_binding_id;

  perform private.insert_security_audit(
    'participant_provisioned', 'system', null, null, null, null,
    'participant', v_participant_id, 'auth_user_created', v_correlation_id
  );
  perform private.insert_security_audit(
    'auth_binding_created', 'system', null, null, null, null,
    'auth_binding', v_binding_id, 'auth_user_created', v_correlation_id
  );
  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- Keep the existing trigger name and event; CREATE OR REPLACE above changes
-- its implementation without introducing a second signup trigger.

commit;
