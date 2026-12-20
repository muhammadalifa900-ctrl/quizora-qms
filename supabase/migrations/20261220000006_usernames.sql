-- =============================================================================
-- Quizora — usernames for participant sign-in
--
-- Registration still requires an email, and participants now choose a unique
-- username. Sign-in accepts either username or email through POST /api/login.
-- The username is normalized to lowercase, immutable from the browser (the
-- authenticated role is only granted UPDATE on full_name), and case-insensitively
-- unique. Profiles created before this migration keep username NULL and can
-- still sign in with their email.
-- =============================================================================

alter table public.profiles add column if not exists username text;

alter table public.profiles drop constraint if exists profiles_username_format_check;
alter table public.profiles
  add constraint profiles_username_format_check
  check (
    username is null
    or (
      username = lower(username)
      and username ~ '^[a-z0-9][a-z0-9._]{1,28}[a-z0-9]$'
    )
  );

create unique index if not exists profiles_username_key
  on public.profiles (lower(username))
  where username is not null;

-- Auto-create a profile for every new auth user, copying the validated username
-- from user_metadata supplied by the server-side registration handler. Role is
-- always 'user' here; client-supplied metadata is NEVER trusted for role.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, username, role)
  values (
    new.id,
    coalesce(new.email, ''),
    left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), split_part(coalesce(new.email, ''), '@', 1)), 120),
    nullif(lower(trim(new.raw_user_meta_data ->> 'username')), ''),
    'user'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;
