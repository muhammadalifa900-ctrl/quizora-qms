import { eq, inList } from "../supabase.js";
import { HttpError } from "../http.js";
import {
  assertOwner,
  buildSessionSnapshot,
  parseSessionPayload,
  isUuidLike,
} from "../quiz-utils.js";
import { parsePagination, paginationMeta, oneOf } from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";
import { loadQuizFull } from "./quizzes.js";

const RPC_STATUS = {
  SESSION_NOT_FOUND: 404,
  SESSION_NOT_OPEN: 409,
  SESSION_CLOSED: 409,
  SESSION_CANCELLED: 409,
  SESSION_EXPIRED: 409,
  NO_ATTEMPTS_LEFT: 409,
  INVALID_STATE: 409,
  INVALID_ACTION: 400,
};

function throwRpcError(result) {
  throw new HttpError(
    RPC_STATUS[result.error] || 400,
    result.error || "RPC_ERROR",
    result.message || "Permintaan tidak dapat diproses."
  );
}

function summarizeSession(row) {
  const snap = row.quiz_snapshot || {};
  const now = Date.now();
  const closesMs = row.closes_at ? new Date(row.closes_at).getTime() : null;
  return {
    id: row.id,
    quiz_id: row.quiz_id,
    created_by: row.created_by,
    title: row.title,
    mode: row.mode,
    status: row.status,
    scheduled_start_at: row.scheduled_start_at,
    scheduled_end_at: row.scheduled_end_at,
    opened_at: row.opened_at,
    closes_at: row.closes_at,
    closed_at: row.closed_at,
    cancelled_at: row.cancelled_at,
    duration_minutes: row.duration_minutes,
    max_attempts: row.max_attempts,
    result_release: row.result_release,
    quiz_title: snap.title || "",
    description: snap.description || "",
    instructions: snap.instructions || "",
    question_count: snap.question_count ?? (Array.isArray(snap.questions) ? snap.questions.length : 0),
    total_points: snap.total_points ?? 0,
    created_at: row.created_at,
    updated_at: row.updated_at,
    is_live: row.status === "open" && (closesMs === null || closesMs > now),
  };
}

async function loadSessionRow(ctx, id) {
  if (!isUuidLike(id)) throw new HttpError(404, "SESSION_NOT_FOUND", "Sesi tidak ditemukan.");
  const row = await ctx.supabase.selectOne("quiz_sessions", { select: "*", id: eq(id) });
  if (!row) throw new HttpError(404, "SESSION_NOT_FOUND", "Sesi tidak ditemukan.");
  return row;
}

function assertSessionOwner(ctx, session) {
  assertOwner(session.created_by, ctx.profile);
}

// ---------------------------------------------------------------------------
// GET /api/sessions (admin)
// ---------------------------------------------------------------------------
export async function listSessions(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  const { page, limit, offset } = parsePagination(ctx.query);
  const status = oneOf(ctx.query.status, "Status", ["draft", "scheduled", "open", "closed", "cancelled"], "");

  const query = { select: "*", order: "created_at.desc", limit: String(limit), offset: String(offset) };
  if (status) query.status = eq(status);

  const { data: rows, total } = await ctx.supabase.selectWithCount("quiz_sessions", query);

  const stats = new Map();
  if (rows.length) {
    const attempts = await ctx.supabase.select("quiz_attempts", {
      select: "session_id,status",
      session_id: inList(rows.map((r) => r.id)),
    });
    for (const a of attempts) {
      const s = stats.get(a.session_id) || { total: 0, in_progress: 0, submitted: 0, expired: 0 };
      s.total += 1;
      if (a.status === "in_progress") s.in_progress += 1;
      if (a.status === "submitted") s.submitted += 1;
      if (a.status === "expired") s.expired += 1;
      stats.set(a.session_id, s);
    }
  }

  const items = rows.map((row) => {
    const st = stats.get(row.id) || { total: 0, in_progress: 0, submitted: 0, expired: 0 };
    return {
      ...summarizeSession(row),
      is_owner: row.created_by === ctx.profile.id,
      attempts_total: st.total,
      attempts_in_progress: st.in_progress,
      attempts_submitted: st.submitted,
      attempts_expired: st.expired,
    };
  });

  return { body: { items, pagination: paginationMeta(total, page, limit) } };
}

