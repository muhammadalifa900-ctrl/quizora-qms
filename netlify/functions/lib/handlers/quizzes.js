import { eq, inList, DbError } from "../supabase.js";
import { HttpError } from "../http.js";
import { assertOwner, parseQuizPayload, isUuidLike } from "../quiz-utils.js";
import { parsePagination, paginationMeta, sanitizeSearch, invalid, requiredUuid } from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";

/** Loads a full quiz with nested questions, options and answer keys. */
export async function loadQuizFull(supabase, quizId) {
  const quiz = await supabase.selectOne("quizzes", { select: "*", id: eq(quizId) });
  if (!quiz) return null;

  const questions = await supabase.select("questions", {
    select: "id,quiz_id,prompt,points,position,created_at,updated_at",
    quiz_id: eq(quizId),
    order: "position.asc,id.asc",
  });

  let options = [];
  let keys = [];
  if (questions.length) {
    const ids = questions.map((q) => q.id);
    [options, keys] = await Promise.all([
      supabase.select("question_options", {
        select: "id,question_id,text,position",
        question_id: inList(ids),
        order: "position.asc,id.asc",
      }),
      supabase.select("question_answer_keys", {
        select: "question_id,correct_option_id",
        question_id: inList(ids),
      }),
    ]);
  }

  const optionsByQuestion = new Map();
  for (const o of options) {
    if (!optionsByQuestion.has(o.question_id)) optionsByQuestion.set(o.question_id, []);
    optionsByQuestion.get(o.question_id).push({ id: o.id, text: o.text, position: o.position });
  }
  const keyByQuestion = new Map(keys.map((k) => [k.question_id, k.correct_option_id]));

  const nestedQuestions = questions.map((q) => ({
    id: q.id,
    prompt: q.prompt,
    points: q.points,
    position: q.position,
    options: optionsByQuestion.get(q.id) || [],
    correct_option_id: keyByQuestion.get(q.id) || null,
  }));

  return {
    ...quiz,
    question_count: nestedQuestions.length,
    total_points: nestedQuestions.reduce((sum, q) => sum + q.points, 0),
    questions: nestedQuestions,
  };
}

/** Validates stored quiz structure before publishing. */
export function validatePublishable(quiz) {
  if (!quiz.questions || quiz.questions.length === 0) {
    throw invalid("Quiz harus memiliki minimal 1 pertanyaan sebelum dipublikasikan.");
  }
  quiz.questions.forEach((q, i) => {
    const label = `Pertanyaan ${i + 1}`;
    if (!q.prompt || !q.prompt.trim()) throw invalid(`${label} belum memiliki teks.`);
    if (!Number.isInteger(q.points) || q.points < 1) throw invalid(`Poin ${label.toLowerCase()} tidak valid.`);
    if (!q.options || q.options.length < 2) throw invalid(`${label} harus memiliki minimal 2 pilihan jawaban.`);
    if (q.options.length > 10) throw invalid(`${label} maksimal memiliki 10 pilihan jawaban.`);
    if (!q.correct_option_id || !q.options.some((o) => o.id === q.correct_option_id)) {
      throw invalid(`${label} belum memiliki jawaban benar yang valid.`);
    }
    q.options.forEach((o, oi) => {
      if (!o.text || !o.text.trim()) throw invalid(`Pilihan ${oi + 1} pada ${label.toLowerCase()} kosong.`);
    });
  });
}

async function ensureAdminOwnerQuiz(ctx, quizId) {
  if (!isUuidLike(quizId)) throw new HttpError(404, "QUIZ_NOT_FOUND", "Quiz tidak ditemukan.");
  const quiz = await ctx.supabase.selectOne("quizzes", {
    select: "id,created_by,status,title,description,instructions,published_at,created_at,updated_at",
    id: eq(quizId),
  });
  if (!quiz) throw new HttpError(404, "QUIZ_NOT_FOUND", "Quiz tidak ditemukan.");
  assertOwner(quiz.created_by, ctx.profile);
  return quiz;
}

function mapQuizRpcError(result) {
  const statusByCode = { QUIZ_NOT_FOUND: 404, QUIZ_LOCKED: 409 };
  throw new HttpError(
    statusByCode[result.error] || 422,
    result.error || "VALIDATION_ERROR",
    result.message || "Permintaan tidak dapat diproses."
  );
}

// ---------------------------------------------------------------------------
// GET /api/quizzes
// ---------------------------------------------------------------------------
export async function listQuizzes(ctx) {
  const { page, limit, offset } = parsePagination(ctx.query);
  const search = sanitizeSearch(ctx.query.search);
  const status = ["draft", "published", "archived"].includes(ctx.query.status) ? ctx.query.status : "";

  const query = {
    select: "id,created_by,title,description,status,published_at,created_at,updated_at",
    order: "updated_at.desc",
    limit: String(limit),
    offset: String(offset),
  };
  if (status) query.status = eq(status);
  if (search) query.title = `ilike.*${search}*`;

  const { data: quizzes, total } = await ctx.supabase.selectWithCount("quizzes", query);

  let statsByQuiz = new Map();
  if (quizzes.length) {
    const ids = quizzes.map((q) => q.id);
    const questions = await ctx.supabase.select("questions", {
      select: "quiz_id,points",
      quiz_id: inList(ids),
    });
    for (const q of questions) {
      const cur = statsByQuiz.get(q.quiz_id) || { question_count: 0, total_points: 0 };
      cur.question_count += 1;
      cur.total_points += q.points;
      statsByQuiz.set(q.quiz_id, cur);
    }
  }

  const items = quizzes.map((q) => ({
    ...q,
    question_count: statsByQuiz.get(q.id)?.question_count || 0,
    total_points: statsByQuiz.get(q.id)?.total_points || 0,
    is_owner: q.created_by === ctx.profile.id,
  }));

  return { body: { items, pagination: paginationMeta(total, page, limit) } };
}

