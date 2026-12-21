#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — real load & concurrency test
   Drives N virtual users (default 20) simultaneously through the real stack:
   sign in -> open session -> start attempt -> load questions -> batched
   autosave -> restore -> submit -> read own result. Every request is measured
   (no simulated numbers). Also runs concurrency race checks (parallel starts
   and parallel submits) and verifies DB consistency via the service role.

   Usage: npm run load-test          (reads .env)
   Env  : LOAD_TEST_USERS (default 20, min 1), LOAD_TEST_KEEP=1 to keep data,
          LOAD_TEST_THINK_MS (base think time between autosaves, default 120).
   Writes load-test-results.json at the project root.
   ========================================================================== */
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { cpus, platform, release, totalmem } from "node:os";
import {
  PROJECT_ROOT,
  loadEnv,
  requireEnv,
  trimUrl,
  sleep,
  httpJson,
  apiError,
  signInWithPassword,
  adminCreateUser,
  adminDeleteUser,
  serviceRest,
} from "./lib/common.mjs";

loadEnv();
const env = requireEnv([
  "BASE_URL",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
]);

const base = trimUrl(env.BASE_URL);
const sb = trimUrl(env.SUPABASE_URL);
const anonKey = env.SUPABASE_ANON_KEY;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;

const USERS = Math.max(1, Math.min(100, Number.parseInt(process.env.LOAD_TEST_USERS || "20", 10) || 20));
const QUESTION_COUNT = 10;
const OPTION_COUNT = 4;
const POINTS_PER_QUESTION = 10;
const MAX_SCORE = QUESTION_COUNT * POINTS_PER_QUESTION;
const BATCH_SIZE = 4;
const THINK_BASE_MS = Math.max(0, Number.parseInt(process.env.LOAD_TEST_THINK_MS || "120", 10) || 0);
const RACE_CONCURRENCY = 8;

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/* ------------------------------------------------------------------ helpers */
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;
const pct = (part, whole) => (whole ? round2((part / whole) * 100) : 0);

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function summarize(recs) {
  const count = recs.length;
  const errors = recs.filter((r) => !r.ok).length;
  const sorted = recs.map((r) => r.ms).sort((a, b) => a - b);
  const mean = count ? sorted.reduce((sum, v) => sum + v, 0) / count : 0;
  return {
    requests: count,
    errors,
    errorRatePct: pct(errors, count),
    minMs: round1(sorted[0] ?? 0),
    meanMs: round1(mean),
    p50Ms: round1(percentile(sorted, 50)),
    p95Ms: round1(percentile(sorted, 95)),
    p99Ms: round1(percentile(sorted, 99)),
    maxMs: round1(sorted[count - 1] ?? 0),
  };
}

