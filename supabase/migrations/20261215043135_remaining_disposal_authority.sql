begin;

-- The server and database must agree on the complete set and generation.
-- Keep a singleton even while disabled so admission always has a lock target.
create function private.disposal_v1_types(p_types text[])
returns boolean language sql immutable set search_path='' as $$
  select p_types is not null and p_types in (
    '{}'::text[],
    array['migrated_empty_observation']
  )
$$;

create table private.disposal_authority (
  singleton boolean primary key default true check (singleton),
  version integer not null check (version=1),
  generation bigint not null check (generation>0),
  target_types text[] not null check (private.disposal_v1_types(target_types)),
  server_login name,
  check ((cardinality(target_types)=0)=(server_login is null))
);
alter table private.disposal_authority enable row level security;
revoke all on private.disposal_authority from public,anon,authenticated,service_role,test_delete_server;
insert into private.disposal_authority(version,generation,target_types) values(1,1,'{}');

-- Administration is owner-only. Shutdown uses the same row lock as admission
-- and first destructive start. Never reuse a generation.
create function private.disposal_configure(
  p_generation bigint,p_types text[],p_login name
) returns bigint language plpgsql volatile security invoker set search_path='' as $$
declare next_generation bigint;
begin
  if not private.disposal_v1_types(p_types)
    or ((cardinality(p_types)=0) is distinct from (p_login is null))
    or (p_login is not null and not exists(
      select 1 from pg_roles r where r.rolname=p_login
        and r.rolcanlogin and not r.rolinherit and not r.rolsuper
        and not r.rolcreaterole and not r.rolcreatedb and not r.rolreplication and not r.rolbypassrls
        and pg_has_role(r.oid,'test_delete_server','MEMBER')
    )) then
    raise exception 'disposal_authority_invalid' using errcode='42501';
  end if;
  update private.disposal_authority set generation=generation+1,
    target_types=p_types,server_login=p_login
    where singleton and generation=p_generation
    returning generation into next_generation;
  if not found then raise exception 'disposal_generation_changed' using errcode='42501'; end if;
  return next_generation;
end $$;

create function private.disposal_assert_admission(p_type text,p_config jsonb,p_existing_gate boolean)
returns bigint language plpgsql volatile security invoker set search_path='' as $$
declare authority private.disposal_authority%rowtype;
begin
  perform private.test_delete_assert_caller();
  select * into strict authority from private.disposal_authority where singleton for share;
  if p_existing_gate is distinct from true
    or authority.server_login is distinct from session_user
    or (p_type=any(authority.target_types)) is distinct from true
    or p_config is distinct from jsonb_build_object(
      'version',authority.version,
      'generation',authority.generation::text,
      'types',to_jsonb(authority.target_types)
    ) then
    raise exception 'disposal_unavailable' using errcode='42501';
  end if;
  return authority.generation;
end $$;

revoke all on function private.disposal_v1_types(text[]),
  private.disposal_configure(bigint,text[],name),
  private.disposal_assert_admission(text,jsonb,boolean)
  from public,anon,authenticated,service_role,test_delete_server;

commit;
