-- =============================================================================
-- Quiz Management System — Database functions (transactions, grading, state)
-- All functions are SECURITY DEFINER and executable only by service_role,
-- except is_admin() which is needed by RLS policies.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- RBAC helper used by RLS
-- -----------------------------------------------------------------------------
create or replace function public.is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'admin'
  );
$$;

-- -----------------------------------------------------------------------------
-- Session state synchronisation
--   scheduled -> open when start time is reached
--   open      -> closed when deadline passes
--   attempts  -> expired when their session is closed/cancelled or deadline passes
-- Server/database clock only (never client clocks).
-- -----------------------------------------------------------------------------
create or replace function public.sync_session_states()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.quiz_sessions
     set status = 'open',
         opened_at = coalesce(opened_at, scheduled_start_at),
         closes_at = scheduled_end_at
   where status = 'scheduled'
     and scheduled_start_at <= now()
     and scheduled_end_at > now();

  update public.quiz_sessions
     set status = 'closed',
         closed_at = coalesce(closed_at, closes_at, now())
   where status = 'open'
     and closes_at is not null
     and closes_at <= now();

  update public.quiz_sessions
     set status = 'closed',
         closed_at = coalesce(closed_at, scheduled_end_at, now())
   where status = 'scheduled'
     and scheduled_end_at <= now();

  update public.quiz_attempts a
     set status = 'expired',
         time_spent_seconds = greatest(0, floor(extract(epoch from (now() - a.started_at)))::int),
         updated_at = now()
   where a.status = 'in_progress'
     and (
       exists (
         select 1 from public.quiz_sessions s
         where s.id = a.session_id and s.status in ('closed', 'cancelled')
       )
       or (a.deadline_at is not null and a.deadline_at <= now())
     );
end;
$$;

-- -----------------------------------------------------------------------------
-- manage_session(p_session_id, p_action, p_closes_at)
--   open   : draft|scheduled -> open  (admin override for scheduled sessions)
--   close  : open -> closed, expires in-progress attempts
--   cancel : draft|scheduled|open -> cancelled, expires in-progress attempts
-- -----------------------------------------------------------------------------
create or replace function public.manage_session(
  p_session_id uuid,
  p_action text,
  p_closes_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.quiz_sessions%rowtype;
begin
  select * into v_session from public.quiz_sessions where id = p_session_id for update;
  if not found then
    return jsonb_build_object('error', 'SESSION_NOT_FOUND');
  end if;

  if p_action = 'open' then
    if v_session.status not in ('draft', 'scheduled') then
      return jsonb_build_object('error', 'INVALID_STATE', 'message', 'Sesi tidak dapat dibuka dari status ' || v_session.status);
    end if;
    update public.quiz_sessions
       set status = 'open',
           opened_at = now(),
           closes_at = p_closes_at,
           closed_at = null,
           cancelled_at = null
     where id = p_session_id;

  elsif p_action = 'close' then
    if v_session.status <> 'open' then
      return jsonb_build_object('error', 'INVALID_STATE', 'message', 'Hanya sesi yang sedang terbuka yang dapat ditutup');
    end if;
    update public.quiz_sessions
       set status = 'closed',
           closes_at = coalesce(closes_at, now()),
           closed_at = now()
     where id = p_session_id;

    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (now() - started_at)))::int),
           updated_at = now()
     where session_id = p_session_id and status = 'in_progress';

  elsif p_action = 'cancel' then
    if v_session.status not in ('draft', 'scheduled', 'open') then
      return jsonb_build_object('error', 'INVALID_STATE', 'message', 'Sesi tidak dapat dibatalkan dari status ' || v_session.status);
    end if;
    update public.quiz_sessions
       set status = 'cancelled',
           cancelled_at = now()
     where id = p_session_id;

    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (now() - started_at)))::int),
           updated_at = now()
     where session_id = p_session_id and status = 'in_progress';

  else
    return jsonb_build_object('error', 'INVALID_ACTION');
  end if;

  select * into v_session from public.quiz_sessions where id = p_session_id;
  return jsonb_build_object('ok', true, 'status', v_session.status);
end;
$$;

