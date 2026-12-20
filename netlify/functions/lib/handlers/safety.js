import { eq } from "../supabase.js";
import { HttpError } from "../http.js";
import { invalid, intInRange, oneOf, optionalString } from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";

/**
 * Version identifier for the consent notice shown in the participant UI.
 * Stored with every share so the accepted notice can be audited.
 */
const CONSENT_VERSION = "safety-2026-12-19";
const LOCATION_STALE_AFTER_MS = 5 * 60 * 1000;
const MY_SAFETY_FIELDS =
  "group_label,consent_accepted,consent_version,consented_at,share_started_at,share_expires_at,share_stopped_at,share_stop_reason,accuracy_m,location_updated_at,safety_status,status_note,status_updated_at";

const RPC_STATUS = {
  CONSENT_REQUIRED: 422,
  INVALID_DURATION: 422,
  INVALID_CONSENT_VERSION: 422,
  INVALID_GROUP: 422,
  INVALID_LOCATION: 422,
  INVALID_STATUS: 422,
  INVALID_NOTE: 422,
  SHARE_ACTIVE: 409,
  SHARE_NOT_ACTIVE: 409,
};

function assertRpcOk(result, fallbackMessage = "Permintaan safety tidak dapat diproses.") {
  if (result && !result.error && result.ok === true) return result;
  if (result && result.error) {
    throw new HttpError(
      RPC_STATUS[result.error] || 400,
      result.error || "SAFETY_ERROR",
      result.message || fallbackMessage
    );
  }
  throw new HttpError(502, "SAFETY_ERROR", fallbackMessage);
}

function readCoordinate(value, label, min, max) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw invalid(`${label} tidak valid.`);
  }
  return value;
}

function parseLocation(body) {
  return {
    latitude: readCoordinate(body?.latitude, "Latitude", -90, 90),
    longitude: readCoordinate(body?.longitude, "Longitude", -180, 180),
    accuracy: readCoordinate(body?.accuracy, "Akurasi lokasi", 0, 100000),
  };
}

function parseGroupLabel(body) {
  return optionalString(body?.group_label, "Bus/kelompok", { max: 80 });
}

function serializeMySafety(row, now) {
  const nowMs = now.getTime();
  const startedAt = row?.share_started_at || null;
  const expiresAt = row?.share_expires_at || null;
  const stoppedAt = row?.share_stopped_at || null;
  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : 0;
  const active = Boolean(
    row &&
      row.consent_accepted === true &&
      startedAt &&
      expiresAt &&
      !stoppedAt &&
      Number.isFinite(expiresMs) &&
      expiresMs > nowMs
  );

  let lastState = "none";
  if (startedAt) {
    if (active) lastState = "active";
    else if (stoppedAt) lastState = row.share_stop_reason === "expired" ? "expired" : "stopped";
    else lastState = "expired";
  }

  return {
    server_now: now.toISOString(),
    share: {
      active,
      last_state: lastState,
      group_label: row?.group_label || "",
      started_at: active ? startedAt : null,
      expires_at: active ? expiresAt : null,
      stopped_at: stoppedAt,
      consent_version: active ? row.consent_version : null,
      accuracy_m: active ? row.accuracy_m : null,
      location_updated_at: active ? row.location_updated_at : null,
    },
    safety_status: row?.safety_status || "unknown",
    status_note: row?.status_note || "",
    status_updated_at: row?.status_updated_at || null,
    group_label: row?.group_label || "",
  };
}

function serializeOverviewItem(profile, row, nowMs) {
  const expiresMs = row?.share_expires_at ? new Date(row.share_expires_at).getTime() : 0;
  const active = Boolean(
    row &&
      row.consent_accepted === true &&
      row.share_started_at &&
      row.share_expires_at &&
      !row.share_stopped_at &&
      Number.isFinite(expiresMs) &&
      expiresMs > nowMs
  );

  let shareState = "none";
  if (active) shareState = "active";
  else if (row?.share_started_at && row?.share_stopped_at) {
    shareState = row.share_stop_reason === "expired" ? "expired" : "stopped";
  } else if (row?.share_started_at && row?.share_expires_at && expiresMs <= nowMs) {
    shareState = "expired";
  }

  // Coordinates are exposed only while the share is active. Stopped/expired
  // shares are never included even if a stale row has not been cleaned yet.
  const hasCoords = active && row.last_lat !== null && row.last_lng !== null;
  const locationMs = hasCoords && row.location_updated_at ? new Date(row.location_updated_at).getTime() : 0;
  const locationAgeMs = locationMs ? Math.max(0, nowMs - locationMs) : null;
  const locationStale = active && (!hasCoords || locationAgeMs === null || locationAgeMs > LOCATION_STALE_AFTER_MS);

  return {
    user_id: profile.id,
    full_name: profile.full_name || "",
    email: profile.email || "",
    group_label: row?.group_label || "",
    share_state: shareState,
    share_active: active,
    share_started_at: active ? row.share_started_at : null,
    share_expires_at: active ? row.share_expires_at : null,
    share_stopped_at: row?.share_stopped_at || null,
    last_lat: hasCoords ? row.last_lat : null,
    last_lng: hasCoords ? row.last_lng : null,
    accuracy_m: hasCoords ? row.accuracy_m : null,
    location_updated_at: hasCoords ? row.location_updated_at : null,
    location_stale: locationStale,
    location_age_seconds: locationAgeMs === null ? null : Math.round(locationAgeMs / 1000),
    safety_status: row?.safety_status || "unknown",
    status_note: row?.status_note || "",
    status_updated_at: row?.status_updated_at || null,
    consent_version: row?.consent_version || null,
    consented_at: row?.consented_at || null,
  };
}