// ---------------------------------------------------------------------------
// GET /api/sessions/:id (admin)
// ---------------------------------------------------------------------------
export async function getSession(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  const row = await loadSessionRow(ctx, ctx.params.id);
  const attempts = await ctx.supabase.select("quiz_attempts", {
    select: "id,status",
    session_id: eq(row.id),
  });
  const counts = { total: attempts.length, in_progress: 0, submitted: 0, expired: 0 };
  for (const a of attempts) counts[a.status] = (counts[a.status] || 0) + 1;

  return {
    body: {
      session: { ...summarizeSession(row), is_owner: row.created_by === ctx.profile.id, stats: counts },
    },
  };
}

// ---------------------------------------------------------------------------
// GET /api/sessions/:id/participants (admin)
// ---------------------------------------------------------------------------
export async function getSessionParticipants(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  const row = await loadSessionRow(ctx, ctx.params.id);
  const attempts = await ctx.supabase.select("quiz_attempts", {
    select: "*",
    session_id: eq(row.id),
    order: "started_at.asc",
  });

  let profilesById = new Map();
  if (attempts.length) {
    const profiles = await ctx.supabase.select("profiles", {
      select: "id,full_name,email",
      id: inList([...new Set(attempts.map((a) => a.user_id))]),
    });
    profilesById = new Map(profiles.map((p) => [p.id, p]));
  }

  const participants = attempts.map((a) => {
    const p = profilesById.get(a.user_id);
    return {
      id: a.id,
      user_id: a.user_id,
      full_name: p?.full_name || "",
      email: p?.email || "",
      attempt_number: a.attempt_number,
      status: a.status,
      started_at: a.started_at,
      deadline_at: a.deadline_at,
      submitted_at: a.submitted_at,
      score: a.score,
      max_score: a.max_score,
      correct_count: a.correct_count,
      total_questions: a.total_questions,
      time_spent_seconds: a.time_spent_seconds,
    };
  });

  return { body: { session: summarizeSession(row), participants } };
}

// ---------------------------------------------------------------------------
// POST /api/sessions (admin)
// ---------------------------------------------------------------------------
export async function createSession(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "session-write", ctx.profile.id), { limit: 60, windowMs: 60_000 });
  const payload = parseSessionPayload(ctx.body);

  const quiz = await loadQuizFull(ctx.supabase, payload.quiz_id);
  if (!quiz) throw new HttpError(404, "QUIZ_NOT_FOUND", "Quiz tidak ditemukan.");
  if (quiz.status !== "published") {
    throw new HttpError(409, "QUIZ_NOT_PUBLISHED", "Hanya quiz berstatus published yang dapat dijadikan sesi.");
  }

  const title = payload.title || quiz.title;
  if (title.length > 200) throw new HttpError(422, "VALIDATION_ERROR", "Judul sesi maksimal 200 karakter.");

  const snapshot = buildSessionSnapshot(quiz);
  const initialStatus = payload.mode === "scheduled" ? "scheduled" : "draft";

  const inserted = await ctx.supabase.insert("quiz_sessions", [
    {
      quiz_id: quiz.id,
      created_by: ctx.profile.id,
      title,
      mode: payload.mode,
      status: initialStatus,
      scheduled_start_at: payload.scheduled_start_at,
      scheduled_end_at: payload.scheduled_end_at,
      duration_minutes: payload.duration_minutes,
      max_attempts: payload.max_attempts,
      result_release: payload.result_release,
      quiz_snapshot: snapshot,
    },
  ]);

  if (payload.mode === "scheduled") {
    await ctx.supabase.rpc("sync_session_states");
  }
  const fresh = await loadSessionRow(ctx, inserted[0].id);
  return { status: 201, body: { session: { ...summarizeSession(fresh), is_owner: true } } };
}

// ---------------------------------------------------------------------------
// PATCH /api/sessions/:id/open (admin, owner)
// ---------------------------------------------------------------------------
export async function openSession(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "session-write", ctx.profile.id), { limit: 120, windowMs: 60_000 });
  const session = await loadSessionRow(ctx, ctx.params.id);
  assertSessionOwner(ctx, session);

  if (session.status !== "draft" && session.status !== "scheduled") {
    throw new HttpError(409, "INVALID_STATE", `Sesi tidak dapat dibuka dari status ${session.status}.`);
  }

  const now = Date.now();
  let closesAt = null;
  if (session.mode === "scheduled") {
    const endMs = new Date(session.scheduled_end_at).getTime();
    if (endMs <= now) {
      throw new HttpError(409, "SESSION_EXPIRED", "Sesi terjadwal sudah melewati waktu selesai.");
    }
    closesAt = session.scheduled_end_at;
  } else if (session.duration_minutes) {
    closesAt = new Date(now + session.duration_minutes * 60_000).toISOString();
  }

  const result = await ctx.supabase.rpc("manage_session", {
    p_session_id: session.id,
    p_action: "open",
    p_closes_at: closesAt,
  });
  if (result?.error) throwRpcError(result);

  const fresh = await loadSessionRow(ctx, session.id);
  return { body: { session: summarizeSession(fresh) } };
}

