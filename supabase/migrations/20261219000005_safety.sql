-- =============================================================================
-- Quizora — Safety check-in & opt-in location sharing
--
-- Privacy model:
--   * Location is stored ONLY while an explicit, time-boxed share is active.
--   * Starting a share requires explicit consent (enforced in the API and RPC).
--   * Stopping or expiry immediately clears coordinates; only the latest
--     location is ever stored (no location history).
--   * Check-in (safe / need help) stores no location and works without consent.
--   * Rows are purged automatically 24 hours after their last activity.
--   * No direct table access for anon/authenticated; API uses service_role.
-- =============================================================================

create table public.safety_shares (
  user_id            uuid primary key references public.profiles(id) on delete cascade,
  group_label        text not null default '' check (char_length(group_label) <= 80),

  -- Explicit consent evidence (versioned notice accepted by the participant)
  consent_accepted   boolean not null default false,
  consent_version    text not null default '' check (char_length(consent_version) <= 40),
  consented_at       timestamptz,

  -- Time-boxed sharing window
  share_started_at   timestamptz,
  share_expires_at   timestamptz,
  share_stopped_at   timestamptz,
  share_stop_reason  text check (share_stop_reason in ('user', 'expired')),

  -- Latest known location only (never exposed after stop/expiry)
  last_lat           double precision,
  last_lng           double precision,
  accuracy_m         double precision,
  location_updated_at timestamptz,

  -- Safety check-in state (kept without any location after sharing stops)
  safety_status      text not null default 'unknown' check (safety_status in ('unknown', 'safe', 'need_help')),
  status_note        text not null default '' check (char_length(status_note) <= 300),
  status_updated_at  timestamptz,

  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),

  constraint safety_shares_location_requires_active check (
    (last_lat is null and last_lng is null and accuracy_m is null and location_updated_at is null)
    or
    (
      last_lat is not null and last_lng is not null and accuracy_m is not null and location_updated_at is not null
      and last_lat between -90 and 90
      and last_lng between -180 and 180
      and accuracy_m >= 0 and accuracy_m <= 100000
      and share_stopped_at is null
      and share_expires_at is not null
    )
  ),

  constraint safety_shares_share_window_check check (
    (share_started_at is null and share_expires_at is null)
    or
    (
      share_started_at is not null and share_expires_at is not null
      and share_expires_at > share_started_at
      and share_expires_at <= share_started_at + interval '8 hours'
    )
  ),

  constraint safety_shares_consent_check check (
    (share_started_at is null and consent_accepted = false and consent_version = '' and consented_at is null)
    or
    (
      share_started_at is not null
      and consent_accepted = true
      and char_length(consent_version) >= 1
      and consented_at is not null
    )
  ),

  constraint safety_shares_stop_check check (
    (share_stopped_at is null and share_stop_reason is null)
    or
    (
      share_stopped_at is not null
      and share_stop_reason is not null
      and share_stopped_at >= share_started_at
    )
  )
);

create index safety_shares_open_expiry_idx
  on public.safety_shares (share_expires_at)
  where share_stopped_at is null;

create index safety_shares_status_idx
  on public.safety_shares (safety_status, status_updated_at desc);

create trigger safety_shares_set_updated_at
  before update on public.safety_shares
  for each row execute function public.set_updated_at();

-- Defense in depth: browsers never access this table directly. All reads and
-- writes go through the authenticated API on the server (service_role).
alter table public.safety_shares enable row level security;
revoke all on table public.safety_shares from public, anon, authenticated;
grant all on table public.safety_shares to service_role;

-- -----------------------------------------------------------------------------
-- sync_safety_shares()
--   * Expires open shares whose time window elapsed and clears their location.
--   * Defensively clears any stale coordinates on stopped shares.
--   * Purges rows 24 hours after their last activity (location or check-in).
-- -----------------------------------------------------------------------------
create or replace function public.sync_safety_shares()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  update public.safety_shares
     set share_stopped_at = now(),
         share_stop_reason = 'expired',
         last_lat = null,
         last_lng = null,
         accuracy_m = null,
         location_updated_at = null
   where share_started_at is not null
     and share_expires_at is not null
     and share_expires_at <= now()
     and (share_stopped_at is null or last_lat is not null);

  update public.safety_shares
     set last_lat = null,
         last_lng = null,
         accuracy_m = null,
         location_updated_at = null
   where share_stopped_at is not null
     and (last_lat is not null or last_lng is not null or accuracy_m is not null or location_updated_at is not null);

  delete from public.safety_shares
   where updated_at < now() - interval '24 hours'
     and (
       (share_started_at is null and share_stopped_at is null)
       or (
         share_stopped_at is not null
         and coalesce(status_updated_at, share_stopped_at) < now() - interval '24 hours'
       )
     );
