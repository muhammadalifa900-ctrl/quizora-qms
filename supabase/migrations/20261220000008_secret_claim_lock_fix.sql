-- =============================================================================
-- Quizora — Secret Words fix: reward claim re-check after row lock
--
-- Guards against a reward being deleted between the initial lookup and the
-- locked read (e.g. member removal or win cancelling pending rewards).
-- =============================================================================

create or replace function public.secret_claim_reward(
  p_reward_id uuid,
  p_user_id uuid,
  p_choice text,
  p_letter text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_group public.secret_groups%rowtype;
  v_reward public.secret_rewards%rowtype;
  v_sentence text;
  v_len integer;
  v_letter text := upper(btrim(coalesce(p_letter, '')));
  v_gain text;
  v_bank_id uuid;
  v_positions integer[];
  v_position integer;
  v_revealed_char text;
begin
  select * into v_reward from public.secret_rewards where id = p_reward_id;
  if not found or v_reward.user_id <> p_user_id then
    return jsonb_build_object('error', 'REWARD_NOT_FOUND', 'message', 'Hadiah tidak ditemukan.');
  end if;

  -- Lock ordering: group first, then reward (same order used everywhere).
  select * into v_group from public.secret_groups where id = v_reward.group_id for update;
  if not found then
    return jsonb_build_object('error', 'REWARD_NOT_FOUND', 'message', 'Hadiah tidak ditemukan.');
  end if;

  select * into v_reward from public.secret_rewards where id = p_reward_id for update;
  if not found or v_reward.user_id <> p_user_id then
    return jsonb_build_object('error', 'REWARD_NOT_FOUND', 'message', 'Hadiah tidak ditemukan.');
  end if;
  if v_reward.status <> 'pending' then
    return jsonb_build_object('error', 'REWARD_ALREADY_CLAIMED', 'message', 'Hadiah ini sudah diambil sebelumnya.');
  end if;
  if v_group.status <> 'active' then
    return jsonb_build_object('error', 'GROUP_ALREADY_WON', 'message', 'Grup ini sudah selesai - kalimat rahasianya sudah terpecahkan.');
  end if;

  v_sentence := v_group.secret_sentence;
  v_len := char_length(v_sentence);
  if v_len < 1 then
    return jsonb_build_object('error', 'SENTENCE_NOT_SET', 'message', 'Kalimat rahasia grup belum diatur.');
  end if;

  if p_choice = 'letter' then
    select substr(v_sentence, i, 1) into v_gain
      from generate_series(1, v_len) i
     where substr(v_sentence, i, 1) ~ '^[[:alpha:]]$'
     order by random()
     limit 1;
    if v_gain is null then
      return jsonb_build_object('error', 'SENTENCE_INVALID', 'message', 'Kalimat rahasia tidak memiliki huruf yang dapat diambil.');
    end if;
    v_gain := upper(v_gain);

    insert into public.secret_letter_bank (group_id, letter, source_attempt_id, awarded_by, acquired_at)
    values (v_group.id, v_gain, v_reward.attempt_id, p_user_id, v_now)
    returning id into v_bank_id;

    update public.secret_rewards
       set status = 'claimed',
           choice = 'letter',
           letter_id = v_bank_id,
           claimed_at = v_now
     where id = v_reward.id;

    return jsonb_build_object(
      'ok', true,
      'reward_id', v_reward.id,
      'choice', 'letter',
      'letter', v_gain,
      'server_now', v_now
    );
  elsif p_choice = 'position' then
    if char_length(v_letter) <> 1 or v_letter !~ '^[[:alpha:]]$' then
      return jsonb_build_object('error', 'INVALID_LETTER', 'message', 'Pilih satu huruf yang valid dari bank huruf.');
    end if;

    if not exists (
      select 1 from public.secret_letter_bank
       where group_id = v_group.id and letter = v_letter
    ) then
      return jsonb_build_object('error', 'LETTER_NOT_IN_BANK', 'message', 'Huruf tersebut belum ada di bank huruf grup.');
    end if;

    if not exists (
      select 1 from generate_series(1, v_len) i
       where upper(substr(v_sentence, i, 1)) = v_letter
    ) then
      return jsonb_build_object('error', 'LETTER_NOT_IN_SENTENCE', 'message', 'Huruf tersebut tidak terdapat pada kalimat rahasia.');
    end if;

    select coalesce(array_agg(i order by i), '{}')
      into v_positions
      from generate_series(1, v_len) i
     where upper(substr(v_sentence, i, 1)) = v_letter
       and not exists (
         select 1 from public.secret_revealed_positions rp
          where rp.group_id = v_group.id and rp.position = i
       );

    if coalesce(array_length(v_positions, 1), 0) = 0 then
      return jsonb_build_object(
        'error', 'NO_UNREVEALED_POSITION',
        'message', 'Semua posisi huruf tersebut sudah terbuka. Pilih huruf lain atau ambil huruf baru.'
      );
    end if;

    v_position := v_positions[1 + floor(random() * array_length(v_positions, 1))::int];
    v_revealed_char := substr(v_sentence, v_position, 1);

    insert into public.secret_revealed_positions (group_id, position, letter, reward_id, revealed_at)
    values (v_group.id, v_position, v_revealed_char, v_reward.id, v_now);

    update public.secret_rewards
       set status = 'claimed',
           choice = 'position',
           revealed_position = v_position,
           claimed_at = v_now
     where id = v_reward.id;

    return jsonb_build_object(
      'ok', true,
      'reward_id', v_reward.id,
      'choice', 'position',
      'letter', v_letter,
      'position', v_position,
      'revealed_char', v_revealed_char,
      'server_now', v_now
    );
  else
    return jsonb_build_object('error', 'INVALID_CHOICE', 'message', 'Pilihan hadiah harus "letter" atau "position".');
  end if;
end;
$$;

revoke all on function public.secret_claim_reward(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.secret_claim_reward(uuid, uuid, text, text) to service_role;
