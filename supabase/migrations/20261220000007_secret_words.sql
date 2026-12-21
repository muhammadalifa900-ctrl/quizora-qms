-- =============================================================================
-- Quizora — Secret Words minigame
--
-- Rules implemented here:
--   * Admin-created groups: one secret sentence per group, members assigned by
--     an admin (a participant belongs to at most one group).
--   * Completing a quiz while in an active group creates one personal reward
--     token (idempotent per attempt via the quiz_attempts trigger).
--   * Claiming a reward lets the participant choose EITHER:
--       - a random new letter from the secret sentence, added to the group's
--         shared "bank huruf", OR
--       - one (random) unrevealed position of a letter already in the shared
--         bank (the system reveals it for all group members).
--   * Members may guess the full sentence at any time. Wrong guesses have no
--     penalty. A correct guess (case/whitespace-insensitive) wins the group and
--     reveals the sentence; pending rewards are cancelled.
--   * No direct table/RPC access for browsers: RLS enabled, all reads/writes go
--     through the server-side API using service_role.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Groups
-- -----------------------------------------------------------------------------
create table public.secret_groups (
  id              uuid primary key default gen_random_uuid(),
  name            text not null check (char_length(name) between 1 and 120 and name = btrim(name)),
  secret_sentence text not null default '' check (char_length(secret_sentence) <= 300),
  status          text not null default 'active' check (status in ('active', 'won')),
  created_by      uuid references public.profiles(id) on delete set null,
  won_at          timestamptz,
  won_by          uuid references public.profiles(id) on delete set null,
  winning_guess   text check (winning_guess is null or char_length(winning_guess) <= 300),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint secret_groups_sentence_format check (
    secret_sentence = ''
    or (
      secret_sentence = btrim(secret_sentence)
      and secret_sentence !~ '[[:space:]]{2,}'
    )
  ),
  constraint secret_groups_win_check check (
    (status = 'active' and won_at is null and won_by is null and winning_guess is null)
    or
    (status = 'won' and won_at is not null and secret_sentence <> '')
  )
);

create trigger secret_groups_set_updated_at
  before update on public.secret_groups
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. Group members (admin-assigned; at most one group per participant)
-- -----------------------------------------------------------------------------
create table public.secret_group_members (
  group_id  uuid not null references public.secret_groups(id) on delete cascade,
  user_id   uuid not null references public.profiles(id) on delete cascade,
  added_by  uuid references public.profiles(id) on delete set null,
  added_at  timestamptz not null default now(),
  primary key (group_id, user_id),
  constraint secret_group_members_one_group_per_user unique (user_id)
);

create index secret_group_members_group_idx on public.secret_group_members (group_id);

-- -----------------------------------------------------------------------------
-- 3. Shared letter bank (one row per letter awarded from a completed attempt)
-- -----------------------------------------------------------------------------
create table public.secret_letter_bank (
  id                uuid primary key default gen_random_uuid(),
  group_id          uuid not null references public.secret_groups(id) on delete cascade,
  letter            text not null check (
    char_length(letter) = 1
    and letter = upper(letter)
    and letter ~ '^[[:alpha:]]$'
  ),
  source_attempt_id uuid unique references public.quiz_attempts(id) on delete set null,
  awarded_by        uuid references public.profiles(id) on delete set null,
  acquired_at       timestamptz not null default now()
);

create index secret_letter_bank_group_idx on public.secret_letter_bank (group_id, acquired_at);

-- -----------------------------------------------------------------------------
-- 4. Reward tokens (one per completed quiz attempt while in an active group)
-- -----------------------------------------------------------------------------
create table public.secret_rewards (
  id                uuid primary key default gen_random_uuid(),
  group_id          uuid not null references public.secret_groups(id) on delete cascade,
  user_id           uuid not null references public.profiles(id) on delete cascade,
  attempt_id        uuid not null unique references public.quiz_attempts(id) on delete cascade,
  status            text not null default 'pending' check (status in ('pending', 'claimed')),
  choice            text check (choice in ('letter', 'position')),
  letter_id         uuid references public.secret_letter_bank(id) on delete set null,
  revealed_position integer check (revealed_position is null or revealed_position >= 1),
  created_at        timestamptz not null default now(),
  claimed_at        timestamptz,
  constraint secret_rewards_claim_check check (
    (status = 'pending' and choice is null and letter_id is null and revealed_position is null and claimed_at is null)
    or
    (
      status = 'claimed'
      and claimed_at is not null
      and (
        (choice = 'letter' and letter_id is not null and revealed_position is null)
        or (choice = 'position' and revealed_position is not null and letter_id is null)
      )
    )
  )
);