// ---------------------------------------------------------------------------
// PATCH /api/sessions/:id/close (admin, owner)
// ---------------------------------------------------------------------------
export async function closeSession(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "session-write", ctx.profile.id), { limit: 120, windowMs: 60_000 });
  const session = await loadSessionRow(ctx, ctx.params.id);
  assertSessionOwner(ctx, session);

  const result = await ctx.supabase.rpc("manage_session", {
    p_session_id: session.id,
    p_action: "close",
    p_closes_at: null,
  });
  if (result?.error) throwRpcError(result);

  const fresh = await loadSessionRow(ctx, session.id);
  return { body: { session: summarizeSession(fresh) } };
}

// ---------------------------------------------------------------------------
// PATCH /api/sessions/:id/cancel (admin, owner)
// ---------------------------------------------------------------------------
export async function cancelSession(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "session-write", ctx.profile.id), { limit: 120, windowMs: 60_000 });
  const session = await loadSessionRow(ctx, ctx.params.id);
  assertSessionOwner(ctx, session);

  const result = await ctx.supabase.rpc("manage_session", {
    p_session_id: session.id,
    p_action: "cancel",
    p_closes_at: null,
  });
  if (result?.error) throwRpcError(result);

  const fresh = await loadSessionRow(ctx, session.id);
  return { body: { session: summarizeSession(fresh) } };
}

// ---------------------------------------------------------------------------
// GET /api/sessions/available (authenticated user)
// ---------------------------------------------------------------------------
export async function availableSessions(ctx) {
  await ctx.supabase.rpc("sync_session_states");

  const [openRows, upcomingRows] = await Promise.all([
    ctx.supabase.select("quiz_sessions", {
      select: "*",
      status: eq("open"),
      order: "created_at.desc",
      limit: "100",
    }),
    ctx.supabase.select("quiz_sessions", {
      select: "id,quiz_id,title,mode,status,scheduled_start_at,scheduled_end_at,max_attempts,result_release,quiz_snapshot,created_at",
      status: eq("scheduled"),
      order: "scheduled_start_at.asc",
      limit: "50",
    }),
  ]);

  let attemptsBySession = new Map();
  if (openRows.length) {
    const attempts = await ctx.supabase.select("quiz_attempts", {
      select: "id,session_id,status,attempt_number,submitted_at,started_at",
      user_id: eq(ctx.profile.id),
      session_id: inList(openRows.map((s) => s.id)),
      order: "attempt_number.asc",
    });
    for (const a of attempts) {
      if (!attemptsBySession.has(a.session_id)) attemptsBySession.set(a.session_id, []);
      attemptsBySession.get(a.session_id).push(a);
    }
  }

  const available = openRows.map((row) => {
    const summary = summarizeSession(row);
    const attempts = attemptsBySession.get(row.id) || [];
    const inProgress = attempts.find((a) => a.status === "in_progress") || null;
    const attemptsUsed = attempts.length;
    let userState = "not_started";
    if (inProgress) userState = "in_progress";
    else if (attemptsUsed >= row.max_attempts) userState = "exhausted";

    return {
      ...summary,
      attempts_used: attemptsUsed,
      user_state: userState,
      in_progress_attempt_id: inProgress ? inProgress.id : null,
    };
  });

  const upcoming = upcomingRows.map((row) => {
    const snap = row.quiz_snapshot || {};
    return {
      id: row.id,
      quiz_id: row.quiz_id,
      title: row.title,
      quiz_title: snap.title || "",
      description: snap.description || "",
      scheduled_start_at: row.scheduled_start_at,
      scheduled_end_at: row.scheduled_end_at,
      max_attempts: row.max_attempts,
      result_release: row.result_release,
      question_count: snap.question_count ?? (Array.isArray(snap.questions) ? snap.questions.length : 0),
      total_points: snap.total_points ?? 0,
      created_at: row.created_at,
    };
  });

  return { body: { server_now: new Date().toISOString(), available, upcoming } };
}