-- -----------------------------------------------------------------------------
-- start_attempt(p_session_id, p_user_id)
-- Locks the session row so concurrent starts are serialised.
-- Returns the existing in-progress attempt (resume) or creates the next one.
-- -----------------------------------------------------------------------------
create or replace function public.start_attempt(
  p_session_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_session public.quiz_sessions%rowtype;
  v_attempt public.quiz_attempts%rowtype;
  v_count integer;
begin
  perform public.sync_session_states();

  select * into v_session from public.quiz_sessions where id = p_session_id for update;
  if not found then
    return jsonb_build_object('error', 'SESSION_NOT_FOUND');
  end if;

  if v_session.status = 'draft' then
    return jsonb_build_object('error', 'SESSION_NOT_OPEN', 'message', 'Sesi belum dibuka');
  elsif v_session.status = 'scheduled' then
    return jsonb_build_object('error', 'SESSION_NOT_OPEN', 'message', 'Sesi belum dimulai');
  elsif v_session.status = 'closed' then
    return jsonb_build_object('error', 'SESSION_CLOSED', 'message', 'Sesi sudah ditutup');
  elsif v_session.status = 'cancelled' then
    return jsonb_build_object('error', 'SESSION_CANCELLED', 'message', 'Sesi telah dibatalkan');
  end if;

  if v_session.closes_at is not null and v_session.closes_at <= now() then
    return jsonb_build_object('error', 'SESSION_EXPIRED', 'message', 'Waktu sesi telah habis');
  end if;

  -- Lock any existing attempt for this user in this session.
  select * into v_attempt
    from public.quiz_attempts
   where session_id = p_session_id and user_id = p_user_id and status = 'in_progress'
   order by attempt_number desc
   limit 1;

  if found then
    if v_attempt.deadline_at is not null and v_attempt.deadline_at <= now() then
      update public.quiz_attempts
         set status = 'expired',
             time_spent_seconds = greatest(0, floor(extract(epoch from (now() - started_at)))::int),
             updated_at = now()
       where id = v_attempt.id;
      return jsonb_build_object('error', 'SESSION_EXPIRED', 'message', 'Waktu sesi telah habis');
    end if;
    return jsonb_build_object('ok', true, 'attempt_id', v_attempt.id, 'resumed', true, 'attempt_number', v_attempt.attempt_number);
  end if;

  select count(*) into v_count
    from public.quiz_attempts
   where session_id = p_session_id and user_id = p_user_id;

  if v_count >= v_session.max_attempts then
    return jsonb_build_object('error', 'NO_ATTEMPTS_LEFT', 'message', 'Batas percobaan untuk sesi ini sudah habis');
  end if;

  insert into public.quiz_attempts (
    session_id, user_id, attempt_number, deadline_at, max_score, total_questions
  ) values (
    p_session_id,
    p_user_id,
    v_count + 1,
    v_session.closes_at,
    coalesce((v_session.quiz_snapshot ->> 'total_points')::int, 0),
    coalesce(jsonb_array_length(v_session.quiz_snapshot -> 'questions'), 0)
  )
  returning * into v_attempt;

  return jsonb_build_object('ok', true, 'attempt_id', v_attempt.id, 'resumed', false, 'attempt_number', v_attempt.attempt_number);
end;
$$;

-- -----------------------------------------------------------------------------
-- save_answers(p_attempt_id, p_user_id, p_answers)
--   p_answers: [{"question_id": "<uuid>", "option_id": "<uuid>"}, ...]
-- Validates every item against the immutable session snapshot, then upserts.
-- -----------------------------------------------------------------------------
create or replace function public.save_answers(
  p_attempt_id uuid,
  p_user_id uuid,
  p_answers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.quiz_attempts%rowtype;
  v_session public.quiz_sessions%rowtype;
  v_now timestamptz := now();
  v_item jsonb;
  v_qid_text text;
  v_oid_text text;
  v_q jsonb;
  v_opt jsonb;
  v_qids uuid[] := '{}';
  v_oids uuid[] := '{}';
  v_i integer;
begin
  if p_answers is null or jsonb_typeof(p_answers) <> 'array'
     or jsonb_array_length(p_answers) < 1 or jsonb_array_length(p_answers) > 100 then
    return jsonb_build_object('error', 'INVALID_PAYLOAD', 'message', 'Format jawaban tidak valid');
  end if;

  select * into v_attempt from public.quiz_attempts where id = p_attempt_id for update;
  if not found then
    return jsonb_build_object('error', 'ATTEMPT_NOT_FOUND', 'message', 'Attempt tidak ditemukan');
  end if;
  if v_attempt.user_id <> p_user_id then
    return jsonb_build_object('error', 'FORBIDDEN', 'message', 'Anda tidak memiliki akses ke attempt ini');
  end if;
  if v_attempt.status = 'submitted' then
    return jsonb_build_object('error', 'ALREADY_SUBMITTED', 'message', 'Jawaban sudah dikumpulkan dan tidak dapat diubah');
  end if;
  if v_attempt.status = 'expired' then
    return jsonb_build_object('error', 'ATTEMPT_EXPIRED', 'message', 'Waktu pengerjaan telah habis');
  end if;

  select * into v_session from public.quiz_sessions where id = v_attempt.session_id;

  if v_session.status <> 'open' then
    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (v_now - started_at)))::int),
           updated_at = v_now
     where id = p_attempt_id;
    return jsonb_build_object('error', 'SESSION_CLOSED', 'message', 'Sesi sudah ditutup');
  end if;

  if (v_session.closes_at is not null and v_session.closes_at <= v_now)
     or (v_attempt.deadline_at is not null and v_attempt.deadline_at <= v_now) then
    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (v_now - started_at)))::int),
           updated_at = v_now
     where id = p_attempt_id;
    return jsonb_build_object('error', 'ATTEMPT_EXPIRED', 'message', 'Waktu pengerjaan telah habis');
  end if;

  -- Pass 1: validate everything before writing anything.
  for v_item in select value from jsonb_array_elements(p_answers) loop
    if jsonb_typeof(v_item) <> 'object' then
      return jsonb_build_object('error', 'INVALID_PAYLOAD', 'message', 'Format jawaban tidak valid');
    end if;
    v_qid_text := v_item ->> 'question_id';
    v_oid_text := v_item ->> 'option_id';

    if v_qid_text is null or v_oid_text is null
       or v_qid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or v_oid_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      return jsonb_build_object('error', 'INVALID_PAYLOAD', 'message', 'ID pertanyaan atau opsi tidak valid');
    end if;

    select value into v_q
      from jsonb_array_elements(v_session.quiz_snapshot -> 'questions')
     where value ->> 'id' = lower(v_qid_text)
     limit 1;
    if v_q is null then
      return jsonb_build_object('error', 'INVALID_QUESTION', 'message', 'Pertanyaan tidak ditemukan pada sesi ini');
    end if;

    select value into v_opt
      from jsonb_array_elements(v_q -> 'options')
     where value ->> 'id' = lower(v_oid_text)
     limit 1;
    if v_opt is null then
      return jsonb_build_object('error', 'INVALID_OPTION', 'message', 'Opsi jawaban tidak valid untuk pertanyaan ini');
    end if;

    v_qids := array_append(v_qids, v_qid_text::uuid);
    v_oids := array_append(v_oids, v_oid_text::uuid);
  end loop;

  -- Pass 2: upsert.
  for v_i in 1 .. array_length(v_qids, 1) loop
    insert into public.answers (attempt_id, question_id, selected_option_id, is_correct, points_awarded, answered_at, updated_at)
    values (p_attempt_id, v_qids[v_i], v_oids[v_i], null, 0, v_now, v_now)
    on conflict (attempt_id, question_id) do update
      set selected_option_id = excluded.selected_option_id,
          is_correct = null,
          points_awarded = 0,
          updated_at = v_now;
  end loop;

  update public.quiz_attempts set updated_at = v_now where id = p_attempt_id;

  return jsonb_build_object('ok', true, 'saved_count', array_length(v_qids, 1), 'saved_at', v_now);