// ---------------------------------------------------------------------------
// GET /api/quizzes/:id
// ---------------------------------------------------------------------------
export async function getQuiz(ctx) {
  if (!isUuidLike(ctx.params.id)) throw new HttpError(404, "QUIZ_NOT_FOUND", "Quiz tidak ditemukan.");
  const quiz = await loadQuizFull(ctx.supabase, ctx.params.id);
  if (!quiz) throw new HttpError(404, "QUIZ_NOT_FOUND", "Quiz tidak ditemukan.");
  return { body: { quiz: { ...quiz, is_owner: quiz.created_by === ctx.profile.id } } };
}

// ---------------------------------------------------------------------------
// POST /api/quizzes
// ---------------------------------------------------------------------------
export async function createQuiz(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "quiz-write", ctx.profile.id), { limit: 60, windowMs: 60_000 });
  const payload = parseQuizPayload(ctx.body, { allowEmptyQuestions: true });

  const inserted = await ctx.supabase.insert("quizzes", [
    {
      created_by: ctx.profile.id,
      title: payload.title,
      description: payload.description,
      instructions: payload.instructions,
      status: "draft",
    },
  ]);
  const quiz = inserted[0];

  if (payload.questions.length > 0) {
    const result = await ctx.supabase.rpc("save_quiz_content", {
      p_quiz_id: quiz.id,
      p_title: payload.title,
      p_description: payload.description,
      p_instructions: payload.instructions,
      p_questions: payload.questions,
    });
    if (result?.error) mapQuizRpcError(result);
  }

  const full = await loadQuizFull(ctx.supabase, quiz.id);
  return { status: 201, body: { quiz: { ...full, is_owner: true } } };
}

// ---------------------------------------------------------------------------
// PUT /api/quizzes/:id
// ---------------------------------------------------------------------------
export async function updateQuiz(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "quiz-write", ctx.profile.id), { limit: 60, windowMs: 60_000 });
  const existing = await ensureAdminOwnerQuiz(ctx, ctx.params.id);
  if (existing.status !== "draft") {
    throw new HttpError(409, "QUIZ_LOCKED", "Quiz yang sudah dipublikasikan tidak dapat diubah.");
  }
  const payload = parseQuizPayload(ctx.body, { allowEmptyQuestions: false });

  const result = await ctx.supabase.rpc("save_quiz_content", {
    p_quiz_id: existing.id,
    p_title: payload.title,
    p_description: payload.description,
    p_instructions: payload.instructions,
    p_questions: payload.questions,
  });
  if (result?.error) mapQuizRpcError(result);

  const full = await loadQuizFull(ctx.supabase, existing.id);
  return { body: { quiz: { ...full, is_owner: true } } };
}

// ---------------------------------------------------------------------------
// POST /api/quizzes/:id/publish
// ---------------------------------------------------------------------------
export async function publishQuiz(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "quiz-write", ctx.profile.id), { limit: 60, windowMs: 60_000 });
  const existing = await ensureAdminOwnerQuiz(ctx, ctx.params.id);
  if (existing.status === "published") {
    const full = await loadQuizFull(ctx.supabase, existing.id);
    return { body: { quiz: { ...full, is_owner: true } } };
  }
  if (existing.status !== "draft") {
    throw new HttpError(409, "QUIZ_LOCKED", "Quiz pada status ini tidak dapat dipublikasikan.");
  }

  const full = await loadQuizFull(ctx.supabase, existing.id);
  validatePublishable(full);

  const updated = await ctx.supabase.update(
    "quizzes",
    { id: eq(existing.id), status: eq("draft") },
    { status: "published", published_at: new Date().toISOString() }
  );
  if (updated.length === 0) {
    throw new HttpError(409, "QUIZ_LOCKED", "Status quiz berubah saat proses publikasi. Muat ulang halaman.");
  }

  const fresh = await loadQuizFull(ctx.supabase, existing.id);
  return { body: { quiz: { ...fresh, is_owner: true } } };
}

// ---------------------------------------------------------------------------
// DELETE /api/quizzes/:id
// ---------------------------------------------------------------------------
export async function deleteQuiz(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "quiz-write", ctx.profile.id), { limit: 60, windowMs: 60_000 });
  const existing = await ensureAdminOwnerQuiz(ctx, ctx.params.id);
  try {
    await ctx.supabase.remove("quizzes", { id: existing.id });
  } catch (err) {
    if (err instanceof DbError && err.code === "23503") {
      throw new HttpError(409, "QUIZ_IN_USE", "Quiz tidak dapat dihapus karena sudah memiliki sesi.");
    }
    throw err;
  }
  return { body: { ok: true, deleted_id: existing.id } };
}
