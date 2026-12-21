import { eq } from "../supabase.js";
import { HttpError } from "../http.js";
import {
  publicSnapshot,
  isResultReleased,
  unreleasedMessage,
  isUuidLike,
} from "../quiz-utils.js";
import { requiredUuid, invalid } from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";
import { loadAttemptRewardInfo } from "../secret-words.js";

const RPC_STATUS = {
  ATTEMPT_NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  FORBIDDEN: 403,
  ALREADY_SUBMITTED: 409,
  ATTEMPT_EXPIRED: 409,
  SESSION_CLOSED: 409,
  SESSION_CANCELLED: 409,
  SESSION_EXPIRED: 409,
  SESSION_NOT_OPEN: 409,
  NO_ATTEMPTS_LEFT: 409,
  INVALID_QUESTION: 422,
  INVALID_OPTION: 422,
  INVALID_PAYLOAD: 422,
};

function throwAttemptRpcError(result) {
  throw new HttpError(
    RPC_STATUS[result.error] || 400,
    result.error || "ATTEMPT_ERROR",
    result.message || "Permintaan tidak dapat diproses."
  );
}

function buildResultPayload(session, attempt, { isAdmin = false } = {}) {
  if (attempt.status === "expired") {
    return { released: false, expired: true, message: "Waktu pengerjaan telah habis." };
  }
  if (attempt.status !== "submitted") {
    return { released: false, message: "Attempt masih berlangsung." };
  }
  const released = isAdmin || isResultReleased(session, attempt);
  if (!released) {
    return { released: false, message: unreleasedMessage(session) };
  }
  return {
    released: true,
    score: attempt.score,
    max_score: attempt.max_score,
    correct_count: attempt.correct_count,
    total_questions: attempt.total_questions,
    time_spent_seconds: attempt.time_spent_seconds,
  };
}

// ---------------------------------------------------------------------------
// POST /api/attempts/start
// ---------------------------------------------------------------------------
export async function startAttempt(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "attempt-start", ctx.profile.id), { limit: 20, windowMs: 60_000 });
  const sessionId = requiredUuid(ctx.body?.session_id, "Sesi");
  const result = await ctx.supabase.rpc("start_attempt", {
    p_session_id: sessionId,
    p_user_id: ctx.profile.id,
  });
  if (result?.error) throwAttemptRpcError(result);
  return {
    status: result.resumed ? 200 : 201,
    body: {
      attempt_id: result.attempt_id,
      resumed: Boolean(result.resumed),
      attempt_number: result.attempt_number,
    },
  };
}

// ---------------------------------------------------------------------------
// GET /api/attempts/:id
// ---------------------------------------------------------------------------
export async function getAttempt(ctx) {
  await ctx.supabase.rpc("sync_session_states");
  if (!isUuidLike(ctx.params.id)) throw new HttpError(404, "ATTEMPT_NOT_FOUND", "Attempt tidak ditemukan.");

  const attempt = await ctx.supabase.selectOne("quiz_attempts", { select: "*", id: eq(ctx.params.id) });
  if (!attempt) throw new HttpError(404, "ATTEMPT_NOT_FOUND", "Attempt tidak ditemukan.");

  const isAdmin = ctx.profile.role === "admin";
  if (!isAdmin && attempt.user_id !== ctx.profile.id) {
    // Do not reveal whether another participant's attempt exists.
    throw new HttpError(404, "ATTEMPT_NOT_FOUND", "Attempt tidak ditemukan.");
  }

  const session = await ctx.supabase.selectOne("quiz_sessions", { select: "*", id: eq(attempt.session_id) });
  if (!session) throw new HttpError(404, "ATTEMPT_NOT_FOUND", "Sesi untuk attempt ini tidak ditemukan.");

  const snapshot = session.quiz_snapshot || {};
  const sessionInfo = {
    id: session.id,
    title: session.title,
    quiz_title: snapshot.title || "",
    description: snapshot.description || "",
    instructions: snapshot.instructions || "",
    status: session.status,
    closes_at: session.closes_at,
    result_release: session.result_release,
    total_points: snapshot.total_points || 0,
    question_count: snapshot.question_count ?? (snapshot.questions || []).length,
  };

  const attemptInfo = {
    id: attempt.id,
    session_id: attempt.session_id,
    user_id: attempt.user_id,
    status: attempt.status,
    attempt_number: attempt.attempt_number,
    started_at: attempt.started_at,
    deadline_at: attempt.deadline_at,
    submitted_at: attempt.submitted_at,
    server_now: new Date().toISOString(),
  };

  if (attempt.status === "in_progress") {
    const publicQuiz = publicSnapshot(snapshot);
    const rows = await ctx.supabase.select("answers", {
      select: "question_id,selected_option_id",
      attempt_id: eq(attempt.id),
    });
    const answers = {};
    for (const row of rows) answers[row.question_id] = row.selected_option_id;

    return {
      body: {
        attempt: attemptInfo,
        session: sessionInfo,
        questions: publicQuiz.questions,
        answers,
      },
    };
  }

  const secretWords =
    attempt.status === "submitted"
      ? await loadAttemptRewardInfo(ctx.supabase, attempt.id, ctx.profile.id)
      : null;

  return {
    body: {
      attempt: attemptInfo,
      session: sessionInfo,
      result: buildResultPayload(session, attempt, { isAdmin }),
      secret_words: secretWords,
    },
  };
}