end;
$$;

-- -----------------------------------------------------------------------------
-- submit_attempt(p_attempt_id, p_user_id)
-- Atomic, idempotent grading. Locks the attempt row so concurrent submits,
-- autosaves, and admin close operations are serialised.
-- -----------------------------------------------------------------------------
create or replace function public.submit_attempt(
  p_attempt_id uuid,
  p_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_attempt public.quiz_attempts%rowtype;
  v_session public.quiz_sessions%rowtype;
  v_now timestamptz := now();
  v_q jsonb;
  v_qid uuid;
  v_correct_option uuid;
  v_points integer;
  v_selected uuid;
  v_is_correct boolean;
  v_awarded integer;
  v_score integer := 0;
  v_correct_count integer := 0;
  v_total_questions integer := 0;
  v_max_score integer := 0;
  v_has_answer boolean;
begin
  select * into v_attempt from public.quiz_attempts where id = p_attempt_id for update;
  if not found then
    return jsonb_build_object('error', 'ATTEMPT_NOT_FOUND', 'message', 'Attempt tidak ditemukan');
  end if;
  if v_attempt.user_id <> p_user_id then
    return jsonb_build_object('error', 'FORBIDDEN', 'message', 'Anda tidak memiliki akses ke attempt ini');
  end if;

  if v_attempt.status = 'submitted' then
    return jsonb_build_object(
      'ok', true, 'already_submitted', true, 'attempt_id', v_attempt.id,
      'submitted_at', v_attempt.submitted_at, 'score', v_attempt.score,
      'max_score', v_attempt.max_score, 'correct_count', v_attempt.correct_count,
      'total_questions', v_attempt.total_questions, 'session_id', v_attempt.session_id
    );
  end if;

  if v_attempt.status = 'expired' then
    return jsonb_build_object('error', 'ATTEMPT_EXPIRED', 'message', 'Waktu pengerjaan telah habis');
  end if;

  select * into v_session from public.quiz_sessions where id = v_attempt.session_id;

  if v_session.status <> 'open' then
    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (v_now - started_at)))::int),
           updated_at = v_now
     where id = p_attempt_id;
    return jsonb_build_object('error', 'SESSION_CLOSED', 'message', 'Sesi sudah ditutup');
  end if;

  if (v_session.closes_at is not null and v_session.closes_at <= v_now)
     or (v_attempt.deadline_at is not null and v_attempt.deadline_at <= v_now) then
    update public.quiz_attempts
       set status = 'expired',
           time_spent_seconds = greatest(0, floor(extract(epoch from (v_now - started_at)))::int),
           updated_at = v_now
     where id = p_attempt_id;
    return jsonb_build_object('error', 'ATTEMPT_EXPIRED', 'message', 'Waktu pengerjaan telah habis');
  end if;

  -- Grade against the immutable snapshot (never against client input).
  for v_q in select value from jsonb_array_elements(v_session.quiz_snapshot -> 'questions') loop
    v_total_questions := v_total_questions + 1;
    v_qid := (v_q ->> 'id')::uuid;
    v_correct_option := (v_q ->> 'correct_option_id')::uuid;
    v_points := coalesce((v_q ->> 'points')::int, 1);
    v_max_score := v_max_score + v_points;

    select selected_option_id into v_selected
      from public.answers
     where attempt_id = p_attempt_id and question_id = v_qid;

    v_has_answer := found;
    if v_has_answer then
      v_is_correct := (v_selected = v_correct_option);
      v_awarded := case when v_is_correct then v_points else 0 end;
      if v_is_correct then
        v_score := v_score + v_points;
        v_correct_count := v_correct_count + 1;
      end if;

      update public.answers
         set is_correct = v_is_correct,
             points_awarded = v_awarded,
             updated_at = v_now
       where attempt_id = p_attempt_id and question_id = v_qid;
    end if;
  end loop;

  update public.quiz_attempts
     set status = 'submitted',
         submitted_at = v_now,
         score = v_score,
         max_score = v_max_score,
         correct_count = v_correct_count,
         total_questions = v_total_questions,
         time_spent_seconds = greatest(0, floor(extract(epoch from (v_now - started_at)))::int),
         updated_at = v_now
   where id = p_attempt_id
   returning * into v_attempt;

  return jsonb_build_object(
    'ok', true, 'already_submitted', false, 'attempt_id', v_attempt.id,
    'submitted_at', v_attempt.submitted_at, 'score', v_attempt.score,
    'max_score', v_attempt.max_score, 'correct_count', v_attempt.correct_count,
    'total_questions', v_attempt.total_questions, 'session_id', v_attempt.session_id
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- save_quiz_content(p_quiz_id, p_title, p_description, p_instructions, p_questions)
-- Atomically replaces a draft quiz's questions/options/answer keys.
-- New UUIDs are generated server-side for every save.
-- p_questions: [{"prompt","points","options":[{"text","is_correct"}]}]
-- -----------------------------------------------------------------------------
create or replace function public.save_quiz_content(
  p_quiz_id uuid,
  p_title text,
  p_description text,
  p_instructions text,
  p_questions jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_quiz public.quizzes%rowtype;
  v_q jsonb;
  v_o jsonb;
  v_qid uuid;
  v_oid uuid;
  v_correct uuid;
  v_correct_count integer;
  v_qi integer := 0;
  v_oi integer;
  v_opt_count integer;
  v_points integer;
  v_total_points integer := 0;
begin
  select * into v_quiz from public.quizzes where id = p_quiz_id for update;
  if not found then
    return jsonb_build_object('error', 'QUIZ_NOT_FOUND', 'message', 'Quiz tidak ditemukan');
  end if;
  if v_quiz.status <> 'draft' then
    return jsonb_build_object('error', 'QUIZ_LOCKED', 'message', 'Quiz yang sudah dipublikasikan tidak dapat diubah');
  end if;

  if p_title is null or char_length(btrim(p_title)) < 1 or char_length(btrim(p_title)) > 200 then
    raise exception 'VALIDATION:Judul quiz wajib diisi (maksimal 200 karakter)' using errcode = 'P0001';
  end if;
  if p_questions is null or jsonb_typeof(p_questions) <> 'array' or jsonb_array_length(p_questions) < 1 then
    raise exception 'VALIDATION:Quiz harus memiliki minimal 1 pertanyaan' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_questions) > 200 then
    raise exception 'VALIDATION:Maksimal 200 pertanyaan per quiz' using errcode = 'P0001';
  end if;

  delete from public.questions where quiz_id = p_quiz_id;

  for v_q in select value from jsonb_array_elements(p_questions) loop
    if jsonb_typeof(v_q) <> 'object'
       or coalesce(btrim(v_q ->> 'prompt'), '') = ''
       or char_length(btrim(v_q ->> 'prompt')) > 5000 then
      raise exception 'VALIDATION:Teks pertanyaan wajib diisi (maksimal 5000 karakter)' using errcode = 'P0001';
    end if;

    begin
      v_points := coalesce((v_q ->> 'points')::int, 1);
    exception when others then
      raise exception 'VALIDATION:Poin pertanyaan harus berupa angka' using errcode = 'P0001';
    end;
    if v_points < 1 or v_points > 1000 then
      raise exception 'VALIDATION:Poin pertanyaan harus antara 1 dan 1000' using errcode = 'P0001';
    end if;

    if v_q -> 'options' is null or jsonb_typeof(v_q -> 'options') <> 'array' then
      raise exception 'VALIDATION:Setiap pertanyaan harus memiliki pilihan jawaban' using errcode = 'P0001';
    end if;
    v_opt_count := jsonb_array_length(v_q -> 'options');
    if v_opt_count < 2 or v_opt_count > 10 then
      raise exception 'VALIDATION:Setiap pertanyaan harus memiliki 2 sampai 10 pilihan jawaban' using errcode = 'P0001';
    end if;

    v_qid := gen_random_uuid();
    insert into public.questions (id, quiz_id, prompt, points, position)
    values (v_qid, p_quiz_id, btrim(v_q ->> 'prompt'), v_points, v_qi);

    v_oi := 0;
    v_correct := null;
    v_correct_count := 0;
    for v_o in select value from jsonb_array_elements(v_q -> 'options') loop
      if jsonb_typeof(v_o) <> 'object'
         or coalesce(btrim(v_o ->> 'text'), '') = ''
         or char_length(btrim(v_o ->> 'text')) > 2000 then
        raise exception 'VALIDATION:Teks pilihan jawaban wajib diisi (maksimal 2000 karakter)' using errcode = 'P0001';
      end if;
      v_oid := gen_random_uuid();
      insert into public.question_options (id, question_id, text, position)
      values (v_oid, v_qid, btrim(v_o ->> 'text'), v_oi);

      if coalesce((v_o ->> 'is_correct')::boolean, false) then
        v_correct := v_oid;
        v_correct_count := v_correct_count + 1;
      end if;
      v_oi := v_oi + 1;
    end loop;

    if v_correct_count <> 1 then
      raise exception 'VALIDATION:Setiap pertanyaan harus memiliki tepat satu jawaban benar' using errcode = 'P0001';
    end if;

    insert into public.question_answer_keys (question_id, correct_option_id)
    values (v_qid, v_correct);

    v_qi := v_qi + 1;
    v_total_points := v_total_points + v_points;
  end loop;

  update public.quizzes
     set title = btrim(p_title),
         description = coalesce(p_description, ''),
         instructions = coalesce(p_instructions, '')
   where id = p_quiz_id;

  return jsonb_build_object('ok', true, 'question_count', v_qi, 'total_points', v_total_points);
end;
$$;

-- -----------------------------------------------------------------------------
-- admin_dashboard_stats()
-- -----------------------------------------------------------------------------
create or replace function public.admin_dashboard_stats()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'total_quizzes', (select count(*)::int from public.quizzes),
    'published_quizzes', (select count(*)::int from public.quizzes where status = 'published'),
    'total_sessions', (select count(*)::int from public.quiz_sessions),
    'active_sessions', (select count(*)::int from public.quiz_sessions where status = 'open'),
    'scheduled_sessions', (select count(*)::int from public.quiz_sessions where status = 'scheduled'),
    'total_participants', (select count(distinct user_id)::int from public.quiz_attempts),
    'total_attempts', (select count(*)::int from public.quiz_attempts),
    'submitted_attempts', (select count(*)::int from public.quiz_attempts where status = 'submitted'),
    'average_score_percent', (
      select coalesce(round(avg(case when max_score > 0 then score * 100.0 / max_score else 0 end), 1), 0)
      from public.quiz_attempts where status = 'submitted'
    ),
    'recent_activity', coalesce((
      select jsonb_agg(row_to_json(x))
      from (
        select a.id, a.status, a.score, a.max_score, a.submitted_at, a.started_at,
               a.attempt_number, p.full_name, p.email,
               s.title as session_title, s.id as session_id
        from public.quiz_attempts a
        join public.profiles p on p.id = a.user_id
        join public.quiz_sessions s on s.id = a.session_id
        order by coalesce(a.submitted_at, a.started_at) desc
        limit 8
      ) x
    ), '[]'::jsonb)
  );
