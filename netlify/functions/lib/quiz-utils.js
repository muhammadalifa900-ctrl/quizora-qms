import { HttpError } from "./http.js";
import { invalid, intInRange, requiredString, oneOf, requiredUuid, isoDateTime } from "./validation.js";

export function isUuidLike(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Validates and normalizes the nested quiz payload used by create/update.
 * Accepts snake_case (API contract) for correctness flags.
 */
export function parseQuizPayload(body, { allowEmptyQuestions = false } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Payload quiz tidak valid.");
  }
  const title = requiredString(body.title, "Judul quiz", { min: 1, max: 200 });
  const description = typeof body.description === "string" ? body.description.trim().slice(0, 5000) : "";
  const instructions = typeof body.instructions === "string" ? body.instructions.trim().slice(0, 10000) : "";

  if (body.questions !== undefined && !Array.isArray(body.questions)) {
    throw invalid("Daftar pertanyaan harus berupa array.");
  }
  const rawQuestions = body.questions || [];
  if (rawQuestions.length === 0 && !allowEmptyQuestions) {
    throw invalid("Quiz harus memiliki minimal 1 pertanyaan.");
  }
  if (rawQuestions.length > 200) throw invalid("Maksimal 200 pertanyaan per quiz.");

  const questions = rawQuestions.map((q, qi) => {
    const label = `Pertanyaan ${qi + 1}`;
    if (!q || typeof q !== "object" || Array.isArray(q)) throw invalid(`${label} tidak valid.`);
    const prompt = requiredString(q.prompt, `Teks ${label.toLowerCase()}`, { min: 1, max: 5000 });
    const points = intInRange(q.points, `Poin ${label.toLowerCase()}`, { min: 1, max: 1000, fallback: 1 });

    if (!Array.isArray(q.options)) throw invalid(`${label} harus memiliki pilihan jawaban.`);
    if (q.options.length < 2 || q.options.length > 10) {
      throw invalid(`${label} harus memiliki 2 sampai 10 pilihan jawaban.`);
    }

    let correctCount = 0;
    const options = q.options.map((o, oi) => {
      if (!o || typeof o !== "object" || Array.isArray(o)) {
        throw invalid(`Pilihan ${oi + 1} pada ${label.toLowerCase()} tidak valid.`);
      }
      const text = requiredString(o.text, `Teks pilihan ${oi + 1} pada ${label.toLowerCase()}`, { min: 1, max: 2000 });
      const isCorrect = o.is_correct === true;
      if (isCorrect) correctCount += 1;
      return { text, is_correct: isCorrect };
    });

    if (correctCount !== 1) {
      throw invalid(`${label} harus memiliki tepat satu jawaban benar.`);
    }
    return { prompt, points, options };
  });

  return { title, description, instructions, questions };
}

export function parseSessionPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw invalid("Payload sesi tidak valid.");
  }
  const quizId = requiredUuid(body.quiz_id, "Quiz");
  const mode = oneOf(body.mode, "Mode sesi", ["manual", "scheduled"], "manual");
  const maxAttempts = intInRange(body.max_attempts, "Maksimal percobaan", { min: 1, max: 10, fallback: 1 });
  const resultRelease = oneOf(body.result_release, "Kebijakan hasil", ["immediate", "after_close", "hidden"], "immediate");
  const titleRaw = typeof body.title === "string" ? body.title.trim() : "";

  const payload = {
    quiz_id: quizId,
    mode,
    title: titleRaw.slice(0, 200),
    max_attempts: maxAttempts,
    result_release: resultRelease,
    scheduled_start_at: null,
    scheduled_end_at: null,
    duration_minutes: null,
  };

  if (mode === "scheduled") {
    const start = isoDateTime(body.scheduled_start_at, "Waktu mulai");
    const end = isoDateTime(body.scheduled_end_at, "Waktu selesai");
    if (new Date(end).getTime() <= new Date(start).getTime()) {
      throw invalid("Waktu selesai harus setelah waktu mulai.");
    }
    if (new Date(end).getTime() <= Date.now()) {
      throw invalid("Waktu selesai harus di masa depan.");
    }
    payload.scheduled_start_at = start;
    payload.scheduled_end_at = end;
  } else if (body.duration_minutes !== undefined && body.duration_minutes !== null && body.duration_minutes !== "") {
    payload.duration_minutes = intInRange(body.duration_minutes, "Durasi (menit)", { min: 1, max: 1440 });
  }

  return payload;
}

/** Builds the immutable snapshot stored on a quiz_session. */
export function buildSessionSnapshot(quiz) {
  const questions = quiz.questions
    .slice()
    .sort((a, b) => a.position - b.position || String(a.id).localeCompare(String(b.id)))
    .map((q, idx) => ({
      id: q.id,
      prompt: q.prompt,
      points: q.points,
      position: idx,
      correct_option_id: q.correct_option_id,
      options: q.options
        .slice()
        .sort((a, b) => a.position - b.position || String(a.id).localeCompare(String(b.id)))
        .map((o) => ({ id: o.id, text: o.text, position: o.position })),
    }));

  const totalPoints = questions.reduce((sum, q) => sum + q.points, 0);
  return {
    schema: 1,
    quiz_id: quiz.id,
    title: quiz.title,
    description: quiz.description,
    instructions: quiz.instructions,
    total_points: totalPoints,
    question_count: questions.length,
    captured_at: new Date().toISOString(),
    questions,
  };
}

/** Public (participant-safe) view of a snapshot: never includes answer keys. */
export function publicSnapshot(snapshot) {
  const questions = (snapshot.questions || []).map((q) => ({
    id: q.id,
    prompt: q.prompt,
    points: q.points,
    position: q.position,
    options: (q.options || []).map((o) => ({ id: o.id, text: o.text, position: o.position })),
  }));
  return {
    quiz_id: snapshot.quiz_id,
    title: snapshot.title,
    description: snapshot.description || "",
    instructions: snapshot.instructions || "",
    total_points: snapshot.total_points,
    question_count: snapshot.question_count ?? questions.length,
    questions,
  };
}

export function toTimestampMs(value) {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

export function isResultReleased(session, attempt) {
  if (!attempt || attempt.status !== "submitted") return false;
  if (!session) return false;
  if (session.result_release === "immediate") return true;
  if (session.result_release === "after_close") return session.status === "closed";
  return false;
}

export function unreleasedMessage(session) {
  if (!session) return "Hasil belum tersedia.";
  if (session.result_release === "hidden") return "Hasil hanya dapat dilihat oleh administrator.";
  return "Hasil dapat dilihat setelah sesi ditutup.";
}

export function assertAdmin(profile) {
  if (!profile || profile.role !== "admin") {
    throw new HttpError(403, "FORBIDDEN", "Akses ditolak. Fitur ini hanya untuk administrator.");
  }
}

export function assertOwner(ownerId, profile) {
  if (!profile || profile.role !== "admin" || ownerId !== profile.id) {
    throw new HttpError(403, "FORBIDDEN", "Anda tidak memiliki izin untuk mengubah data ini.");
  }
}

export function assertTrue(condition, code, message, status = 422) {
  if (!condition) throw new HttpError(status, code, message);
}

// Re-export for handler convenience.
export { HttpError, isoDateTime, oneOf, requiredUuid };
