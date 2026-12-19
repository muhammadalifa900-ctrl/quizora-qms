-- =============================================================================
-- Quiz Management System — Row Level Security
--
-- Defense in depth: the API uses the service_role key server-side (after its own
-- RBAC checks). These policies define what a browser holding a user JWT could
-- ever read directly from Supabase: nothing sensitive.
--   * Users can read only their own profile, attempts and answers.
--   * Administrators can read all rows (checked via profiles.role in DB).
--   * Answer keys are admin-only.
--   * All writes happen through the server-side API (service_role); regular
--     authenticated clients have no INSERT/UPDATE/DELETE grants except their
--     own full_name on profiles.
-- =============================================================================

alter table public.profiles enable row level security;
alter table public.quizzes enable row level security;
alter table public.questions enable row level security;
alter table public.question_options enable row level security;
alter table public.question_answer_keys enable row level security;
alter table public.quiz_sessions enable row level security;
alter table public.quiz_attempts enable row level security;
alter table public.answers enable row level security;

-- -----------------------------------------------------------------------------
-- Grants
-- -----------------------------------------------------------------------------
revoke all on all tables in schema public from anon, authenticated;
revoke all on all sequences in schema public from anon, authenticated;

grant select on public.profiles to authenticated;
grant update (full_name) on public.profiles to authenticated;

grant select on public.quizzes to authenticated;
grant select on public.questions to authenticated;
grant select on public.question_options to authenticated;
grant select on public.question_answer_keys to authenticated;
grant select on public.quiz_sessions to authenticated;
grant select on public.quiz_attempts to authenticated;
grant select on public.answers to authenticated;

-- service_role is used only by Netlify Functions and bypasses RLS.
grant all on all tables in schema public to service_role;
grant all on all sequences in schema public to service_role;

-- -----------------------------------------------------------------------------
-- profiles
-- -----------------------------------------------------------------------------
create policy "profiles_select_own_or_admin"
  on public.profiles for select
  to authenticated
  using (id = auth.uid() or public.is_admin());

create policy "profiles_update_own"
  on public.profiles for update
  to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- -----------------------------------------------------------------------------
-- Admin-only content tables (select only; writes go through the API)
-- -----------------------------------------------------------------------------
create policy "quizzes_select_admin"
  on public.quizzes for select
  to authenticated
  using (public.is_admin());

create policy "questions_select_admin"
  on public.questions for select
  to authenticated
  using (public.is_admin());

create policy "question_options_select_admin"
  on public.question_options for select
  to authenticated
  using (public.is_admin());

create policy "question_answer_keys_select_admin"
  on public.question_answer_keys for select
  to authenticated
  using (public.is_admin());

create policy "quiz_sessions_select_admin"
  on public.quiz_sessions for select
  to authenticated
  using (public.is_admin());

-- -----------------------------------------------------------------------------
-- Participant data: own rows or admin
-- -----------------------------------------------------------------------------
create policy "quiz_attempts_select_own_or_admin"
  on public.quiz_attempts for select
  to authenticated
  using (user_id = auth.uid() or public.is_admin());

create policy "answers_select_own_or_admin"
  on public.answers for select
  to authenticated
  using (
    public.is_admin()
    or exists (
      select 1 from public.quiz_attempts a
      where a.id = answers.attempt_id and a.user_id = auth.uid()
    )
  );

-- -----------------------------------------------------------------------------
-- Extra hardening: published quiz content is immutable even for privileged roles
-- -----------------------------------------------------------------------------
create or replace function public.guard_quiz_mutation()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'draft' then
    if new.status = 'draft' then
      raise exception 'QUIZ_LOCKED: Published quizzes cannot be reverted to draft' using errcode = 'P0001';
    end if;
    if new.title is distinct from old.title
       or new.description is distinct from old.description
       or new.instructions is distinct from old.instructions then
      raise exception 'QUIZ_LOCKED: Published quizzes cannot be edited' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;