$$;

-- -----------------------------------------------------------------------------
-- Execute privileges: server-side only (service_role)
-- -----------------------------------------------------------------------------
revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated, service_role;

revoke all on function public.sync_session_states() from public, anon, authenticated;
revoke all on function public.manage_session(uuid, text, timestamptz) from public, anon, authenticated;
revoke all on function public.start_attempt(uuid, uuid) from public, anon, authenticated;
revoke all on function public.save_answers(uuid, uuid, jsonb) from public, anon, authenticated;
revoke all on function public.submit_attempt(uuid, uuid) from public, anon, authenticated;
revoke all on function public.save_quiz_content(uuid, text, text, text, jsonb) from public, anon, authenticated;
revoke all on function public.admin_dashboard_stats() from public, anon, authenticated;

grant execute on function public.sync_session_states() to service_role;
grant execute on function public.manage_session(uuid, text, timestamptz) to service_role;
grant execute on function public.start_attempt(uuid, uuid) to service_role;
grant execute on function public.save_answers(uuid, uuid, jsonb) to service_role;
grant execute on function public.submit_attempt(uuid, uuid) to service_role;
grant execute on function public.save_quiz_content(uuid, text, text, text, jsonb) to service_role;
grant execute on function public.admin_dashboard_stats() to service_role;
