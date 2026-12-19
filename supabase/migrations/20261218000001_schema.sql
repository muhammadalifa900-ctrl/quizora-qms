-- =============================================================================
-- Quiz Management System — Schema
-- PostgreSQL / Supabase
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- Shared trigger helpers
-- -----------------------------------------------------------------------------
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. profiles (linked 1:1 to auth.users)
-- -----------------------------------------------------------------------------
create table public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  email       text not null default '' check (char_length(email) <= 320),
  full_name   text not null default '' check (char_length(full_name) <= 120),
  role        text not null default 'user' check (role in ('user', 'admin')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function public.set_updated_at();

-- Auto-create a profile for every new auth user. Role is always 'user' here;
-- client-supplied metadata is NEVER trusted for role assignment.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, full_name, role)
  values (
    new.id,
    coalesce(new.email, ''),
    left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'full_name'), ''), split_part(coalesce(new.email, ''), '@', 1)), 120),
    'user'
  )
  on conflict (id) do nothing;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- -----------------------------------------------------------------------------
-- 2. quizzes
-- -----------------------------------------------------------------------------
create table public.quizzes (
  id           uuid primary key default gen_random_uuid(),
  created_by   uuid not null references public.profiles(id) on delete restrict,
  title        text not null check (char_length(btrim(title)) between 1 and 200),
  description  text not null default '' check (char_length(description) <= 5000),
  instructions text not null default '' check (char_length(instructions) <= 10000),
  status       text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  published_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index quizzes_status_idx on public.quizzes (status);
create index quizzes_created_by_idx on public.quizzes (created_by);

create trigger quizzes_set_updated_at
  before update on public.quizzes
  for each row execute function public.set_updated_at();

-- Published quizzes are immutable. Only drafts can be edited.
create or replace function public.guard_quiz_mutation()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'UPDATE' and old.status <> 'draft' then
    -- Allow status transitions (e.g. publish, archive) but block content changes.
    if new.title is distinct from old.title
       or new.description is distinct from old.description
       or new.instructions is distinct from old.instructions then
      raise exception 'QUIZ_LOCKED: Published quizzes cannot be edited' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger quizzes_guard_mutation
  before update on public.quizzes
  for each row execute function public.guard_quiz_mutation();

-- -----------------------------------------------------------------------------
-- 3. questions
-- -----------------------------------------------------------------------------
create table public.questions (
  id         uuid primary key default gen_random_uuid(),
  quiz_id    uuid not null references public.quizzes(id) on delete cascade,
  prompt     text not null check (char_length(btrim(prompt)) between 1 and 5000),
  points     integer not null default 1 check (points between 1 and 1000),
  position   integer not null default 0 check (position >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index questions_quiz_position_idx on public.questions (quiz_id, position);

create trigger questions_set_updated_at
  before update on public.questions
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. question_options
-- -----------------------------------------------------------------------------
create table public.question_options (
  id          uuid primary key default gen_random_uuid(),
  question_id uuid not null references public.questions(id) on delete cascade,
  text        text not null check (char_length(btrim(text)) between 1 and 2000),
  position    integer not null default 0 check (position >= 0),
  created_at  timestamptz not null default now(),
  constraint question_options_id_question_unique unique (id, question_id)
);

create index question_options_question_position_idx on public.question_options (question_id, position);

-- -----------------------------------------------------------------------------
-- 5. question_answer_keys
-- -----------------------------------------------------------------------------
create table public.question_answer_keys (
  question_id       uuid primary key references public.questions(id) on delete cascade,
  correct_option_id uuid not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint question_answer_keys_option_fk
    foreign key (correct_option_id, question_id)
    references public.question_options(id, question_id)
    on delete cascade
);

create index question_answer_keys_option_idx
  on public.question_answer_keys (correct_option_id, question_id);

create trigger question_answer_keys_set_updated_at
  before update on public.question_answer_keys
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 6. quiz_sessions
--    Immutable quiz snapshot is captured when a session is created so later
--    edits (or accidental changes) can never invalidate in-flight attempts.
-- -----------------------------------------------------------------------------
create table public.quiz_sessions (
  id                 uuid primary key default gen_random_uuid(),
  quiz_id            uuid not null references public.quizzes(id) on delete restrict,
  created_by         uuid not null references public.profiles(id) on delete restrict,
  title              text not null check (char_length(btrim(title)) between 1 and 200),
  mode               text not null check (mode in ('manual', 'scheduled')),
  status             text not null default 'draft' check (status in ('draft', 'scheduled', 'open', 'closed', 'cancelled')),
  scheduled_start_at timestamptz,
  scheduled_end_at   timestamptz,
  opened_at          timestamptz,
  closes_at          timestamptz,
  closed_at          timestamptz,
  cancelled_at       timestamptz,
  duration_minutes   integer check (duration_minutes between 1 and 1440),
  max_attempts       integer not null default 1 check (max_attempts between 1 and 10),
  result_release     text not null default 'immediate' check (result_release in ('immediate', 'after_close', 'hidden')),
  quiz_snapshot      jsonb not null check (jsonb_typeof(quiz_snapshot) = 'object'),
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint quiz_sessions_schedule_check check (
    (mode = 'manual' and scheduled_start_at is null and scheduled_end_at is null)
    or
    (mode = 'scheduled' and scheduled_start_at is not null and scheduled_end_at is not null and scheduled_end_at > scheduled_start_at)
  ),
  constraint quiz_sessions_initial_status_check check (
    (mode = 'manual' and status <> 'scheduled')
    or
    (mode = 'scheduled' and status <> 'draft')
  )
);

create index quiz_sessions_status_schedule_idx on public.quiz_sessions (status, scheduled_start_at, scheduled_end_at);
create index quiz_sessions_status_closes_idx on public.quiz_sessions (status, closes_at);
create index quiz_sessions_quiz_id_idx on public.quiz_sessions (quiz_id);
create index quiz_sessions_created_by_idx on public.quiz_sessions (created_by);

create trigger quiz_sessions_set_updated_at
  before update on public.quiz_sessions
  for each row execute function public.set_updated_at();

-- Snapshot is immutable once the session leaves draft/scheduled creation phase.
create or replace function public.guard_session_snapshot()
returns trigger
language plpgsql
as $$
begin
  if new.quiz_snapshot is distinct from old.quiz_snapshot then
    raise exception 'SESSION_SNAPSHOT_IMMUTABLE' using errcode = 'P0001';
  end if;
  return new;
end;
$$;

create trigger quiz_sessions_guard_snapshot
  before update on public.quiz_sessions
  for each row execute function public.guard_session_snapshot();

-- -----------------------------------------------------------------------------
-- 7. quiz_attempts
-- -----------------------------------------------------------------------------
create table public.quiz_attempts (
  id                uuid primary key default gen_random_uuid(),
  session_id        uuid not null references public.quiz_sessions(id) on delete restrict,
  user_id           uuid not null references public.profiles(id) on delete cascade,
  attempt_number    integer not null default 1 check (attempt_number >= 1),
  status            text not null default 'in_progress' check (status in ('in_progress', 'submitted', 'expired')),
  started_at        timestamptz not null default now(),
  deadline_at       timestamptz,
  submitted_at      timestamptz,
  score             integer check (score >= 0),
  max_score         integer check (max_score >= 0),
  correct_count     integer check (correct_count >= 0),
  total_questions   integer check (total_questions >= 0),
  time_spent_seconds integer check (time_spent_seconds >= 0),
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint quiz_attempts_unique_number unique (session_id, user_id, attempt_number)
);

create index quiz_attempts_user_started_idx on public.quiz_attempts (user_id, started_at desc);
create index quiz_attempts_session_user_idx on public.quiz_attempts (session_id, user_id);
create index quiz_attempts_session_status_idx on public.quiz_attempts (session_id, status);

create trigger quiz_attempts_set_updated_at
  before update on public.quiz_attempts
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 8. answers
--    question_id / selected_option_id point at the original published content;
--    published content is locked and quizzes with sessions cannot be deleted,
--    so these references stay valid for the lifetime of the attempt.
-- -----------------------------------------------------------------------------
create table public.answers (
  id                 uuid primary key default gen_random_uuid(),
  attempt_id         uuid not null references public.quiz_attempts(id) on delete cascade,
  question_id        uuid not null references public.questions(id) on delete restrict,
  selected_option_id uuid not null references public.question_options(id) on delete restrict,
  is_correct         boolean,
  points_awarded     integer not null default 0 check (points_awarded >= 0),
  answered_at        timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint answers_unique_per_attempt_question unique (attempt_id, question_id)
);

create index answers_attempt_idx on public.answers (attempt_id);
create index answers_question_idx on public.answers (question_id);

create trigger answers_set_updated_at
  before update on public.answers
  for each row execute function public.set_updated_at();