create index secret_rewards_group_status_idx on public.secret_rewards (group_id, status);
create index secret_rewards_user_status_idx on public.secret_rewards (user_id, status);

-- -----------------------------------------------------------------------------
-- 5. Revealed letter positions (1-based character position in secret_sentence)
-- -----------------------------------------------------------------------------
create table public.secret_revealed_positions (
  group_id    uuid not null references public.secret_groups(id) on delete cascade,
  position    integer not null check (position >= 1),
  letter      text not null check (char_length(letter) = 1),
  reward_id   uuid not null unique references public.secret_rewards(id) on delete cascade,
  revealed_at timestamptz not null default now(),
  primary key (group_id, position)
);

-- -----------------------------------------------------------------------------
-- 6. Sentence mutation guard: the secret sentence is locked once the group has
--    any reward activity, bank letters, revealed positions, or has been won.
-- -----------------------------------------------------------------------------
create or replace function public.guard_secret_sentence_mutation()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.secret_sentence is distinct from old.secret_sentence then
    if old.status = 'won'
       or exists (select 1 from public.secret_letter_bank where group_id = old.id)
       or exists (select 1 from public.secret_rewards where group_id = old.id)
       or exists (select 1 from public.secret_revealed_positions where group_id = old.id) then
      raise exception 'SECRET_SENTENCE_LOCKED' using errcode = 'P0001';
    end if;
  end if;
  return new;
end;
$$;

create trigger secret_groups_guard_sentence
  before update on public.secret_groups
  for each row execute function public.guard_secret_sentence_mutation();

-- -----------------------------------------------------------------------------
-- 7. Reward grant on quiz submission (atomic with grading, idempotent)
-- -----------------------------------------------------------------------------
create or replace function public.secret_grant_reward_for_attempt()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.status = 'submitted' and old.status is distinct from 'submitted' then
    insert into public.secret_rewards (group_id, user_id, attempt_id)
    select g.id, new.user_id, new.id
      from public.secret_group_members m
      join public.secret_groups g on g.id = m.group_id
     where m.user_id = new.user_id
       and g.status = 'active'
       and g.secret_sentence <> ''
    on conflict (attempt_id) do nothing;
  end if;
  return new;
end;
$$;

create trigger quiz_attempts_secret_reward
  after update of status on public.quiz_attempts
  for each row execute function public.secret_grant_reward_for_attempt();

-- -----------------------------------------------------------------------------
-- 8. secret_claim_reward(p_reward_id, p_user_id, p_choice, p_letter)
--    Claims one pending reward: 'letter' adds a random letter from the sentence
--    to the shared bank; 'position' reveals one unrevealed position of an owned
--    letter. Serialised on the group row.
-- -----------------------------------------------------------------------------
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
  if v_reward.user_id <> p_user_id then
    return jsonb_build_object('error', 'REWARD_NOT_FOUND', 'message', 'Hadiah tidak ditemukan.');
  end if;
  if v_reward.status <> 'pending' then
    return jsonb_build_object('error', 'REWARD_ALREADY_CLAIMED', 'message', 'Hadiah ini sudah diambil sebelumnya.');
  end if;
  if v_group.status <> 'active' then
    return jsonb_build_object('error', 'GROUP_ALREADY_WON', 'message', 'Grup ini sudah selesai — kalimat rahasianya sudah terpecahkan.');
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

