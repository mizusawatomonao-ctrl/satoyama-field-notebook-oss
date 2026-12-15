-- 0013_installation_auth_context
-- PR4: server-issued installation/auth-context namespace material.
-- installation_id is client-generated correlation data only. The canonical
-- participant, binding, epoch and auth kind are always resolved server-side.

begin;

create type public.device_installation_state as enum (
  'active',
  'retired',
  'revoked',
  'anonymized'
);

create table public.device_installations (
  id uuid primary key default gen_random_uuid(),
  installation_id uuid not null,
  auth_context_id uuid not null default gen_random_uuid(),
  participant_id uuid not null references public.participants (id) on delete restrict,
  binding_id uuid not null references public.participant_auth_bindings (id) on delete restrict,
  binding_epoch bigint not null check (binding_epoch > 0),
  auth_kind public.participant_auth_kind not null,
  state public.device_installation_state not null default 'active',
  created_at timestamptz not null default now(),
  last_activity_at timestamptz not null default now(),
  retired_at timestamptz,
  revoked_at timestamptz,
  replacement_id uuid references public.device_installations (id) on delete restrict,
  constraint device_installations_auth_context_key unique (auth_context_id),
  constraint device_installations_binding_epoch_key
    unique (installation_id, binding_id, binding_epoch),
  constraint device_installations_binding_snapshot check (binding_epoch > 0),
  constraint device_installations_lifecycle_shape check (
    (state = 'active' and retired_at is null and revoked_at is null)
    or (state = 'retired' and retired_at is not null and revoked_at is null)
    or (state = 'revoked' and revoked_at is not null)
    or (state = 'anonymized' and (retired_at is not null or revoked_at is not null))
  )
);

create index device_installations_participant_activity_idx
  on public.device_installations (participant_id, last_activity_at desc);
create index device_installations_binding_history_idx
  on public.device_installations (binding_id, binding_epoch, created_at desc);
create index device_installations_installation_activity_idx
  on public.device_installations (installation_id, last_activity_at desc);

comment on table public.device_installations is
  'Retained installation/auth-context registry. installation_id is namespace/correlation data and never authorization proof.';
comment on column public.device_installations.installation_id is
  'Client-generated installation UUID. It never grants identity, Session, Program, scientific-data, or media authority.';
comment on column public.device_installations.auth_context_id is
  'Server-issued opaque local namespace context for exactly one canonical participant binding epoch.';
comment on column public.device_installations.binding_epoch is
  'Immutable snapshot of the canonical direct binding epoch used to prevent Auth UID-only namespace reuse.';

create or replace function private.enforce_device_installation_history()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.installation_id <> old.installation_id
     or new.auth_context_id <> old.auth_context_id
     or new.participant_id <> old.participant_id
     or new.binding_id <> old.binding_id
     or new.binding_epoch <> old.binding_epoch
     or new.auth_kind <> old.auth_kind
     or new.created_at <> old.created_at then
    raise exception 'device_installation_identity_immutable' using errcode = 'check_violation';
  end if;

  if old.state <> 'active' and new.state <> old.state then
    raise exception 'device_installation_terminal_state_immutable' using errcode = 'check_violation';
  end if;
  return new;
end;
$$;

revoke execute on function private.enforce_device_installation_history()
  from public, anon, authenticated;

create trigger device_installations_enforce_history
  before update on public.device_installations
  for each row execute function private.enforce_device_installation_history();

alter table public.device_installations enable row level security;
revoke all on table public.device_installations from anon, authenticated;

-- There are deliberately no table policies or client table grants. This RPC
-- is the only authenticated registration/read surface. Its sole client input
-- is namespace correlation material; all authority fields come from the PR2
-- canonical resolver.
create or replace function public.ensure_device_installation_context(
  p_installation_id uuid
)
returns table (
  installation_id uuid,
  auth_context_id uuid,
  participant_id uuid,
  binding_id uuid,
  binding_epoch bigint,
  auth_kind public.participant_auth_kind,
  context_state public.device_installation_state
)
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_identity record;
  v_context public.device_installations%rowtype;
begin
  if p_installation_id is null then
    raise exception 'installation_id_required' using errcode = '22023';
  end if;

  select * into strict v_identity from private.current_identity();

  insert into public.device_installations (
    installation_id,
    participant_id,
    binding_id,
    binding_epoch,
    auth_kind
  ) values (
    p_installation_id,
    v_identity.participant_id,
    v_identity.binding_id,
    v_identity.binding_epoch,
    v_identity.auth_kind
  )
  on conflict on constraint device_installations_binding_epoch_key do update
    set last_activity_at = now()
  returning * into v_context;

  -- A historical/retired context is retained but is never silently
  -- reactivated. The caller must fail closed instead of dispatching with it.
  if v_context.state <> 'active' then
    raise exception 'installation_context_not_active' using errcode = '42501';
  end if;

  return query
  select v_context.installation_id,
         v_context.auth_context_id,
         v_context.participant_id,
         v_context.binding_id,
         v_context.binding_epoch,
         v_context.auth_kind,
         v_context.state;
exception
  when no_data_found then
    raise exception 'current_participant_unavailable' using errcode = '42501';
end;
$$;

revoke execute on function public.ensure_device_installation_context(uuid)
  from public, anon;
grant execute on function public.ensure_device_installation_context(uuid)
  to authenticated;

commit;
