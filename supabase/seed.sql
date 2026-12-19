-- =============================================================================
-- Quiz Management System — Demo seed
-- Run AFTER migrations. Safe to re-run.
--
-- Creates a sample published quiz (owned by the first admin in profiles) plus
-- one manual draft session and one scheduled session, only if no demo quiz
-- exists yet. To create your admin account use `npm run bootstrap-admin`.
-- =============================================================================

do $$
declare
  v_admin uuid;
  v_quiz uuid;
  v_q1 uuid;
  v_q2 uuid;
  v_q3 uuid;
  v_exists boolean;
begin
  select id into v_admin from public.profiles where role = 'admin' order by created_at limit 1;
  if v_admin is null then
    raise notice 'No admin profile found. Run `npm run bootstrap-admin` first, then re-run seed.sql.';
    return;
  end if;

  select exists(select 1 from public.quizzes where title = 'Pengetahuan Umum: Dasar Komputer') into v_exists;
  if v_exists then
    raise notice 'Demo quiz already exists, skipping.';
    return;
  end if;

  insert into public.quizzes (created_by, title, description, instructions, status, published_at)
  values (
    v_admin,
    'Pengetahuan Umum: Dasar Komputer',
    'Uji pemahaman dasar seputar komputer, jaringan, dan keamanan digital.',
    'Baca setiap pertanyaan dengan teliti. Setiap jawaban benar bernilai 10 poin. Waktu pengerjaan mengikuti batas sesi.',
    'published',
    now()
  ) returning id into v_quiz;

  insert into public.questions (quiz_id, prompt, points, position)
  values (v_quiz, 'Apa kepanjangan dari CPU?', 10, 0) returning id into v_q1;
  insert into public.question_options (question_id, text, position) values
    (v_q1, 'Central Processing Unit', 0),
    (v_q1, 'Computer Personal Unit', 1),
    (v_q1, 'Central Program Utility', 2),
    (v_q1, 'Control Processing User', 3);
  insert into public.question_answer_keys (question_id, correct_option_id)
    select v_q1, id from public.question_options where question_id = v_q1 and position = 0;

  insert into public.questions (quiz_id, prompt, points, position)
  values (v_quiz, 'Protokol yang digunakan untuk menjelajahi web secara aman (terenkripsi) adalah...', 10, 1) returning id into v_q2;
  insert into public.question_options (question_id, text, position) values
    (v_q2, 'HTTP', 0),
    (v_q2, 'HTTPS', 1),
    (v_q2, 'FTP', 2),
    (v_q2, 'SMTP', 3);
  insert into public.question_answer_keys (question_id, correct_option_id)
    select v_q2, id from public.question_options where question_id = v_q2 and position = 1;

  insert into public.questions (quiz_id, prompt, points, position)
  values (v_quiz, 'Manakah yang termasuk praktik kata sandi yang baik?', 10, 2) returning id into v_q3;
  insert into public.question_options (question_id, text, position) values
    (v_q3, 'Menggunakan kata sandi yang sama di semua akun', 0),
    (v_q3, 'Kombinasi panjang, unik, dan autentikasi dua faktor', 1),
    (v_q3, 'Menuliskan kata sandi di kertas yang ditempel di monitor', 2),
    (v_q3, 'Menggunakan tanggal lahir sebagai kata sandi', 3);
  insert into public.question_answer_keys (question_id, correct_option_id)
    select v_q3, id from public.question_options where question_id = v_q3 and position = 1;

  raise notice 'Demo quiz created: %', v_quiz;
end;
$$;