-- -----------------------------------------------------------------------------
-- 9. secret_guess_sentence(p_user_id, p_guess)
--    Any member may guess the full sentence at any time. Wrong guesses have no
--    penalty. A correct guess wins the group and cancels pending rewards.
-- -----------------------------------------------------------------------------
create or replace function public.secret_guess_sentence(
  p_user_id uuid,
  p_guess text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_group public.secret_groups%rowtype;
  v_guess text := btrim(coalesce(p_guess, ''));
  v_norm text;
  v_norm_guess text;
begin
  if v_guess = '' then
    return jsonb_build_object('error', 'INVALID_GUESS', 'message', 'Tebakan kalimat wajib diisi.');
  end if;
  if char_length(v_guess) > 300 then
    return jsonb_build_object('error', 'INVALID_GUESS', 'message', 'Tebakan kalimat maksimal 300 karakter.');
  end if;

  select g.* into v_group
    from public.secret_group_members m
    join public.secret_groups g on g.id = m.group_id
   where m.user_id = p_user_id
   for update of g;
  if not found then
    return jsonb_build_object('error', 'NOT_IN_GROUP', 'message', 'Anda belum tergabung dalam grup Secret Words.');
  end if;

  if v_group.status = 'won' then
    return jsonb_build_object(
      'ok', true,
      'correct', true,
      'already_won', true,
      'sentence', v_group.secret_sentence,
      'won_at', v_group.won_at,
      'won_by', v_group.won_by,
      'server_now', v_now
    );
  end if;

  if v_group.secret_sentence = '' then
    return jsonb_build_object('error', 'SENTENCE_NOT_SET', 'message', 'Kalimat rahasia grup belum diatur.');
  end if;

  v_norm := lower(btrim(regexp_replace(v_group.secret_sentence, '[[:space:]]+', ' ', 'g')));
  v_norm_guess := lower(btrim(regexp_replace(v_guess, '[[:space:]]+', ' ', 'g')));

  if v_norm_guess = v_norm then
    update public.secret_groups
       set status = 'won',
           won_at = v_now,
           won_by = p_user_id,
           winning_guess = v_guess
     where id = v_group.id;

    -- Pending rewards are cancelled: the game for this group is over.
    delete from public.secret_rewards
     where group_id = v_group.id and status = 'pending';

    return jsonb_build_object(
      'ok', true,
      'correct', true,
      'already_won', false,
      'sentence', v_group.secret_sentence,
      'won_at', v_now,
      'won_by', p_user_id,
      'server_now', v_now
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'correct', false,
    'message', 'Belum tepat. Coba lagi — tebakan salah tidak mengurangi hadiah, huruf, atau posisi Anda.',
    'server_now', v_now
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- 10. Defense in depth: RLS + no direct browser access to any Secret Words
--     tables or RPCs. API handlers use service_role after RBAC checks.
-- -----------------------------------------------------------------------------
alter table public.secret_groups enable row level security;
alter table public.secret_group_members enable row level security;
alter table public.secret_letter_bank enable row level security;
alter table public.secret_rewards enable row level security;
alter table public.secret_revealed_positions enable row level security;

revoke all on table public.secret_groups from public, anon, authenticated;
revoke all on table public.secret_group_members from public, anon, authenticated;
revoke all on table public.secret_letter_bank from public, anon, authenticated;
revoke all on table public.secret_rewards from public, anon, authenticated;
revoke all on table public.secret_revealed_positions from public, anon, authenticated;

grant all on table public.secret_groups to service_role;
grant all on table public.secret_group_members to service_role;
grant all on table public.secret_letter_bank to service_role;
grant all on table public.secret_rewards to service_role;
grant all on table public.secret_revealed_positions to service_role;

revoke all on function public.guard_secret_sentence_mutation() from public, anon, authenticated;
revoke all on function public.secret_grant_reward_for_attempt() from public, anon, authenticated;
revoke all on function public.secret_claim_reward(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.secret_guess_sentence(uuid, text) from public, anon, authenticated;

grant execute on function public.secret_claim_reward(uuid, uuid, text, text) to service_role;
grant execute on function public.secret_guess_sentence(uuid, text) to service_role;
