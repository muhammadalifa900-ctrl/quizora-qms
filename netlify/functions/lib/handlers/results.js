import { eq, inList } from "../supabase.js";
import { HttpError } from "../http.js";
import {
  isResultReleased,
  unreleasedMessage,
  isUuidLike,
} from "../quiz-utils.js";
import { parsePagination, paginationMeta, oneOf } from "../validation.js";

function buildBreakdown(snapshot, answersRows, { includeKeys }) {
  const answerByQuestion = new Map(answersRows.map((a) => [a.question_id, a]));
  return (snapshot.questions || []).map((q) => {
    const answer = answerByQuestion.get(q.id);
    const item = {
      question_id: q.id,
      prompt: q.prompt,
      points: q.points,
      position: q.position,
      options: (q.options || []).map((o) => ({ id: o.id, text: o.text, position: o.position })),
      selected_option_id: answer ? answer.selected_option_id : null,
      is_correct: answer ? answer.is_correct : null,
      points_awarded: answer ? answer.points_awarded : 0,
    };
    if (includeKeys) item.correct_option_id = q.correct_option_id;
    return item;
  });
}

// ---------------------------------------------------------------------------
// GET /api/results
//   Admin: all attempts (filters: session_id, quiz_id, status, page, limit)
//   User : own attempts/history only, scores hidden until released
// ---------------------------------------------------------------------------
export async function listResults(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  const { page, limit, offset } = parsePagination(ctx.query);
  const isAdmin = ctx.profile.role === "admin";
  const statusFilter = oneOf(ctx.query.status, "Status", ["in_progress", "submitted", "expired"], "");

  const filters = {};
  let sessionIdsFilter = null;

  if (ctx.query.session_id) {
    if (!isUuidLike(ctx.query.session_id)) throw new HttpError(422, "VALIDATION_ERROR", "Filter sesi tidak valid.");
    filters.session_id = eq(ctx.query.session_id);
  } else if (ctx.query.quiz_id && isAdmin) {
    if (!isUuidLike(ctx.query.quiz_id)) throw new HttpError(422, "VALIDATION_ERROR", "Filter quiz tidak valid.");
    const sessions = await ctx.supabase.select("quiz_sessions", {
      select: "id",
      quiz_id: eq(ctx.query.quiz_id),
    });
    sessionIdsFilter = sessions.map((s) => s.id);
    if (sessionIdsFilter.length === 0) {
      return { body: { items: [], pagination: paginationMeta(0, page, limit) } };
    }
    filters.session_id = inList(sessionIdsFilter);
  }
  if (statusFilter) filters.status = eq(statusFilter);

  if (!isAdmin) {
    filters.user_id = eq(ctx.profile.id);
    const { data: attempts, total } = await ctx.supabase.selectWithCount("quiz_attempts", {
      select: "id,session_id,attempt_number,status,started_at,deadline_at,submitted_at,score,max_score,correct_count,total_questions,time_spent_seconds",
      user_id: eq(ctx.profile.id),
      order: "started_at.desc",
      limit: String(limit),
      offset: String(offset),
    });

    const sessionMap = await loadSessionsMap(ctx, attempts.map((a) => a.session_id));
    const items = attempts.map((a) => {
      const session = sessionMap.get(a.session_id);
      const released = isResultReleased(session, a);
      const item = {
        id: a.id,
        session_id: a.session_id,
        session_title: session?.title || "",
        quiz_title: session?.quiz_title || "",
        attempt_number: a.attempt_number,
        status: a.status,
        started_at: a.started_at,
        submitted_at: a.submitted_at,
        released,
      };
      if (released) {
        item.score = a.score;
        item.max_score = a.max_score;
        item.correct_count = a.correct_count;
        item.total_questions = a.total_questions;
        item.time_spent_seconds = a.time_spent_seconds;
      } else if (a.status === "submitted") {
        item.message = unreleasedMessage(session);
      } else if (a.status === "expired") {
        item.message = "Waktu pengerjaan telah habis.";
      }
      return item;
    });
    return { body: { items, pagination: paginationMeta(total, page, limit) } };
  }

  // Admin view
  const { data: attempts, total } = await ctx.supabase.selectWithCount("quiz_attempts", {
    select: "*",
    order: "started_at.desc",
    limit: String(limit),
    offset: String(offset),
    ...filters,
  });

  const [sessionMap, profileMap] = await Promise.all([
    loadSessionsMap(ctx, attempts.map((a) => a.session_id), { includeMeta: true }),
    loadProfilesMap(ctx, attempts.map((a) => a.user_id)),
  ]);

  const items = attempts.map((a) => {
    const session = sessionMap.get(a.session_id);
    const profile = profileMap.get(a.user_id);
    return {
      id: a.id,
      session_id: a.session_id,
      quiz_id: session?.quiz_id || null,
      session_title: session?.title || "",
      quiz_title: session?.quiz_title || "",
      session_status: session?.status || "",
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
      participant: {
        id: a.user_id,
        full_name: profile?.full_name || "",
        email: profile?.email || "",
      },
    };
  });

  return { body: { items, pagination: paginationMeta(total, page, limit) } };
}