end;
$$;

-- -----------------------------------------------------------------------------
-- safety_start_share(...)
--   Starts a new time-boxed share. Requires explicit consent, valid coordinates
--   and a duration between 15 and 480 minutes. One active share per user.
-- -----------------------------------------------------------------------------
create or replace function public.safety_start_share(
  p_user_id uuid,
  p_duration_minutes integer,
  p_group_label text,
  p_consent boolean,
  p_consent_version text,
  p_lat double precision,
  p_lng double precision,
  p_accuracy double precision
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_row public.safety_shares%rowtype;
  v_group text := btrim(coalesce(p_group_label, ''));
  v_consent_version text := btrim(coalesce(p_consent_version, ''));
begin
  perform public.sync_safety_shares();

  if p_consent is distinct from true then
    return jsonb_build_object('error', 'CONSENT_REQUIRED', 'message', 'Persetujuan peserta diperlukan sebelum lokasi dibagikan.');
  end if;

  if p_duration_minutes is null or p_duration_minutes < 15 or p_duration_minutes > 480 then
    return jsonb_build_object('error', 'INVALID_DURATION', 'message', 'Durasi berbagi lokasi harus antara 15 dan 480 menit.');
  end if;

  if v_consent_version = '' or char_length(v_consent_version) > 40 then
    return jsonb_build_object('error', 'INVALID_CONSENT_VERSION', 'message', 'Versi persetujuan tidak valid.');
  end if;

  if char_length(v_group) > 80 then
    return jsonb_build_object('error', 'INVALID_GROUP', 'message', 'Nama bus/kelompok maksimal 80 karakter.');
  end if;

  if p_lat is null or p_lng is null or p_accuracy is null
     or p_lat < -90 or p_lat > 90
     or p_lng < -180 or p_lng > 180
     or p_accuracy < 0 or p_accuracy > 100000 then
    return jsonb_build_object('error', 'INVALID_LOCATION', 'message', 'Koordinat lokasi tidak valid.');
  end if;

  select * into v_row from public.safety_shares where user_id = p_user_id for update;
  if found and v_row.share_stopped_at is null
     and v_row.share_expires_at is not null and v_row.share_expires_at > v_now then
    return jsonb_build_object('error', 'SHARE_ACTIVE', 'message', 'Anda sudah membagikan lokasi. Hentikan berbagi sebelumnya untuk memulai sesi baru.');
  end if;

  insert into public.safety_shares (
    user_id, group_label,
    consent_accepted, consent_version, consented_at,
    share_started_at, share_expires_at, share_stopped_at, share_stop_reason,
    last_lat, last_lng, accuracy_m, location_updated_at,
    created_at, updated_at
  ) values (
    p_user_id, v_group,
    true, v_consent_version, v_now,
    v_now, v_now + make_interval(mins => p_duration_minutes), null, null,
    p_lat, p_lng, p_accuracy, v_now,
    v_now, v_now
  )
  on conflict (user_id) do update
    set group_label = excluded.group_label,
        consent_accepted = true,
        consent_version = excluded.consent_version,
        consented_at = v_now,
        share_started_at = v_now,
        share_expires_at = excluded.share_expires_at,
        share_stopped_at = null,
        share_stop_reason = null,
        last_lat = excluded.last_lat,
        last_lng = excluded.last_lng,
        accuracy_m = excluded.accuracy_m,
        location_updated_at = v_now,
        updated_at = v_now
  returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'share_started_at', v_row.share_started_at,
    'share_expires_at', v_row.share_expires_at,
    'share_stopped_at', null,
    'server_now', v_now
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- safety_update_location(...)
--   Updates the latest location only for an active, consented share.
-- -----------------------------------------------------------------------------
create or replace function public.safety_update_location(
  p_user_id uuid,
  p_lat double precision,
  p_lng double precision,
  p_accuracy double precision
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_row public.safety_shares%rowtype;
begin
  perform public.sync_safety_shares();

  if p_lat is null or p_lng is null or p_accuracy is null
     or p_lat < -90 or p_lat > 90
     or p_lng < -180 or p_lng > 180
     or p_accuracy < 0 or p_accuracy > 100000 then
    return jsonb_build_object('error', 'INVALID_LOCATION', 'message', 'Koordinat lokasi tidak valid.');
  end if;

  select * into v_row from public.safety_shares where user_id = p_user_id for update;
  if not found
     or v_row.consent_accepted is not true
     or v_row.share_stopped_at is not null
     or v_row.share_expires_at is null
     or v_row.share_expires_at <= v_now then
    return jsonb_build_object('error', 'SHARE_NOT_ACTIVE', 'message', 'Berbagi lokasi tidak aktif atau sudah berakhir.');
  end if;

  update public.safety_shares
     set last_lat = p_lat,
         last_lng = p_lng,
         accuracy_m = p_accuracy,
         location_updated_at = v_now
   where user_id = p_user_id
  returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'location_updated_at', v_row.location_updated_at,
    'share_expires_at', v_row.share_expires_at,
    'server_now', v_now
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- safety_stop_share(p_user_id)
--   Participant-initiated stop. Idempotent; clears location immediately.
-- -----------------------------------------------------------------------------
create or replace function public.safety_stop_share(p_user_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_row public.safety_shares%rowtype;
begin
  perform public.sync_safety_shares();

  select * into v_row from public.safety_shares where user_id = p_user_id for update;
  if not found then
    return jsonb_build_object('ok', true, 'share_stopped_at', null, 'server_now', v_now);
  end if;

  if v_row.share_stopped_at is null and v_row.share_expires_at is not null then
    update public.safety_shares
       set share_stopped_at = v_now,
           share_stop_reason = 'user',
           last_lat = null,
           last_lng = null,
           accuracy_m = null,
           location_updated_at = null
     where user_id = p_user_id
    returning * into v_row;
  elsif v_row.last_lat is not null or v_row.last_lng is not null
        or v_row.accuracy_m is not null or v_row.location_updated_at is not null then
    update public.safety_shares
       set last_lat = null,
           last_lng = null,
           accuracy_m = null,
           location_updated_at = null
     where user_id = p_user_id
    returning * into v_row;
  end if;

  return jsonb_build_object(
    'ok', true,
    'share_stopped_at', v_row.share_stopped_at,
    'server_now', v_now
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- safety_checkin(p_user_id, p_status, p_note, p_group_label)
--   Manual check-in without collecting any location. Works even when the
--   participant never consented to location sharing.
-- -----------------------------------------------------------------------------
create or replace function public.safety_checkin(
  p_user_id uuid,
  p_status text,
  p_note text,
  p_group_label text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_row public.safety_shares%rowtype;
  v_note text := btrim(coalesce(p_note, ''));
  v_group text := btrim(coalesce(p_group_label, ''));
begin
  perform public.sync_safety_shares();

  if p_status is null or p_status not in ('safe', 'need_help') then
    return jsonb_build_object('error', 'INVALID_STATUS', 'message', 'Status check-in tidak valid.');
  end if;

  if char_length(v_note) > 300 then
    return jsonb_build_object('error', 'INVALID_NOTE', 'message', 'Catatan maksimal 300 karakter.');
  end if;

  if char_length(v_group) > 80 then
    return jsonb_build_object('error', 'INVALID_GROUP', 'message', 'Nama bus/kelompok maksimal 80 karakter.');
  end if;

  insert into public.safety_shares (
    user_id, group_label, safety_status, status_note, status_updated_at, created_at, updated_at
  ) values (
    p_user_id, v_group, p_status, v_note, v_now, v_now, v_now
  )
  on conflict (user_id) do update
    set safety_status = excluded.safety_status,
        status_note = excluded.status_note,
        status_updated_at = v_now,
        group_label = case when v_group <> '' then v_group else public.safety_shares.group_label end,
        updated_at = v_now
  returning * into v_row;

  return jsonb_build_object(
    'ok', true,
    'safety_status', v_row.safety_status,
    'status_note', v_row.status_note,
    'status_updated_at', v_row.status_updated_at,
    'group_label', v_row.group_label,
    'server_now', v_now
  );
end;
$$;

-- -----------------------------------------------------------------------------
-- Execute privileges: server-side only (service_role)
-- -----------------------------------------------------------------------------
revoke all on function public.sync_safety_shares() from public, anon, authenticated;
revoke all on function public.safety_start_share(uuid, integer, text, boolean, text, double precision, double precision, double precision) from public, anon, authenticated;
revoke all on function public.safety_update_location(uuid, double precision, double precision, double precision) from public, anon, authenticated;
revoke all on function public.safety_stop_share(uuid) from public, anon, authenticated;
revoke all on function public.safety_checkin(uuid, text, text, text) from public, anon, authenticated;

grant execute on function public.sync_safety_shares() to service_role;
grant execute on function public.safety_start_share(uuid, integer, text, boolean, text, double precision, double precision, double precision) to service_role;
grant execute on function public.safety_update_location(uuid, double precision, double precision, double precision) to service_role;
grant execute on function public.safety_stop_share(uuid) to service_role;
grant execute on function public.safety_checkin(uuid, text, text, text) to service_role;