function groupByEndpoint(recs) {
  const groups = new Map();
  for (const r of recs) {
    if (!groups.has(r.label)) groups.set(r.label, []);
    groups.get(r.label).push(r);
  }
  return Object.fromEntries([...groups.entries()].map(([label, list]) => [label, summarize(list)]));
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function makeGate() {
  let open;
  const p = new Promise((resolveOpen) => {
    open = resolveOpen;
  });
  return { p, open: () => open() };
}

function makeLatch(total) {
  let hits = 0;
  let releaseLatch;
  const p = new Promise((resolveLatch) => {
    releaseLatch = resolveLatch;
  });
  return {
    p,
    hit() {
      hits += 1;
      if (hits >= total) releaseLatch();
    },
  };
}

const adminApi = (method, path, body) => httpJson(`${base}${path}`, { method, token: adminToken, body });
const userApi = (token, method, path, body) => httpJson(`${base}${path}`, { method, token, body });

/* ------------------------------------------------------------------ shared state */
let adminToken = "";
let quizId = "";
let sessionId = "";
let raceSessionId = "";
let raceUserId = "";
let raceAttemptId = "";
let adminQuestions = [];
const createdUserIds = [];
const emails = [];
const passwords = [];
const expectations = [];

const records = [];
const raceRecords = [];
const attemptIds = [];
const metrics = { keyLeaks: 0, autosaveRequests: 0 };

async function timed(label, fn, sink = records) {
  const started = performance.now();
  let res;
  try {
    res = await fn();
  } catch (err) {
    res = { ok: false, status: 0, data: null, text: "", error: String(err?.message || err) };
  }
  const ms = Number.isFinite(res?.ms) ? res.ms : performance.now() - started;
  const ok = Boolean(res?.ok);
  sink.push({ label, ms, ok, status: res?.status ?? 0 });
  if (sink === raceRecords) metrics.raceRequests = (metrics.raceRequests || 0) + 1;
  return res;
}

/* ------------------------------------------------------------------ fixtures */
function buildQuestions() {
  return Array.from({ length: QUESTION_COUNT }, (_, qi) => {
    const a = qi + 2;
    const b = qi + 3;
    const answer = a + b;
    const correctIndex = qi % OPTION_COUNT;
    const options = [];
    let wrongStep = 0;
    for (let k = 0; k < OPTION_COUNT; k += 1) {
      if (k === correctIndex) {
        options.push({ text: `${a} + ${b} = ${answer}`, is_correct: true });
      } else {
        wrongStep += 1;
        const delta = wrongStep % 2 === 1 ? wrongStep : -wrongStep;
        options.push({ text: `${a} + ${b} = ${answer + delta}`, is_correct: false });
        if (answer + delta === answer) throw new Error("Fixture option collided with the correct answer.");
      }
    }
    return { prompt: `Pertanyaan ${qi + 1}: Berapa hasil dari ${a} + ${b}?`, points: POINTS_PER_QUESTION, options };
  });
}

async function createFixtures() {
  const quiz = await adminApi("POST", "/api/quizzes", {
    title: `[LOAD TEST ${runId}] Aritmetika Dasar`,
    description: "Fixture otomatis load test (dibersihkan setelah pengujian).",
    instructions: "Pilih satu jawaban yang paling tepat pada setiap pertanyaan.",
    questions: buildQuestions(),
  });
  if (quiz.status !== 201) throw new Error(`Gagal membuat quiz fixture: ${apiError(quiz)}`);
  quizId = quiz.data.quiz.id;

  const published = await adminApi("POST", `/api/quizzes/${quizId}/publish`);
  if (published.status !== 200) throw new Error(`Gagal mempublikasikan quiz fixture: ${apiError(published)}`);

  const detail = await adminApi("GET", `/api/quizzes/${quizId}`);
  if (detail.status !== 200) throw new Error(`Gagal membaca detail quiz fixture: ${apiError(detail)}`);
  adminQuestions = detail.data.quiz.questions || [];
  if (adminQuestions.length !== QUESTION_COUNT) {
    throw new Error(`Jumlah pertanyaan fixture tidak sesuai: ${adminQuestions.length}`);
  }
  for (const q of adminQuestions) {
    const correctId = q.correct_option_id || (q.options || []).find((o) => o.is_correct)?.id;
    if (!correctId) throw new Error("Fixture quiz tidak memuat kunci jawaban untuk admin.");
    q.correct_option_id = correctId;
  }

  const created = await adminApi("POST", "/api/sessions", {
    quiz_id: quizId,
    title: `[LOAD TEST ${runId}] Sesi utama`,
    mode: "manual",
    duration_minutes: 30,
    max_attempts: 1,
    result_release: "immediate",
  });
  if (created.status !== 201) throw new Error(`Gagal membuat sesi fixture: ${apiError(created)}`);
  sessionId = created.data.session.id;
  const opened = await adminApi("PATCH", `/api/sessions/${sessionId}/open`);
  if (opened.status !== 200) throw new Error(`Gagal membuka sesi fixture: ${apiError(opened)}`);
}

function expectedFor(i) {
  let score = 0;
  let correct = 0;
  adminQuestions.forEach((q, qi) => {
    if ((qi + i) % 3 !== 0) {
      correct += 1;
      score += q.points;
    }
  });
  return { score, max_score: MAX_SCORE, correct_count: correct, total_questions: QUESTION_COUNT };
}

/** Deterministic per-VU answer sheet: 2/3 correct, 1/3 wrong, covered in batches. */
function buildSelections(i) {
  return adminQuestions.map((q, qi) => {
    const optionIds = (q.options || []).map((o) => o.id);
    const isCorrect = (qi + i) % 3 !== 0;
    const optionId = isCorrect ? q.correct_option_id : optionIds.find((id) => id !== q.correct_option_id);
    if (!optionId) throw new Error("Gagal menentukan opsi jawaban fixture.");
    return { question_id: q.id, option_id: optionId };
  });
}

async function createUsers() {
  for (let i = 0; i < USERS; i += 1) {
    emails[i] = `qms.load.${runId}.${String(i + 1).padStart(2, "0")}@example.com`;
    passwords[i] = `Ld#${runId}Aa${i + 1}!`;
    expectations[i] = expectedFor(i);
  }
  let cursor = 0;
  const failures = [];
  async function worker() {
    while (cursor < USERS) {
      const i = cursor;
      cursor += 1;
      const created = await adminCreateUser(sb, serviceKey, {
        email: emails[i],
        password: passwords[i],
        fullName: `Load Tester ${i + 1}`,
        emailConfirm: true,
      });
      if (!created.ok || !created.user?.id) {
        failures.push(`user #${i + 1}: ${created.error || "tidak ada id"}`);
        continue;
      }
      createdUserIds[i] = created.user.id;
    }
  }
  await Promise.all(Array.from({ length: Math.min(8, USERS) }, () => worker()));
  if (failures.length) throw new Error(`Gagal membuat user uji: ${failures.slice(0, 3).join("; ")}`);
}

/* ------------------------------------------------------------------ virtual user */
async function runVU(i, gates) {
  const { signedInLatch, startGate, readyLatch, submitGate } = gates;
  const info = { index: i + 1, ok: false, error: "", attemptId: null };
  const exp = expectations[i];
  let latchedReady = false;
  const markReady = () => {
    if (!latchedReady) {
      latchedReady = true;
      readyLatch.hit();
    }
  };

  let token = "";
  const login = await timed("POST /auth/v1/token (sign in)", () =>
    signInWithPassword(sb, anonKey, emails[i], passwords[i])
  );
  if (login.ok && login.data?.access_token) token = login.data.access_token;
  else info.error = `sign-in: ${login.error || apiError(login)}`;
  signedInLatch.hit();

  await startGate.p;
  if (!token) {
    markReady();
    return info;
  }

  try {
    // 1. Start attempt (all VUs hit this together).
    const start = await timed("POST /api/attempts/start", () =>
      userApi(token, "POST", "/api/attempts/start", { session_id: sessionId })
    );
    if (start.status !== 201 || !start.data?.attempt_id) throw new Error(`start: ${apiError(start)}`);
    const attemptId = start.data.attempt_id;
    info.attemptId = attemptId;
    attemptIds.push(attemptId);

    // 2. Load attempt (questions without keys, empty answers).
    const load = await timed("GET /api/attempts/:id (load)", () => userApi(token, "GET", `/api/attempts/${attemptId}`));
    if (!load.ok) throw new Error(`load: ${apiError(load)}`);
    if (/correct_option_id|is_correct|question_answer_keys/.test(load.text || "")) metrics.keyLeaks += 1;
    const questions = load.data.questions || [];
    if (questions.length !== QUESTION_COUNT) {
      throw new Error(`load: jumlah pertanyaan ${questions.length}, seharusnya ${QUESTION_COUNT}`);
    }
    const selections = buildSelections(i);
    const questionIds = new Set(questions.map((q) => q.id));
    if (!selections.every((s) => questionIds.has(s.question_id))) throw new Error("load: id pertanyaan tidak cocok dengan fixture.");

    // 3. Autosave in small batches with think time (mimics the client debounce).
    const batches = chunk(selections, BATCH_SIZE);
    let savedTotal = 0;
    for (const batch of batches) {
      if (THINK_BASE_MS > 0) await sleep(THINK_BASE_MS + Math.floor(Math.random() * 180));
      const save = await timed("PUT /api/attempts/:id/answers (autosave)", () =>
        userApi(token, "PUT", `/api/attempts/${attemptId}/answers`, { answers: batch })
      );
      metrics.autosaveRequests += 1;
      if (save.status !== 200 || save.data?.saved_count !== batch.length) {
        throw new Error(`autosave: ${apiError(save)}`);
      }
      savedTotal += save.data.saved_count;
    }
    if (savedTotal !== QUESTION_COUNT) throw new Error(`autosave: total tersimpan ${savedTotal}`);

    // 4. Restore answers (simulates a refresh right before submit).
    const restore = await timed("GET /api/attempts/:id (restore)", () =>
      userApi(token, "GET", `/api/attempts/${attemptId}`)
    );
    if (!restore.ok) throw new Error(`restore: ${apiError(restore)}`);
    if (/correct_option_id|is_correct|question_answer_keys/.test(restore.text || "")) metrics.keyLeaks += 1;
    const restored = restore.data.answers || {};
    if (!selections.every((s) => restored[s.question_id] === s.option_id)) throw new Error("restore: jawaban tidak cocok.");

    // 5. Submit (all VUs that are ready submit together).
    markReady();
    await submitGate.p;
    const submit = await timed("POST /api/attempts/:id/submit", () =>
      userApi(token, "POST", `/api/attempts/${attemptId}/submit`)
    );
    if (submit.status !== 200 || submit.data?.ok !== true) throw new Error(`submit: ${apiError(submit)}`);
    if (submit.data.already_submitted !== false) throw new Error("submit: already_submitted tidak false pada submit pertama.");
    if (submit.data.released !== true) throw new Error("submit: hasil tidak dirilis (result_release immediate).");
    const res = submit.data.result || {};
    if (res.score !== exp.score || res.correct_count !== exp.correct_count || res.max_score !== exp.max_score) {
      throw new Error(`submit: skor ${res.score}/${res.max_score} (benar ${res.correct_count}) != harapan ${exp.score}/${exp.max_score} (benar ${exp.correct_count})`);
    }

    // 6. Read own result detail (must match and must not contain answer keys).
    const detail = await timed("GET /api/results/:id", () => userApi(token, "GET", `/api/results/${attemptId}`));
    if (!detail.ok) throw new Error(`result: ${apiError(detail)}`);
    if (/correct_option_id/.test(detail.text || "")) metrics.keyLeaks += 1;
    const detailResult = detail.data.result || {};
    if (detailResult.released !== true || detailResult.score !== exp.score || detailResult.correct_count !== exp.correct_count) {
      throw new Error("result: detail hasil tidak sesuai harapan.");
    }
    // 7. Opt-in safety check-in flow: consent + start, location ping, read own state, stop.
    // Stopping must clear coordinates on the server (verified in consistency checks).
    const shareStart = await timed("POST /api/safety/share/start", () =>
      userApi(token, "POST", "/api/safety/share/start", {
        consent: true,
        duration_minutes: 30,
        group_label: `Bus ${i + 1}`,
        latitude: Number((-6.2 + i * 0.0001).toFixed(6)),
        longitude: Number((106.8 + i * 0.0001).toFixed(6)),
        accuracy: 10,
      })
    );
    if (shareStart.status !== 201) throw new Error(`safety start: ${apiError(shareStart)}`);
    const sharePing = await timed("POST /api/safety/share/location", () =>
      userApi(token, "POST", "/api/safety/share/location", {
        latitude: Number((-6.2001 + i * 0.0001).toFixed(6)),
        longitude: Number((106.8001 + i * 0.0001).toFixed(6)),
        accuracy: 8,
      })
    );
    if (sharePing.status !== 200) throw new Error(`safety ping: ${apiError(sharePing)}`);
    const shareMe = await timed("GET /api/safety/me", () => userApi(token, "GET", "/api/safety/me"));
    if (shareMe.status !== 200 || shareMe.data?.share?.active !== true) throw new Error(`safety me: ${apiError(shareMe)}`);
    const shareStop = await timed("POST /api/safety/share/stop", () =>
      userApi(token, "POST", "/api/safety/share/stop", {})
    );
    if (shareStop.status !== 200 || shareStop.data?.ok !== true) throw new Error(`safety stop: ${apiError(shareStop)}`);

    info.ok = true;
  } catch (err) {
    info.error = err?.message || String(err);
  } finally {
    markReady();
  }
  return info;
}

/* ------------------------------------------------------------------ main load phase */
async function runMainLoad() {
  const signedInLatch = makeLatch(USERS);
  const readyLatch = makeLatch(USERS);
  const startGate = makeGate();
  const submitGate = makeGate();
  const gates = { signedInLatch, startGate, readyLatch, submitGate };

  const startedAt = performance.now();
  const tasks = Array.from({ length: USERS }, (_, i) => runVU(i, gates));

  await signedInLatch.p;
  await sleep(80);
  const phaseStart = performance.now();
  startGate.open();
  await readyLatch.p;
  await sleep(80);
  submitGate.open();

  const vuResults = await Promise.all(tasks);
  const phaseMs = performance.now() - phaseStart;
  const totalMs = performance.now() - startedAt;

  return {
    vuResults,
    phaseSeconds: round2(phaseMs / 1000),
    totalSeconds: round2(totalMs / 1000),
    apiRequests: records.filter((r) => r.label.startsWith("/api/") || r.label.startsWith("GET /api/") || r.label.startsWith("POST /api/") || r.label.startsWith("PUT /api/")).length,
  };
}

/* ------------------------------------------------------------------ consistency checks */
async function verifyConsistency(vuResults) {
  const checks = [];
  const add = (name, pass, detail = "") => checks.push({ name, pass: Boolean(pass), detail: String(detail) });

  const flowsOk = vuResults.filter((v) => v.ok).length;
  add("Semua virtual user menyelesaikan alur penuh (start → autosave → restore → submit → result)", flowsOk === USERS, `${flowsOk}/${USERS} berhasil; gagal: ${vuResults.filter((v) => !v.ok).map((v) => `#${v.index} ${v.error}`).join(" | ") || "-"}`);

  const uniqueAttemptIds = new Set(attemptIds);
  add("Tidak ada attempt ganda: setiap user mendapat tepat satu attempt unik", attemptIds.length === USERS && uniqueAttemptIds.size === USERS, `attempt=${attemptIds.length}, unik=${uniqueAttemptIds.size}`);

  const emptyAnswersOnLoad = vuResults.every((v) => v.ok);
  add("Autosave & restore terverifikasi per user (dicek di dalam alur VU)", emptyAnswersOnLoad, "");

  // Admin results API for this session.
  const listRes = await adminApi("GET", `/api/results?session_id=${sessionId}&limit=100`);
  const items = listRes.data?.items || [];
  add("GET /api/results (admin) memuat seluruh peserta sesi", listRes.status === 200 && items.length === USERS, `status=${listRes.status}, items=${items.length}`);

  const itemByUser = new Map(items.map((it) => [it.participant?.id, it]));
  const mismatches = [];
  const missing = [];
  const notSubmitted = [];
  const byUserSnapshot = new Map();
  for (const v of vuResults) {
    const userId = createdUserIds[v.index - 1];
    const exp = expectations[v.index - 1];
    byUserSnapshot.set(userId, v);
    const it = itemByUser.get(userId);
    if (!it) {
      missing.push(v.index);
      continue;
    }
    if (it.status !== "submitted") notSubmitted.push(`#${v.index}:${it.status}`);
    if (it.score !== exp.score || it.correct_count !== exp.correct_count || it.max_score !== exp.max_score || it.total_questions !== QUESTION_COUNT) {
      mismatches.push(`#${v.index}: got ${it.score}/${it.max_score} c=${it.correct_count}, want ${exp.score}/${exp.max_score} c=${exp.correct_count}`);
    }
  }
  add("Setiap user memiliki tepat satu baris hasil di sesi (tidak ada duplikat)", items.length === USERS && new Set(items.map((it) => it.participant?.id)).size === USERS, `baris=${items.length}, peserta unik=${new Set(items.map((it) => it.participant?.id)).size}`);
  add("Semua attempt berstatus submitted", missing.length === 0 && notSubmitted.length === 0, `hilang=${missing.join(",") || "-"} belum=${notSubmitted.join(",") || "-"}`);
  add("Skor & jumlah benar setiap peserta sesuai kunci (dinilai server)", mismatches.length === 0, mismatches.slice(0, 3).join(" | "));

  // Direct DB verification through service role (bypasses API projections).
  const attemptRowsRes = await serviceRest(sb, serviceKey, "GET", `quiz_attempts?select=id,user_id,status,score,correct_count,max_score,total_questions&session_id=eq.${sessionId}`);
  const attemptRows = Array.isArray(attemptRowsRes.data) ? attemptRowsRes.data : [];
  const expectedRows = vuResults.map((v) => {
    const exp = expectations[v.index - 1];
    const row = attemptRows.find((a) => a.id === v.attemptId);
    const okRow = row && row.status === "submitted" && row.score === exp.score && row.correct_count === exp.correct_count && row.user_id === createdUserIds[v.index - 1];
    return { userId: createdUserIds[v.index - 1], expected: exp, row, ok: Boolean(okRow) };
  });
  add("Verifikasi DB: jumlah baris quiz_attempts = jumlah user dan semuanya submitted", attemptRowsRes.ok && attemptRows.length === USERS && attemptRows.every((a) => a.status === "submitted"), `ok=${attemptRowsRes.ok}, baris=${attemptRows.length}, status=${[...new Set(attemptRows.map((a) => a.status))].join(",")}`);
  add("Verifikasi DB: skor, correct_count, dan kepemilikan attempt cocok untuk semua user", expectedRows.every((e) => e.ok), expectedRows.filter((e) => !e.ok).slice(0, 3).map((e) => JSON.stringify({ got: e.row && { s: e.row.score, c: e.row.correct_count, u: e.row.user_id }, want: e.expected })).join(" | "));

  // Answer rows: each attempt must have exactly QUESTION_COUNT rows.
  const dbAnswerCounts = [];
  for (const part of chunk(attemptIds, 30)) {
    if (!part.length) continue;
    const res = await serviceRest(sb, serviceKey, "GET", `answers?select=attempt_id&attempt_id=in.(${part.join(",")})`);
    if (!res.ok) {
      dbAnswerCounts.push({ ok: false, error: apiError(res) });
      continue;
    }
    const rows = Array.isArray(res.data) ? res.data : [];
    const counts = new Map();
    for (const r of rows) counts.set(r.attempt_id, (counts.get(r.attempt_id) || 0) + 1);
    dbAnswerCounts.push({ ok: true, rows: rows.length, perAttemptOk: part.every((id) => counts.get(id) === QUESTION_COUNT) });
  }
  const totalAnswerRows = dbAnswerCounts.reduce((sum, p) => sum + (p.rows || 0), 0);
  add("Verifikasi DB: setiap attempt memiliki tepat 10 baris jawaban", dbAnswerCounts.every((p) => p.ok && p.perAttemptOk) && totalAnswerRows === USERS * QUESTION_COUNT, `total=${totalAnswerRows}, target=${USERS * QUESTION_COUNT}`);

  add("Tidak ada kebocoran answer key pada respons user (attempt/restore/result)", metrics.keyLeaks === 0, `terdeteksi=${metrics.keyLeaks}`);

  // Safety: after every VU stopped sharing, admin overview + DB must hold no coordinates.
  const overviewRes = await adminApi("GET", "/api/safety/overview");
  const overviewItems = Array.isArray(overviewRes.data?.items) ? overviewRes.data.items : [];
  const overviewByUser = new Map(overviewItems.map((it) => [it.user_id, it]));
  const testUserIds = createdUserIds.slice(0, USERS);
  const overviewStoppedOk =
    overviewRes.status === 200 &&
    testUserIds.every((id) => {
      const it = overviewByUser.get(id);
      return it && it.share_active === false && it.share_state === "stopped" && it.last_lat === null && it.last_lng === null && it.location_updated_at === null;
    });
  add("GET /api/safety/overview (admin) pasca-stop: semua peserta uji tidak membagikan lokasi", overviewStoppedOk, `status=${overviewRes.status}, items=${overviewItems.length}`);

  const safetyRowsRes = testUserIds.length
    ? await serviceRest(sb, serviceKey, "GET", `safety_shares?select=user_id,last_lat,last_lng,accuracy_m,location_updated_at,share_stop_reason,share_stopped_at,consent_accepted&user_id=in.(${testUserIds.join(",")})`)
    : { ok: false, data: [] };
  const safetyRows = Array.isArray(safetyRowsRes.data) ? safetyRowsRes.data : [];
  const safetyClearedOk =
    safetyRowsRes.ok &&
    safetyRows.length === USERS &&
    safetyRows.every((r) => r.last_lat === null && r.last_lng === null && r.accuracy_m === null && r.location_updated_at === null && r.share_stop_reason === "user" && r.share_stopped_at && r.consent_accepted === true);
  add("Verifikasi DB: koordinat & akurasi safety_shares NULL setelah stop, consent tercatat", safetyClearedOk, `baris=${safetyRows.length}/${USERS}, ok=${safetyRowsRes.ok}`);

  return { checks, dbAnswerRows: totalAnswerRows, vuResults };
}

/* ------------------------------------------------------------------ races */
async function runRaces() {
  const raceEmail = `qms.load.${runId}.race@example.com`;
  const racePassword = `Ld#${runId}Race!`;
  const created = await adminCreateUser(sb, serviceKey, { email: raceEmail, password: racePassword, fullName: "Load Race Tester", emailConfirm: true });
  if (!created.ok) throw new Error(`Gagal membuat race user: ${created.error}`);
  raceUserId = created.user.id;
  createdUserIds.push(raceUserId);

  const login = await signInWithPassword(sb, anonKey, raceEmail, racePassword);
  if (!login.ok) throw new Error(`Login race user gagal: ${login.error || apiError(login)}`);
  const token = login.data.access_token;

  const createdSession = await adminApi("POST", "/api/sessions", {
    quiz_id: quizId,
    title: `[LOAD TEST ${runId}] Race session`,
    mode: "manual",
    duration_minutes: 30,
    max_attempts: 1,
    result_release: "immediate",
  });
  if (createdSession.status !== 201) throw new Error(`Gagal membuat race session: ${apiError(createdSession)}`);
  raceSessionId = createdSession.data.session.id;
  const opened = await adminApi("PATCH", `/api/sessions/${raceSessionId}/open`);
  if (opened.status !== 200) throw new Error(`Gagal membuka race session: ${apiError(opened)}`);

  /* ---- Race 1: K parallel starts for the same user/session ---- */
  const startLabel = "race: POST /api/attempts/start";
  const gate1 = makeGate();
  const startTasks = Array.from({ length: RACE_CONCURRENCY }, async () => {
    await gate1.p;
    return timed(startLabel, () => userApi(token, "POST", "/api/attempts/start", { session_id: raceSessionId }), raceRecords);
  });
  gate1.open();
  const startResults = await Promise.all(startTasks);
  const startStatuses = startResults.map((r) => r.status);
  const startIds = startResults.map((r) => r.data?.attempt_id).filter(Boolean);
  const uniqueStartIds = [...new Set(startIds)];
  const createdCount = startStatuses.filter((s) => s === 201).length;
  const resumedCount = startStatuses.filter((s) => s === 200).length;
  const dbStartRes = await serviceRest(sb, serviceKey, "GET", `quiz_attempts?select=id,status&session_id=eq.${raceSessionId}`);
  const dbStartRows = Array.isArray(dbStartRes.data) ? dbStartRes.data : [];
  const startPass = createdCount === 1 && resumedCount === RACE_CONCURRENCY - 1 && uniqueStartIds.length === 1 && dbStartRows.length === 1;
  const startRace = {
    concurrency: RACE_CONCURRENCY,
    statuses: startStatuses,
    createdCount,
    resumedCount,
    uniqueAttemptIds: uniqueStartIds.length,
    dbAttemptRows: dbStartRows.length,
    responsesIdentical: startResults.every((r) => r.data?.attempt_id === uniqueStartIds[0] || !r.ok),
    latencyMs: summarize(raceRecords.filter((r) => r.label === startLabel)),
    pass: startPass,
  };
  if (!uniqueStartIds.length) return { raceUserEmail: raceEmail, startRace, submitRace: { ran: false, pass: false, note: "Tidak ada attempt dari start race." }, postSubmitAutosave: { ran: false, pass: false }, pass: false };

  raceAttemptId = uniqueStartIds[0];

  /* ---- Race 2: K parallel submits after autosave ---- */
  // Answers for VU pattern index 1: first two questions are answered correctly.
  const raceSelections = buildSelections(1).slice(0, 2);
  const expectedRaceScore = raceSelections.length * POINTS_PER_QUESTION;
  const raceSave = await timed("race: PUT /api/attempts/:id/answers", () => userApi(token, "PUT", `/api/attempts/${raceAttemptId}/answers`, { answers: raceSelections }), raceRecords);
  const savedOk = raceSave.status === 200 && raceSave.data?.saved_count === raceSelections.length;

  const submitLabel = "race: POST /api/attempts/:id/submit";
  const gate2 = makeGate();
  const submitTasks = Array.from({ length: RACE_CONCURRENCY }, async () => {
    await gate2.p;
    return timed(submitLabel, () => userApi(token, "POST", `/api/attempts/${raceAttemptId}/submit`), raceRecords);
  });
  gate2.open();
  const submitResults = await Promise.all(submitTasks);
  const submitStatuses = submitResults.map((r) => r.status);
  const allSubmitOk = submitStatuses.every((s) => s === 200) && submitResults.every((r) => r.data?.ok === true);
  const firstSubmits = submitResults.filter((r) => r.data?.already_submitted === false).length;
  const alreadySubmits = submitResults.filter((r) => r.data?.already_submitted === true).length;
  const scores = submitResults.map((r) => r.data?.result?.score).filter((s) => s !== undefined && s !== null);
  const scoresConsistent = scores.length === RACE_CONCURRENCY && scores.every((s) => s === expectedRaceScore);

  const dbAfterSubmitRes = await serviceRest(sb, serviceKey, "GET", `quiz_attempts?id=eq.${raceAttemptId}&select=id,status,score,correct_count,max_score,submitted_at,attempt_number&session_id=eq.${raceSessionId}`);
  const dbAfterSubmit = Array.isArray(dbAfterSubmitRes.data) ? dbAfterSubmitRes.data : [];
  const dbRow = dbAfterSubmit[0];
  const dbSubmittedOk = dbAfterSubmitRes.ok && dbAfterSubmit.length === 1 && dbRow?.status === "submitted" && dbRow?.score === expectedRaceScore && dbRow?.correct_count === raceSelections.length && dbRow?.max_score === MAX_SCORE;

  const submitRace = {
    concurrency: RACE_CONCURRENCY,
    autosaveOk: savedOk,
    statuses: submitStatuses,
    allOk: allSubmitOk,
    firstSubmitCount: firstSubmits,
    alreadySubmittedCount: alreadySubmits,
    expectedScore: expectedRaceScore,
    observedScores: scores,
    dbAttemptRow: dbRow ? { status: dbRow.status, score: dbRow.score, correct_count: dbRow.correct_count, submitted_at: dbRow.submitted_at } : null,
    latencyMs: summarize(raceRecords.filter((r) => r.label === submitLabel)),
    pass: savedOk && allSubmitOk && firstSubmits === 1 && alreadySubmits === RACE_CONCURRENCY - 1 && scoresConsistent && dbSubmittedOk,
  };

  /* ---- Race 3: autosave after submit must be rejected and not alter answers ---- */
  const wrongAfter = buildSelections(2).find((s) => s.option_id !== raceSelections.find((x) => x.question_id === s.question_id)?.option_id);
  const postSave = await timed("race: PUT answers after submit", () => userApi(token, "PUT", `/api/attempts/${raceAttemptId}/answers`, { answers: [wrongAfter] }), raceRecords);
  const dbAnswersRes = await serviceRest(sb, serviceKey, "GET", `answers?attempt_id=eq.${raceAttemptId}&select=question_id,selected_option_id`);
  const dbAnswers = Array.isArray(dbAnswersRes.data) ? dbAnswersRes.data : [];
  const answersUnchanged = dbAnswers.length === raceSelections.length && raceSelections.every((s) => dbAnswers.some((a) => a.question_id === s.question_id && a.selected_option_id === s.option_id));
  const postSubmitAutosave = {
    status: postSave.status,
    errorCode: postSave.data?.error?.code || "",
    answersUnchanged,
    pass: postSave.status === 409 && postSave.data?.error?.code === "ALREADY_SUBMITTED" && answersUnchanged,
  };

  return {
    raceUserEmail: raceEmail,
    startRace,
    submitRace,
    postSubmitAutosave,
    pass: Boolean(startRace.pass && submitRace.pass && postSubmitAutosave.pass),
  };
}

/* ------------------------------------------------------------------ cleanup */
async function cleanup() {
  if (process.env.LOAD_TEST_KEEP === "1") {
    console.log("[INFO] LOAD_TEST_KEEP=1 — data uji, user, dan fixture dibiarkan di database.");
    return;
  }
  const problems = [];
  const attemptIdsToDelete = new Set(raceAttemptId ? [raceAttemptId] : []);
  try {
    const sessionIds = [sessionId, raceSessionId].filter(Boolean);
    if (sessionIds.length) {
      const res = await serviceRest(sb, serviceKey, "GET", `quiz_attempts?select=id&session_id=in.(${sessionIds.join(",")})`);
      if (res.ok && Array.isArray(res.data)) res.data.forEach((a) => attemptIdsToDelete.add(a.id));
      else if (!res.ok) problems.push(`baca attempt: ${apiError(res)}`);
    }
    if (attemptIdsToDelete.size) {
      const delAns = await serviceRest(sb, serviceKey, "DELETE", `answers?attempt_id=in.(${[...attemptIdsToDelete].join(",")})`);
      if (!delAns.ok) problems.push(`hapus answers: ${apiError(delAns)}`);
    }
    if (sessionIds.length) {
      const delAtt = await serviceRest(sb, serviceKey, "DELETE", `quiz_attempts?session_id=in.(${sessionIds.join(",")})`);
      if (!delAtt.ok) problems.push(`hapus quiz_attempts: ${apiError(delAtt)}`);
      const delSes = await serviceRest(sb, serviceKey, "DELETE", `quiz_sessions?id=in.(${sessionIds.join(",")})`);
      if (!delSes.ok) problems.push(`hapus quiz_sessions: ${apiError(delSes)}`);
    }
    if (quizId) {
      const delQuiz = await serviceRest(sb, serviceKey, "DELETE", `quizzes?id=eq.${quizId}`);
      if (!delQuiz.ok) problems.push(`hapus quiz: ${apiError(delQuiz)}`);
    }
  } catch (err) {
    problems.push(err?.message || String(err));
  }
  const users = [...new Set(createdUserIds.filter(Boolean))];
  const results = await Promise.allSettled(users.map((id) => adminDeleteUser(sb, serviceKey, id)));
  results.forEach((r, idx) => {
    if (r.status === "rejected" || (r.status === "fulfilled" && !r.value?.ok)) {
      problems.push(`hapus user ${users[idx]}: ${r.status === "rejected" ? r.reason : apiError(r.value)}`);
    }
  });
  if (problems.length) console.warn(`[WARN] Cleanup data uji tidak sepenuhnya berhasil:\n  - ${problems.join("\n  - ")}`);
  else console.log(`[OK]   Cleanup selesai: ${users.length} user uji, ${attemptIdsToDelete.size} attempt, ${[sessionId, raceSessionId].filter(Boolean).length} sesi, dan 1 quiz fixture dihapus.`);
}

/* ------------------------------------------------------------------ reporting */
function printStatsTable(byEndpoint) {
  const rows = Object.entries(byEndpoint).map(([label, s]) => ({ label, ...s }));
  const width = Math.max(8, ...rows.map((r) => r.label.length));
  console.log(`${"Endpoint".padEnd(width)}  Req  Err  Err%     p50     p95     p99     Max    Mean`);
  for (const r of rows) {
    console.log(
      `${r.label.padEnd(width)}  ${String(r.requests).padStart(3)}  ${String(r.errors).padStart(3)}  ${r.errorRatePct.toFixed(2).padStart(5)}  ${String(r.p50Ms).padStart(6)}  ${String(r.p95Ms).padStart(6)}  ${String(r.p99Ms).padStart(6)}  ${String(r.maxMs).padStart(6)}  ${String(r.meanMs).padStart(6)}`
    );
  }
}

function printChecks(title, checks) {
  console.log(`\n${title}`);
  for (const c of checks) console.log(`  [${c.pass ? "PASS" : "FAIL"}] ${c.name}${c.pass || !c.detail ? "" : ` — ${c.detail}`}`);
}

/* ------------------------------------------------------------------ main */
let fatal = null;
let report = null;

async function main() {
  console.log(`[INFO] RecliumQuiz load test — target ${base}`);
  console.log(`[INFO] Konfigurasi: ${USERS} virtual user, ${QUESTION_COUNT} pertanyaan × ${OPTION_COUNT} opsi (${MAX_SCORE} poin), autosave per batch ${BATCH_SIZE}, race concurrency ${RACE_CONCURRENCY}`);
  const adminLogin = await signInWithPassword(sb, anonKey, env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
  if (!adminLogin.ok) throw new Error(`Login admin gagal: ${adminLogin.error || apiError(adminLogin)}. Jalankan "npm run bootstrap-admin" bila perlu.`);
  adminToken = adminLogin.data.access_token;

  console.log("[INFO] Menyiapkan quiz, sesi, dan user uji...");
  await createFixtures();
  await createUsers();
  console.log(`[INFO] Fixture siap: quiz=${quizId}, sesi=${sessionId}, ${USERS} user terdaftar.`);

  /* ---------- Phase 1: main concurrent load ---------- */
  console.log(`\n[INFO] Menjalankan ${USERS} virtual user secara bersamaan...`);
  const mainLoad = await runMainLoad();
  const vuResults = mainLoad.vuResults;
  const overall = summarize(records);
  const apiOnly = summarize(records.filter((r) => !r.label.startsWith("POST /auth/")));
  const byEndpoint = groupByEndpoint(records);
  const flowsOk = vuResults.filter((v) => v.ok).length;
  const submitsOk = vuResults.filter((v) => v.ok).length;
  const autosaveRequests = records.filter((r) => r.label.includes("(autosave)")).length;

  console.log(`[INFO] Fase beban selesai dalam ${mainLoad.phaseSeconds} dtk (total dengan login ${mainLoad.totalSeconds} dtk).`);
  console.log("\nRingkasan latensi (ms, diukur di klien — nearest-rank percentile):");
  printStatsTable(byEndpoint);
  console.log(`\nTotal request terukur: ${overall.requests} | error: ${overall.errors} (${overall.errorRatePct}%) | p50 ${overall.p50Ms} ms | p95 ${overall.p95Ms} ms | p99 ${overall.p99Ms} ms | max ${overall.maxMs} ms`);
  console.log(`Hanya /api/*: ${apiOnly.requests} request | error: ${apiOnly.errors} (${apiOnly.errorRatePct}%) | p50 ${apiOnly.p50Ms} ms | p95 ${apiOnly.p95Ms} ms | p99 ${apiOnly.p99Ms} ms | max ${apiOnly.maxMs} ms`);

  const failedFlows = vuResults.filter((v) => !v.ok);
  if (failedFlows.length) {
    console.log(`\n[WARN] ${failedFlows.length} virtual user gagal:`);
    for (const f of failedFlows.slice(0, 10)) console.log(`  - VU #${f.index}: ${f.error}`);
  }

  /* ---------- Phase 2: consistency ---------- */
  const consistency = await verifyConsistency(vuResults);
  printChecks("Verifikasi konsistensi & penilaian server:", consistency.checks);

  /* ---------- Phase 3: races ---------- */
  console.log("\n[INFO] Menjalankan uji race condition (start & submit paralel)...");
  const races = await runRaces();
  printChecks("Uji race condition:", [
    { name: `Start paralel ×${RACE_CONCURRENCY} untuk user & sesi yang sama hanya menghasilkan 1 attempt`, pass: races.startRace.pass, detail: `status=${races.startRace.statuses.join(",")}; created=${races.startRace.createdCount}, resumed=${races.startRace.resumedCount}, id unik=${races.startRace.uniqueAttemptIds}, baris DB=${races.startRace.dbAttemptRows}` },
    { name: `Submit paralel ×${RACE_CONCURRENCY} hanya diproses sekali dengan skor konsisten`, pass: races.submitRace.pass, detail: races.submitRace.ran === false ? races.submitRace.note : `status=${(races.submitRace.statuses || []).join(",")}; first=${races.submitRace.firstSubmitCount}, already=${races.submitRace.alreadySubmittedCount}, skor=${(races.submitRace.observedScores || []).join(",")} (harapan ${races.submitRace.expectedScore}); DB=${JSON.stringify(races.submitRace.dbAttemptRow)}` },
    { name: "Autosave setelah submit ditolak (409 ALREADY_SUBMITTED) dan jawaban tidak berubah", pass: races.postSubmitAutosave.pass, detail: `status=${races.postSubmitAutosave.status || "-"}, code=${races.postSubmitAutosave.errorCode || "-"}, unchanged=${races.postSubmitAutosave.answersUnchanged}` },
  ]);
  if (races.startRace.latencyMs) console.log(`  Latensi race start  (n=${races.startRace.latencyMs.requests}): p50 ${races.startRace.latencyMs.p50Ms} ms, p95 ${races.startRace.latencyMs.p95Ms} ms, max ${races.startRace.latencyMs.maxMs} ms`);
  if (races.submitRace.latencyMs) console.log(`  Latensi race submit (n=${races.submitRace.latencyMs.requests}): p50 ${races.submitRace.latencyMs.p50Ms} ms, p95 ${races.submitRace.latencyMs.p95Ms} ms, max ${races.submitRace.latencyMs.maxMs} ms`);

  /* ---------- Report ---------- */
  const consistencyPass = consistency.checks.every((c) => c.pass);
  const passed = flowsOk === USERS && overall.errors === 0 && consistencyPass && races.pass;
  const cpuList = cpus();
  report = {
    generatedAt: new Date().toISOString(),
    target: base,
    environment: {
      node: process.version,
      platform: platform(),
      osRelease: release(),
      cpuModel: cpuList[0]?.model || "unknown",
      cpuCount: cpuList.length,
      totalMemoryMB: Math.round(totalmem() / (1024 * 1024)),
    },
    config: {
      virtualUsers: USERS,
      questionsPerQuiz: QUESTION_COUNT,
      optionsPerQuestion: OPTION_COUNT,
      pointsPerQuestion: POINTS_PER_QUESTION,
      maxScore: MAX_SCORE,
      autosaveBatchSize: BATCH_SIZE,
      autosaveBatchesPerUser: Math.ceil(QUESTION_COUNT / BATCH_SIZE),
      thinkTimeBaseMs: THINK_BASE_MS,
      raceConcurrency: RACE_CONCURRENCY,
    },
    durationSeconds: { loadPhase: mainLoad.phaseSeconds, includingSignIn: mainLoad.totalSeconds },
    load: {
      virtualUsers: USERS,
      signedIn: byEndpoint["POST /auth/v1/token (sign in)"]?.requests - byEndpoint["POST /auth/v1/token (sign in)"]?.errors || 0,
      flowsSucceeded: flowsOk,
      flowSuccessRatePct: pct(flowsOk, USERS),
      attemptsStarted: attemptIds.length,
      uniqueAttempts: new Set(attemptIds).size,
      submitsSucceeded: submitsOk,
      submissionSuccessRatePct: pct(submitsOk, USERS),
      autosaveRequests,
      totalRequests: overall.requests,
      failedRequests: overall.errors,
      throughPutRequestsPerSecondAll: round2(overall.requests / mainLoad.totalSeconds),
      throughPutRequestsPerSecondLoadPhase: round2(overall.requests / mainLoad.phaseSeconds),
      keyLeaks: metrics.keyLeaks,
    },
    latencyMs: {
      percentileMethod: "nearest-rank",
      overall,
      apiOnly,
      byEndpoint,
    },
    consistency: consistency.checks,
    races,
    vuFailures: failedFlows.map((f) => ({ index: f.index, error: f.error })),
    passed,
  };

  const outPath = resolve(PROJECT_ROOT, "load-test-results.json");
  writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(`\n[OK]   Hasil pengujian ditulis ke ${outPath}`);
}

try {
  await main();
} catch (err) {
  fatal = err;
  console.error(`\n[FATAL] ${err?.stack || err?.message || err}`);
} finally {
  try {
    await cleanup();
  } catch (err) {
    console.warn(`[WARN] Cleanup error: ${err?.message || err}`);
  }
}

console.log("\n=============================================");
if (fatal) {
  console.log("LOAD TEST GAGAL (error fatal) — lihat pesan [FATAL] di atas.");
  console.log("=============================================");
  process.exit(1);
}
console.log(`LOAD TEST ${report?.passed ? "LULUS" : "TIDAK LULUS"} — ${report?.load.flowsSucceeded}/${USERS} alur user berhasil, error request ${report?.load.failedRequests}/${report?.load.totalRequests}, race ${report?.races.pass ? "lulus" : "gagal"}, konsistensi ${report?.consistency.every((c) => c.pass) ? "lulus" : "gagal"}.`);
console.log("=============================================");
process.exit(report?.passed ? 0 : 1);