// ---------------------------------------------------------------------------
// PUT /api/attempts/:id/answers   { answers: [{ question_id, option_id }] }
// ---------------------------------------------------------------------------
export async function saveAttemptAnswers(ctx) {
  const attemptId = requiredUuid(ctx.params.id, "Attempt");
  // Autosave batches are debounced client-side; this guards against abuse.
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "autosave", `${ctx.profile.id}:${attemptId}`), {
    limit: 180,
    windowMs: 60_000,
  });

  const rawAnswers = ctx.body?.answers;
  if (!Array.isArray(rawAnswers) || rawAnswers.length < 1 || rawAnswers.length > 50) {
    throw invalid("Format jawaban tidak valid.");
  }

  const answers = rawAnswers.map((item) => {
    if (!item || typeof item !== "object") throw invalid("Format jawaban tidak valid.");
    const questionId = requiredUuid(item.question_id, "Pertanyaan");
    const optionId = requiredUuid(item.option_id, "Opsi jawaban");
    return { question_id: questionId, option_id: optionId };
  });

  const result = await ctx.supabase.rpc("save_answers", {
    p_attempt_id: attemptId,
    p_user_id: ctx.profile.id,
    p_answers: answers,
  });
  if (result?.error) throwAttemptRpcError(result);

  return {
    body: {
      ok: true,
      saved_count: result.saved_count,
      saved_at: result.saved_at,
      server_now: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/attempts/:id/submit
// ---------------------------------------------------------------------------
export async function submitAttempt(ctx) {
  const attemptId = requiredUuid(ctx.params.id, "Attempt");
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "submit", ctx.profile.id), { limit: 20, windowMs: 60_000 });

  const result = await ctx.supabase.rpc("submit_attempt", {
    p_attempt_id: attemptId,
    p_user_id: ctx.profile.id,
  });
  if (result?.error) throwAttemptRpcError(result);

  const session = await ctx.supabase.selectOne("quiz_sessions", {
    select: "id,result_release,status,closes_at",
    id: eq(result.session_id),
  });

  const released = isResultReleased(session, { status: "submitted" });
  const secretWords = await loadAttemptRewardInfo(ctx.supabase, result.attempt_id, ctx.profile.id);
  return {
    body: {
      ok: true,
      already_submitted: Boolean(result.already_submitted),
      attempt_id: result.attempt_id,
      submitted_at: result.submitted_at,
      released,
      result: released
        ? {
            score: result.score,
            max_score: result.max_score,
            correct_count: result.correct_count,
            total_questions: result.total_questions,
          }
        : null,
      message: released ? "Jawaban berhasil dikumpulkan." : unreleasedMessage(session),
      secret_words: secretWords,
    },
  };
}