// ---------------------------------------------------------------------------
// GET /api/results/:id   (id = attempt id)
// ---------------------------------------------------------------------------
export async function getResult(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  if (!isUuidLike(ctx.params.id)) throw new HttpError(404, "RESULT_NOT_FOUND", "Hasil tidak ditemukan.");

  const attempt = await ctx.supabase.selectOne("quiz_attempts", { select: "*", id: eq(ctx.params.id) });
  if (!attempt) throw new HttpError(404, "RESULT_NOT_FOUND", "Hasil tidak ditemukan.");

  const isAdmin = ctx.profile.role === "admin";
  if (!isAdmin && attempt.user_id !== ctx.profile.id) {
    throw new HttpError(404, "RESULT_NOT_FOUND", "Hasil tidak ditemukan.");
  }

  const session = await ctx.supabase.selectOne("quiz_sessions", { select: "*", id: eq(attempt.session_id) });
  if (!session) throw new HttpError(404, "RESULT_NOT_FOUND", "Sesi untuk hasil ini tidak ditemukan.");

  let participant = { id: ctx.profile.id, full_name: ctx.profile.full_name, email: ctx.profile.email };
  if (isAdmin && attempt.user_id !== ctx.profile.id) {
    const p = await ctx.supabase.selectOne("profiles", {
      select: "id,full_name,email",
      id: eq(attempt.user_id),
    });
    if (p) participant = p;
  }

  const snapshot = session.quiz_snapshot || {};
  const released = isAdmin ? attempt.status === "submitted" : isResultReleased(session, attempt);
  const canSeeBreakdown = isAdmin || released;

  let breakdown;
  if (canSeeBreakdown) {
    const answersRows = await ctx.supabase.select("answers", {
      select: "question_id,selected_option_id,is_correct,points_awarded",
      attempt_id: eq(attempt.id),
    });
    breakdown = buildBreakdown(snapshot, answersRows, { includeKeys: isAdmin });
  }

  const attemptOut = {
    id: attempt.id,
    session_id: attempt.session_id,
    user_id: attempt.user_id,
    attempt_number: attempt.attempt_number,
    status: attempt.status,
    started_at: attempt.started_at,
    deadline_at: attempt.deadline_at,
    submitted_at: attempt.submitted_at,
    time_spent_seconds: attempt.time_spent_seconds,
    total_questions: attempt.total_questions,
  };
  if (isAdmin || released) {
    attemptOut.score = attempt.score;
    attemptOut.max_score = attempt.max_score;
    attemptOut.correct_count = attempt.correct_count;
  }

  let result;
  if (canSeeBreakdown) {
    result = {
      released,
      in_progress: attempt.status === "in_progress",
      expired: attempt.status === "expired",
      score: attempt.score,
      max_score: attempt.max_score,
      correct_count: attempt.correct_count,
      total_questions: attempt.total_questions,
      time_spent_seconds: attempt.time_spent_seconds,
    };
    if (!isAdmin && attempt.status === "expired") {
      result = { released: false, expired: true, message: "Waktu pengerjaan telah habis." };
    }
  } else {
    result = {
      released: false,
      expired: attempt.status === "expired",
      message: attempt.status === "expired" ? "Waktu pengerjaan telah habis." : unreleasedMessage(session),
    };
  }

  return {
    body: {
      attempt: attemptOut,
      participant,
      session: {
        id: session.id,
        title: session.title,
        quiz_title: snapshot.title || "",
        quiz_id: session.quiz_id,
        status: session.status,
        result_release: session.result_release,
        closes_at: session.closes_at,
        closed_at: session.closed_at,
        total_points: snapshot.total_points || 0,
        question_count: snapshot.question_count ?? (snapshot.questions || []).length,
        instructions: snapshot.instructions || "",
      },
      result,
      breakdown,
    },
  };
}

// ---------------------------------------------------------------------------
// Internal loaders
// ---------------------------------------------------------------------------
async function loadSessionsMap(ctx, sessionIds, { includeMeta = false } = {}) {
  const unique = [...new Set(sessionIds.filter(Boolean))];
  const map = new Map();
  if (unique.length === 0) return map;
  const rows = await ctx.supabase.select("quiz_sessions", {
    select: "id,title,status,quiz_id,result_release,closes_at,closed_at,quiz_snapshot",
    id: inList(unique),
  });
  for (const row of rows) {
    const snap = row.quiz_snapshot || {};
    map.set(row.id, {
      id: row.id,
      title: row.title,
      status: row.status,
      quiz_id: row.quiz_id,
      result_release: row.result_release,
      closes_at: row.closes_at,
      closed_at: row.closed_at,
      quiz_title: snap.title || "",
      ...(includeMeta ? { quiz_id: row.quiz_id, status: row.status } : {}),
    });
  }
  return map;
}

async function loadProfilesMap(ctx, userIds) {
  const unique = [...new Set(userIds.filter(Boolean))];
  const map = new Map();
  if (unique.length === 0) return map;
  const rows = await ctx.supabase.select("profiles", {
    select: "id,full_name,email",
    id: inList(unique),
  });
  for (const row of rows) map.set(row.id, row);
  return map;
}