// ---------------------------------------------------------------------------
// GET /api/safety/me (authenticated participant)
// ---------------------------------------------------------------------------
export async function getMySafety(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-read", ctx.profile.id), {
    limit: 120,
    windowMs: 60_000,
  });
  await ctx.supabase.rpc("sync_safety_shares");
  const row = await ctx.supabase.selectOne("safety_shares", {
    select: MY_SAFETY_FIELDS,
    user_id: eq(ctx.profile.id),
  });
  return { body: serializeMySafety(row, new Date()) };
}

// ---------------------------------------------------------------------------
// POST /api/safety/share/start (authenticated participant, explicit consent)
// ---------------------------------------------------------------------------
export async function startShare(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-share-start", ctx.profile.id), {
    limit: 20,
    windowMs: 10 * 60_000,
  });

  const body = ctx.body || {};
  if (body.consent !== true) {
    throw new HttpError(
      422,
      "CONSENT_REQUIRED",
      "Anda harus menyetujui pernyataan berbagi lokasi sebelum memulai."
    );
  }

  const durationMinutes = intInRange(body.duration_minutes, "Durasi berbagi", { min: 15, max: 480 });
  const groupLabel = parseGroupLabel(body);
  const location = parseLocation(body);

  const result = await ctx.supabase.rpc("safety_start_share", {
    p_user_id: ctx.profile.id,
    p_duration_minutes: durationMinutes,
    p_group_label: groupLabel,
    p_consent: true,
    p_consent_version: CONSENT_VERSION,
    p_lat: location.latitude,
    p_lng: location.longitude,
    p_accuracy: location.accuracy,
  });
  const ok = assertRpcOk(result);

  return {
    status: 201,
    body: {
      ok: true,
      share_started_at: ok.share_started_at,
      share_expires_at: ok.share_expires_at,
      server_now: ok.server_now,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/safety/share/location (authenticated participant, active share)
// ---------------------------------------------------------------------------
export async function updateLocation(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-share-ping", ctx.profile.id), {
    limit: 120,
    windowMs: 60_000,
  });
  const location = parseLocation(ctx.body || {});

  const result = await ctx.supabase.rpc("safety_update_location", {
    p_user_id: ctx.profile.id,
    p_lat: location.latitude,
    p_lng: location.longitude,
    p_accuracy: location.accuracy,
  });
  const ok = assertRpcOk(result);

  return {
    body: {
      ok: true,
      location_updated_at: ok.location_updated_at,
      share_expires_at: ok.share_expires_at,
      server_now: ok.server_now,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/safety/share/stop (authenticated participant)
// ---------------------------------------------------------------------------
export async function stopShare(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-share-stop", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const result = await ctx.supabase.rpc("safety_stop_share", { p_user_id: ctx.profile.id });
  const ok = assertRpcOk(result);
  return {
    body: {
      ok: true,
      share_stopped_at: ok.share_stopped_at,
      server_now: ok.server_now,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/safety/checkin (authenticated participant; no location collected)
// ---------------------------------------------------------------------------
export async function checkin(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-checkin", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const body = ctx.body || {};
  const status = oneOf(body.status, "Status check-in", ["safe", "need_help"]);
  const note = optionalString(body.note, "Catatan", { max: 300 });
  const groupLabel = parseGroupLabel(body);

  const result = await ctx.supabase.rpc("safety_checkin", {
    p_user_id: ctx.profile.id,
    p_status: status,
    p_note: note,
    p_group_label: groupLabel,
  });
  const ok = assertRpcOk(result);

  return {
    body: {
      ok: true,
      safety_status: ok.safety_status,
      status_note: ok.status_note,
      status_updated_at: ok.status_updated_at,
      group_label: ok.group_label,
      server_now: ok.server_now,
    },
  };
}

// ---------------------------------------------------------------------------
// GET /api/safety/overview (admin only)
// ---------------------------------------------------------------------------
export async function getSafetyOverview(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "safety-overview", ctx.profile.id), {
    limit: 120,
    windowMs: 60_000,
  });
  await ctx.supabase.rpc("sync_safety_shares");

  const [profiles, rows] = await Promise.all([
    ctx.supabase.select("profiles", {
      select: "id,full_name,email",
      role: eq("user"),
      order: "full_name.asc",
      limit: "1000",
    }),
    ctx.supabase.select("safety_shares", {
      select:
        "user_id,group_label,consent_accepted,consent_version,consented_at,share_started_at,share_expires_at,share_stopped_at,share_stop_reason,last_lat,last_lng,accuracy_m,location_updated_at,safety_status,status_note,status_updated_at",
    }),
  ]);

  const rowByUser = new Map(rows.map((row) => [row.user_id, row]));
  const now = new Date();
  const nowMs = now.getTime();
  const items = profiles.map((profile) => serializeOverviewItem(profile, rowByUser.get(profile.id), nowMs));

  const priority = (item) => {
    if (item.safety_status === "need_help") return 0;
    if (item.share_active && item.location_stale) return 1;
    if (item.share_active) return 2;
    if (item.safety_status === "safe") return 3;
    return 4;
  };
  items.sort((a, b) => priority(a) - priority(b) || a.full_name.localeCompare(b.full_name, "id"));

  const summary = {
    total_participants: items.length,
    sharing_now: items.filter((i) => i.share_active).length,
    location_stale: items.filter((i) => i.share_active && i.location_stale).length,
    need_help: items.filter((i) => i.safety_status === "need_help").length,
    safe: items.filter((i) => i.safety_status === "safe").length,
    not_checked_in: items.filter((i) => i.safety_status === "unknown").length,
    not_sharing: items.filter((i) => !i.share_active).length,
  };

  return {
    body: {
      server_now: now.toISOString(),
      stale_after_seconds: LOCATION_STALE_AFTER_MS / 1000,
      summary,
      items,
    },
  };
}
