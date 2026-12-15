-- 0010_harden_profile_bootstrap
-- New sign-ups must never gain administrator authority from sign-up order.
-- Existing profile rows, including existing administrators, are not changed.

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_display_name text;
begin
  v_display_name := coalesce(
    nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''),
    split_part(coalesce(new.email, ''), '@', 1)
  );

  insert into public.profiles (id, display_name, role)
  values (new.id, left(v_display_name, 100), 'member');

  return new;
end;
$$;

revoke execute on function public.handle_new_user() from public, anon, authenticated;
