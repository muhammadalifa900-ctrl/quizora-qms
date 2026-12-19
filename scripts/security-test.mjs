#!/usr/bin/env node
/* ==========================================================================
   Quizora — security test suite (real requests against a running stack)
   Covers: auth, RBAC, IDOR/ownership, mass assignment, RLS direct access,
   answer-key secrecy, server-side grading, post-submit immutability,
   closed/cancelled session rejection and rate limiting (DB-backed).
   Usage: npm run security-test   (reads .env; BASE_URL must point to the app)
   ========================================================================== */
import {
  loadEnv,
  requireEnv,
  trimUrl,
  httpJson,
  apiError,
  signInWithPassword,
  adminEnsureUser,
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

const checks = [];
function check(name, pass, detail = "") {
  const ok = Boolean(pass);
  checks.push({ name, pass: ok, detail });
  console.log(`${ok ? "[PASS]" : "[FAIL]"} ${name}${!ok && detail ? ` -- ${detail}` : ""}`);
}
function section(title) {
  console.log(`\n== ${title} ==`);
}
function r(res) {
  return res?.data || {};
}
function code(res) {
  return res?.data?.error?.code || "";
}
function info(res) {
  return `status=${res?.status} body=${String(res?.text || "").slice(0, 160)}`;
}

const api = (token, method, path, body) => httpJson(`${base}${path}`, { method, token, body });
const sbAs = (token, method, pathAndQuery, body, extraHeaders = {}) =>
  httpJson(`${sb}/rest/v1/${pathAndQuery}`, { method, token, apikey: anonKey, body, headers: extraHeaders });

const runId = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const userAEmail = `qms.sec.a.${runId}@example.com`;
const userBEmail = `qms.sec.b.${runId}@example.com`;
const testPassword = `Sec#${runId}Aa1!`;
const RANDOM_UUID = "11111111-1111-4111-8111-111111111111";

let adminToken = "";
let tokenA = "";
let tokenB = "";
let userAId = "";
let userBId = "";
let registeredUserId = "";
let quizId = "";
let draftQuizId = "";
const sessionIds = [];
let s1Id = "";
let s2Id = "";
let s3Id = "";
let completed = false;

async function main() {
  // ------------------------------------------------------------------ Setup
  const adminLogin = await signInWithPassword(sb, anonKey, env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
  if (!adminLogin.ok) throw new Error(`Admin sign-in failed: ${adminLogin.error}. Run "npm run bootstrap-admin" first.`);
  adminToken = adminLogin.data.access_token;

  const ensureA = await adminEnsureUser(sb, serviceKey, { email: userAEmail, password: testPassword, fullName: "Security User A" });
  if (!ensureA.ok) throw new Error(`Could not create test user A: ${ensureA.error}`);
  userAId = ensureA.user.id;
  const ensureB = await adminEnsureUser(sb, serviceKey, { email: userBEmail, password: testPassword, fullName: "Security User B" });
  if (!ensureB.ok) throw new Error(`Could not create test user B: ${ensureB.error}`);
  userBId = ensureB.user.id;

  const loginA = await signInWithPassword(sb, anonKey, userAEmail, testPassword);
  const loginB = await signInWithPassword(sb, anonKey, userBEmail, testPassword);
  if (!loginA.ok || !loginB.ok) throw new Error("Test users could not sign in.");
  tokenA = loginA.data.access_token;
  tokenB = loginB.data.access_token;

  // Admin creates the fixture quiz + sessions through the real API.
  const quizPayload = {
    title: `[SECURITY TEST ${runId}] Quiz Uji Keamanan`,
    description: "Fixture otomatis security test.",
    instructions: "Pilih satu jawaban yang benar.",
    questions: [
      {
        prompt: "Uji 1: berapa hasil 2 + 2?",
        points: 10,
        options: [
          { text: "3", is_correct: false },
          { text: "4", is_correct: true },
          { text: "5", is_correct: false },
          { text: "6", is_correct: false },
        ],
      },
      {
        prompt: "Uji 2: ibu kota Indonesia?",
        points: 10,
        options: [
          { text: "Bandung", is_correct: false },
          { text: "Surabaya", is_correct: false },
          { text: "Jakarta", is_correct: true },
          { text: "Medan", is_correct: false },
        ],
      },
      {
        prompt: "Uji 3: warna langit cerah?",
        points: 10,
        options: [
          { text: "Biru", is_correct: true },
          { text: "Merah", is_correct: false },
          { text: "Hijau", is_correct: false },
          { text: "Kuning", is_correct: false },
        ],
      },
    ],
  };
  const createdQuiz = await api(adminToken, "POST", "/api/quizzes", quizPayload);
  if (createdQuiz.status !== 201) throw new Error(`Fixture quiz creation failed: ${apiError(createdQuiz)}`);
  quizId = r(createdQuiz).quiz.id;
  const published = await api(adminToken, "POST", `/api/quizzes/${quizId}/publish`);
  if (published.status !== 200) throw new Error(`Fixture quiz publish failed: ${apiError(published)}`);
  const adminQuiz = r(await api(adminToken, "GET", `/api/quizzes/${quizId}`)).quiz;

  async function createOpenSession(title, { maxAttempts = 1, release = "immediate", duration = 30 } = {}) {
    const created = await api(adminToken, "POST", "/api/sessions", {
      quiz_id: quizId,
      title,
      mode: "manual",
      duration_minutes: duration,
      max_attempts: maxAttempts,
      result_release: release,
    });
    if (created.status !== 201) throw new Error(`Fixture session failed: ${apiError(created)}`);
    const id = r(created).session.id;
    sessionIds.push(id);
    const opened = await api(adminToken, "PATCH", `/api/sessions/${id}/open`);
    if (opened.status !== 200) throw new Error(`Fixture open session failed: ${apiError(opened)}`);
    return id;
  }
  s1Id = await createOpenSession(`[SECURITY TEST ${runId}] Sesi utama`, { maxAttempts: 1 });
  s2Id = await createOpenSession(`[SECURITY TEST ${runId}] Sesi ditutup`, { maxAttempts: 1 });
  s3Id = await createOpenSession(`[SECURITY TEST ${runId}] Sesi dibatalkan`, { maxAttempts: 1 });

  // ================================================================== 1. Public config & headers
  section("Public configuration, headers & secret exposure");
  const cfg = await httpJson(`${base}/api/config`);
  check("GET /api/config is public and returns Supabase URL + anon key", cfg.status === 200 && !!r(cfg).supabaseUrl && !!r(cfg).supabaseAnonKey, info(cfg));
  check("GET /api/config never exposes the service role key", !cfg.text.includes("service") && !cfg.text.includes(serviceKey), info(cfg));

  const page = await httpJson(`${base}/`);
  const csp = page.headers?.get("content-security-policy") || "";
  check("Homepage sends a strict CSP without unsafe-inline/unsafe-eval", page.status === 200 && csp.includes("script-src 'self'") && !csp.includes("unsafe-inline") && !csp.includes("unsafe-eval"), `csp=${csp}`);
  check("Homepage sends X-Frame-Options: DENY and nosniff", page.headers?.get("x-frame-options") === "DENY" && page.headers?.get("x-content-type-options") === "nosniff");
  check("Homepage HTML/JS never contains the service role key", !page.text.includes(serviceKey) && !page.text.includes("service_role"));

  const apiCfg = await api("", "GET", "/api/profile");
  check("API responses are marked Cache-Control: no-store", (apiCfg.headers?.get("cache-control") || "").includes("no-store"));

  // ================================================================== 1b. Public registration
  section("Public participant registration");
  const regEmail = `qms.reg.${runId}@example.com`;
  const regPass = `Reg#${runId}Pass1!`;
  const reg = await api("", "POST", "/api/register", {
    email: regEmail,
    password: regPass,
    full_name: "Security Registrant",
    role: "admin",
  });
  registeredUserId = r(reg).user?.id || "";
  check("POST /api/register creates a participant account (201, confirmed)", reg.status === 201 && r(reg).ok === true && r(reg).user?.email === regEmail, info(reg));
  const regLogin = await signInWithPassword(sb, anonKey, regEmail, regPass);
  check("Newly registered participant can sign in immediately", regLogin.ok && !!regLogin.data?.access_token, regLogin.ok ? "ok" : regLogin.error);
  if (regLogin.ok) {
    const regProfile = await api(regLogin.data.access_token, "GET", "/api/profile");
    check(
      "Registered profile always has role 'user' (client-supplied role ignored)",
      regProfile.status === 200 && r(regProfile).profile?.role === "user" && r(regProfile).profile?.full_name === "Security Registrant",
      info(regProfile)
    );
  }
  const regDup = await api("", "POST", "/api/register", { email: regEmail.toUpperCase(), password: regPass, full_name: "Duplicate User" });
  check("Duplicate registration -> 409 EMAIL_TAKEN", regDup.status === 409 && code(regDup) === "EMAIL_TAKEN", info(regDup));
  const regWeak = await api("", "POST", "/api/register", { email: `qms.reg.weak.${runId}@example.com`, password: "short", full_name: "Weak Password" });
  check("Weak registration password -> 422", regWeak.status === 422, info(regWeak));

  // ================================================================== 2. Authentication required
  section("Authentication enforcement");
  const noAuthProfile = await api("", "GET", "/api/profile");
  check("GET /api/profile without token -> 401", noAuthProfile.status === 401 && code(noAuthProfile) === "UNAUTHENTICATED", info(noAuthProfile));
  const badProfile = await api("not.a.valid.token", "GET", "/api/profile");
  check("GET /api/profile with invalid token -> 401", badProfile.status === 401, info(badProfile));
  const noAuthDash = await api("", "GET", "/api/dashboard");
  check("GET /api/dashboard without token -> 401", noAuthDash.status === 401, info(noAuthDash));
  const noAuthQuizzes = await api("", "GET", "/api/quizzes");
  check("GET /api/quizzes without token -> 401", noAuthQuizzes.status === 401, info(noAuthQuizzes));
  const noAuthAttempt = await api("", "GET", `/api/attempts/${RANDOM_UUID}`);
  check("GET /api/attempts/:id without token -> 401", noAuthAttempt.status === 401, info(noAuthAttempt));
  const noAuthResults = await api("", "GET", "/api/results");
  check("GET /api/results without token -> 401", noAuthResults.status === 401, info(noAuthResults));

  // ================================================================== 3. RBAC: users blocked from admin API
  section("RBAC — participant blocked from admin endpoints");
  const adminEndpoints = [
    ["GET", "/api/dashboard"],
    ["GET", "/api/quizzes"],
    ["GET", `/api/quizzes/${quizId}`],
    ["POST", "/api/quizzes"],
    ["PUT", `/api/quizzes/${quizId}`],
    ["DELETE", `/api/quizzes/${quizId}`],
    ["POST", `/api/quizzes/${quizId}/publish`],
    ["GET", "/api/sessions"],
    ["POST", "/api/sessions"],
    ["GET", `/api/sessions/${s1Id}`],
    ["GET", `/api/sessions/${s1Id}/participants`],
    ["PATCH", `/api/sessions/${s1Id}/open`],
    ["PATCH", `/api/sessions/${s1Id}/close`],
    ["PATCH", `/api/sessions/${s1Id}/cancel`],
  ];
  for (const [method, path] of adminEndpoints) {
    const res = await api(tokenA, method, path, method === "GET" || method === "DELETE" ? undefined : { title: "x" });
    check(`Participant ${method} ${path.replace(quizId, ":quizId").replace(s1Id, ":sessionId")} -> 403`, res.status === 403 && code(res) === "FORBIDDEN", info(res));
  }
  // Verify the forbidden close/cancel attempts did not change the session.
  const s1After = r(await api(adminToken, "GET", `/api/sessions/${s1Id}`)).session;
  check("Participant PATCH close/cancel had no side effect (session still open)", s1After?.status === "open", `status=${s1After?.status}`);
  // Admin access works for comparison.
  const adminDash = await api(adminToken, "GET", "/api/dashboard");
  check("Admin can read GET /api/dashboard", adminDash.status === 200 && typeof r(adminDash).stats === "object", info(adminDash));

  // ================================================================== 4. Mass assignment & RLS
  section("Privilege escalation & row-level security (direct PostgREST)");
  const patchRole = await api(tokenA, "PATCH", "/api/profile", { full_name: "Security User A", role: "admin" });
  check("PATCH /api/profile ignores role=admin (stays user)", patchRole.status === 200 && r(patchRole).profile?.role === "user", info(patchRole));
  const patchOnlyRole = await api(tokenA, "PATCH", "/api/profile", { role: "admin" });
  check("PATCH /api/profile with only role is rejected (422)", patchOnlyRole.status === 422, info(patchOnlyRole));
  const profileA = r(await api(tokenA, "GET", "/api/profile")).profile;
  check("Profile role for user A is still 'user'", profileA?.role === "user", JSON.stringify(profileA));

  const directRole = await sbAs(tokenA, "PATCH", `profiles?id=eq.${userAId}`, { role: "admin" }, { Prefer: "return=representation" });
  const roleAfterDirect = r(await api(tokenA, "GET", "/api/profile")).profile?.role;
  check("Direct PostgREST PATCH profiles.role is denied by column grants", !directRole.ok && roleAfterDirect === "user", info(directRole));

  const hackB = await sbAs(tokenA, "PATCH", `profiles?id=eq.${userBId}`, { full_name: "Hacked By A" }, { Prefer: "return=representation" });
  const profileB = r(await api(tokenB, "GET", "/api/profile")).profile;
  check("User A cannot update user B's profile through RLS", profileB?.full_name !== "Hacked By A", `${info(hackB)} nameB=${profileB?.full_name}`);

  const ownUpdate = await sbAs(tokenA, "PATCH", `profiles?id=eq.${userAId}`, { full_name: "Security User A" }, { Prefer: "return=representation" });
  check("User A can update own full_name directly (column grant + RLS)", ownUpdate.ok, info(ownUpdate));

  const rlsProfiles = await sbAs(tokenA, "GET", "profiles?select=id,email,role");
  const profileRows = Array.isArray(rlsProfiles.data) ? rlsProfiles.data : [];
  check("RLS: user A sees only own profile row", rlsProfiles.status === 200 && profileRows.length === 1 && profileRows[0].id === userAId, info(rlsProfiles));

  const rlsKeys = await sbAs(tokenA, "GET", "question_answer_keys?select=*");
  check("RLS: participant direct read of question_answer_keys returns no rows", rlsKeys.status === 200 && Array.isArray(rlsKeys.data) && rlsKeys.data.length === 0, info(rlsKeys));

  for (const table of ["quizzes", "questions", "question_options", "quiz_sessions"]) {
    const res = await sbAs(tokenA, "GET", `${table}?select=*`);
    check(`RLS: participant direct read of ${table} returns no rows`, res.status === 200 && Array.isArray(res.data) && res.data.length === 0, info(res));
  }

  const anonProfiles = await httpJson(`${sb}/rest/v1/profiles?select=*`, { apikey: anonKey });
  check("Anon key alone cannot read profiles (no grant)", [401, 403].includes(anonProfiles.status), info(anonProfiles));
  const anonKeys = await httpJson(`${sb}/rest/v1/question_answer_keys?select=*`, { apikey: anonKey });
  check("Anon key alone cannot read answer keys", [401, 403].includes(anonKeys.status), info(anonKeys));

  const rpcDirect = await sbAs(tokenA, "POST", "rpc/sync_session_states", {});
  check("Participant cannot execute internal RPC sync_session_states", rpcDirect.status >= 400, info(rpcDirect));
  const insertQuiz = await sbAs(tokenA, "POST", "quizzes", { title: "Hacked", created_by: userAId });
  check("Participant cannot insert quizzes directly", insertQuiz.status === 401 || insertQuiz.status === 403, info(insertQuiz));

  // ================================================================== 5. Attempt flow, ownership & grading
  section("Quiz attempt — ownership, validation, grading & answer keys");
  const startA = await api(tokenA, "POST", "/api/attempts/start", { session_id: s1Id });
  const attemptAId = r(startA).attempt_id;
  check("User A starts an attempt (201)", startA.status === 201 && !!attemptAId && r(startA).resumed === false && r(startA).attempt_number === 1, info(startA));

  const resumeA = await api(tokenA, "POST", "/api/attempts/start", { session_id: s1Id });
  check("Starting again resumes the same in-progress attempt", resumeA.status === 200 && r(resumeA).attempt_id === attemptAId && r(resumeA).resumed === true, info(resumeA));

  const attemptARes = await api(tokenA, "GET", `/api/attempts/${attemptAId}`);
  const attemptAData = r(attemptARes);
  const questions = attemptAData.questions || [];
  check("GET attempt returns 3 questions without answer keys", attemptARes.status === 200 && questions.length === 3 && !attemptARes.text.includes("correct_option_id") && !attemptARes.text.includes("is_correct"), info(attemptARes));
  check("Restored answers map starts empty", attemptAData.answers && Object.keys(attemptAData.answers).length === 0);

  const idorGet = await api(tokenB, "GET", `/api/attempts/${attemptAId}`);
  check("IDOR: user B GET user A's attempt -> 404", idorGet.status === 404, info(idorGet));

  const [q0, q1, q2] = questions;
  const wrongFor = (q) => q.options.find((o) => o.id !== adminQuiz.questions[questions.indexOf(q)]?.correct_option_id)?.id;

  const idorSave = await api(tokenB, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: [{ question_id: q0.id, option_id: wrongFor(q0) }],
  });
  check("IDOR: user B saving answers to user A's attempt -> 403", idorSave.status === 403 && code(idorSave) === "FORBIDDEN", info(idorSave));

  const idorSubmit = await api(tokenB, "POST", `/api/attempts/${attemptAId}/submit`);
  check("IDOR: user B submitting user A's attempt -> 403", idorSubmit.status === 403 && code(idorSubmit) === "FORBIDDEN", info(idorSubmit));

  const idorResult = await api(tokenB, "GET", `/api/results/${attemptAId}`);
  check("IDOR: user B reading user A's result -> 404", idorResult.status === 404, info(idorResult));

  const invalidOption = await api(tokenA, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: [
      { question_id: q2.id, option_id: q2.options[0].id },
      { question_id: q1.id, option_id: q0.options[0].id },
    ],
  });
  check("Autosave with an option from another question -> 422 INVALID_OPTION", invalidOption.status === 422 && code(invalidOption) === "INVALID_OPTION", info(invalidOption));
  const afterInvalid = r(await api(tokenA, "GET", `/api/attempts/${attemptAId}`)).answers || {};
  check("Invalid autosave batch is atomic (valid item in same batch not saved)", Object.keys(afterInvalid).length === 0, JSON.stringify(afterInvalid));

  const unknownQuestion = await api(tokenA, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: [{ question_id: RANDOM_UUID, option_id: q0.options[0].id }],
  });
  check("Autosave with unknown question -> 422 INVALID_QUESTION", unknownQuestion.status === 422 && code(unknownQuestion) === "INVALID_QUESTION", info(unknownQuestion));

  // Valid selection: correct on q0, wrong on q1 & q2 (expected 10 / 30 points).
  const correctIds = adminQuiz.questions.map((q) => q.correct_option_id);
  const selected = [
    correctIds[0],
    q1.options.find((o) => o.id !== correctIds[1]).id,
    q2.options.find((o) => o.id !== correctIds[2]).id,
  ];
  const validSave = await api(tokenA, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: questions.map((q, i) => ({ question_id: q.id, option_id: selected[i] })),
  });
  check("User A autosaves 3 answers (200, saved_count 3)", validSave.status === 200 && r(validSave).saved_count === 3, info(validSave));
  const restored = r(await api(tokenA, "GET", `/api/attempts/${attemptAId}`)).answers || {};
  check("Autosaved answers are restored on reload", questions.every((q, i) => restored[q.id] === selected[i]), JSON.stringify(restored));

  const dupSave = await api(tokenA, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: [{ question_id: q0.id, option_id: selected[0] }],
  });
  check("Repeating the same autosave is idempotent (200)", dupSave.status === 200, info(dupSave));

  const rlsAttemptB = await sbAs(tokenB, "GET", `quiz_attempts?id=eq.${attemptAId}&select=id,user_id,status`);
  check("RLS: user B direct read of user A's attempt returns no rows", rlsAttemptB.status === 200 && Array.isArray(rlsAttemptB.data) && rlsAttemptB.data.length === 0, info(rlsAttemptB));
  const rlsAnswersB = await sbAs(tokenB, "GET", `answers?attempt_id=eq.${attemptAId}&select=*`);
  check("RLS: user B direct read of user A's answers returns no rows", rlsAnswersB.status === 200 && Array.isArray(rlsAnswersB.data) && rlsAnswersB.data.length === 0, info(rlsAnswersB));
  const rlsAttemptA = await sbAs(tokenA, "GET", `quiz_attempts?id=eq.${attemptAId}&select=id,user_id`);
  check("RLS: user A can direct-read own attempt", rlsAttemptA.status === 200 && (rlsAttemptA.data || []).length === 1 && rlsAttemptA.data[0].user_id === userAId, info(rlsAttemptA));
  const rlsAnswersA = await sbAs(tokenA, "GET", `answers?attempt_id=eq.${attemptAId}&select=question_id`);
  check("RLS: user A can direct-read own answers (3 rows)", rlsAnswersA.status === 200 && (rlsAnswersA.data || []).length === 3, info(rlsAnswersA));

  const listB = await api(tokenB, "GET", "/api/results?limit=50");
  check("User B's result list does not include user A's attempt", listB.status === 200 && !(r(listB).items || []).some((i) => i.id === attemptAId), info(listB));

  const submitA = await api(tokenA, "POST", `/api/attempts/${attemptAId}/submit`, {
    score: 9999,
    max_score: 9999,
    correct_count: 99,
    released: true,
    status: "submitted",
  });
  const submitRes = r(submitA).result || {};
  check("Submit grades on the server (10/30, 1 correct) and ignores client score fields", submitA.status === 200 && r(submitA).ok === true && submitRes.score === 10 && submitRes.max_score === 30 && submitRes.correct_count === 1 && submitRes.total_questions === 3, `${info(submitA)} result=${JSON.stringify(submitRes)}`);
  check("Submit response flags released immediately per session policy", r(submitA).released === true && r(submitA).already_submitted === false, info(submitA));

  const resubmit = await api(tokenA, "POST", `/api/attempts/${attemptAId}/submit`);
  check("Second submit is idempotent (already_submitted=true, same score)", resubmit.status === 200 && r(resubmit).already_submitted === true && r(resubmit).result?.score === 10, info(resubmit));

  const saveAfterSubmit = await api(tokenA, "PUT", `/api/attempts/${attemptAId}/answers`, {
    answers: [{ question_id: q0.id, option_id: wrongFor(q0) }],
  });
  check("Autosave after submit -> 409 ALREADY_SUBMITTED", saveAfterSubmit.status === 409 && code(saveAfterSubmit) === "ALREADY_SUBMITTED", info(saveAfterSubmit));

  const detailA = await api(tokenA, "GET", `/api/results/${attemptAId}`);
  const detailAData = r(detailA);
  const userBreakdown = detailAData.breakdown || [];
  check("User result detail shows released score 10/30", detailA.status === 200 && detailAData.result?.released === true && detailAData.result?.score === 10 && detailAData.result?.max_score === 30, info(detailA));
  check("User breakdown shows correct/incorrect per question without correct_option_id", userBreakdown.length === 3 && userBreakdown[0].is_correct === true && userBreakdown[1].is_correct === false && userBreakdown[2].is_correct === false && userBreakdown.every((b) => !("correct_option_id" in b)) && !detailA.text.includes("correct_option_id"), `textHasKey=${detailA.text.includes("correct_option_id")}`);

  const finishedAttempt = await api(tokenA, "GET", `/api/attempts/${attemptAId}`);
  check("Finished attempt endpoint returns submitted status and never leaks keys", finishedAttempt.status === 200 && r(finishedAttempt).attempt?.status === "submitted" && !finishedAttempt.text.includes("correct_option_id") && !finishedAttempt.text.includes("is_correct"), info(finishedAttempt));

  const historyA = await api(tokenA, "GET", "/api/results?limit=50");
  const histItem = (r(historyA).items || []).find((i) => i.id === attemptAId);
  check("User A history lists the attempt with released score", historyA.status === 200 && histItem?.released === true && histItem?.score === 10 && !historyA.text.includes("correct_option_id"), info(historyA));

  const adminDetail = await api(adminToken, "GET", `/api/results/${attemptAId}`);
  const adminBreakdown = r(adminDetail).breakdown || [];
  check("Admin result detail includes correct_option_id for every question", adminDetail.status === 200 && adminBreakdown.length === 3 && adminBreakdown.every((b, i) => b.correct_option_id === correctIds[i]), info(adminDetail));

  const adminList = await api(adminToken, "GET", `/api/results?session_id=${s1Id}&limit=50`);
  const adminItem = (r(adminList).items || []).find((i) => i.id === attemptAId);
  check("Admin results list shows the participant with score", adminList.status === 200 && adminItem?.score === 10 && adminItem?.participant?.email === userAEmail, info(adminList));

  const exhausted = await api(tokenA, "POST", "/api/attempts/start", { session_id: s1Id });
  check("Attempt limit enforced (max_attempts 1) -> 409 NO_ATTEMPTS_LEFT", exhausted.status === 409 && code(exhausted) === "NO_ATTEMPTS_LEFT", info(exhausted));

  // ================================================================== 6. Closed / cancelled sessions
  section("Session lifecycle enforcement (close / cancel / draft quiz)");
  const startB = await api(tokenB, "POST", "/api/attempts/start", { session_id: s2Id });
  const attemptBId = r(startB).attempt_id;
  check("User B starts attempt in session 2", startB.status === 201 && !!attemptBId, info(startB));
  const attemptB = r(await api(tokenB, "GET", `/api/attempts/${attemptBId}`));
  const bq = (attemptB.questions || [])[0];
  const saveB = await api(tokenB, "PUT", `/api/attempts/${attemptBId}/answers`, {
    answers: [{ question_id: bq.id, option_id: bq.options[0].id }],
  });
  check("User B autosave before close succeeds", saveB.status === 200, info(saveB));

  const closeS2 = await api(adminToken, "PATCH", `/api/sessions/${s2Id}/close`);
  check("Admin closes session 2", closeS2.status === 200 && r(closeS2).session?.status === "closed", info(closeS2));

  const saveAfterClose = await api(tokenB, "PUT", `/api/attempts/${attemptBId}/answers`, {
    answers: [{ question_id: bq.id, option_id: bq.options[1].id }],
  });
  check("Autosave after admin closes the session -> 409 EXPIRED/SESSION_CLOSED", saveAfterClose.status === 409 && ["ATTEMPT_EXPIRED", "SESSION_CLOSED"].includes(code(saveAfterClose)), info(saveAfterClose));
  const submitAfterClose = await api(tokenB, "POST", `/api/attempts/${attemptBId}/submit`);
  check("Submit after admin closes the session -> 409 EXPIRED/SESSION_CLOSED", submitAfterClose.status === 409 && ["ATTEMPT_EXPIRED", "SESSION_CLOSED"].includes(code(submitAfterClose)), info(submitAfterClose));
  const expiredAttempt = await api(tokenB, "GET", `/api/attempts/${attemptBId}`);
  check("Closed session marked the attempt expired (unreleased)", expiredAttempt.status === 200 && r(expiredAttempt).attempt?.status === "expired" && r(expiredAttempt).result?.expired === true && r(expiredAttempt).result?.released !== true, info(expiredAttempt));
  const startClosed = await api(tokenA, "POST", "/api/attempts/start", { session_id: s2Id });
  check("Starting an attempt in a closed session -> 409 SESSION_CLOSED", startClosed.status === 409 && code(startClosed) === "SESSION_CLOSED", info(startClosed));

  const cancelS3 = await api(adminToken, "PATCH", `/api/sessions/${s3Id}/cancel`);
  check("Admin cancels session 3", cancelS3.status === 200 && r(cancelS3).session?.status === "cancelled", info(cancelS3));
  const startCancelled = await api(tokenA, "POST", "/api/attempts/start", { session_id: s3Id });
  check("Starting an attempt in a cancelled session -> 409 SESSION_CANCELLED", startCancelled.status === 409 && code(startCancelled) === "SESSION_CANCELLED", info(startCancelled));

  // Draft quizzes cannot be used for sessions and published quizzes are immutable.
  const draft = await api(adminToken, "POST", "/api/quizzes", {
    title: `[SECURITY TEST ${runId}] Draft`,
    description: "",
    instructions: "",
    questions: [],
  });
  draftQuizId = r(draft).quiz?.id || "";
  const sessionOnDraft = await api(adminToken, "POST", "/api/sessions", { quiz_id: draftQuizId, mode: "manual", max_attempts: 1 });
  check("Session cannot be created from an unpublished draft quiz -> 409 QUIZ_NOT_PUBLISHED", draft.status === 201 && sessionOnDraft.status === 409 && code(sessionOnDraft) === "QUIZ_NOT_PUBLISHED", info(sessionOnDraft));

  const editPublished = await api(adminToken, "PUT", `/api/quizzes/${quizId}`, { ...quizPayload, title: "Modified after publish" });
  check("Published quiz content cannot be edited -> 409 QUIZ_LOCKED", editPublished.status === 409 && code(editPublished) === "QUIZ_LOCKED", info(editPublished));
  const deleteUsedQuiz = await api(adminToken, "DELETE", `/api/quizzes/${quizId}`);
  check("Published quiz referenced by sessions cannot be deleted -> 409 QUIZ_IN_USE", deleteUsedQuiz.status === 409 && code(deleteUsedQuiz) === "QUIZ_IN_USE", info(deleteUsedQuiz));
  const deleteDraft = await api(adminToken, "DELETE", `/api/quizzes/${draftQuizId}`);
  check("Draft quiz without sessions can be deleted by admin", deleteDraft.status === 200 && r(deleteDraft).ok === true, info(deleteDraft));

  // ================================================================== 7. Rate limiting (durable DB-backed fixed window)
  section("Rate limiting");
  {
    let first429 = null;
    let retryAfter = null;
    const statuses = [];
    for (let i = 0; i < 28; i += 1) {
      const res = await api(tokenA, "POST", "/api/attempts/start", { session_id: s1Id });
      statuses.push(res.status);
      if (res.status === 429 && first429 === null) {
        first429 = i + 1;
        retryAfter = res.headers?.get("retry-after");
      }
    }
    check("Burst above the attempt-start limit triggers 429 RATE_LIMITED", first429 !== null && statuses.includes(429), `statuses=${statuses.join(",")}`);
    check("429 response includes Retry-After header", Boolean(retryAfter), `retry-after=${retryAfter}`);
  }

  completed = true;
}

let fatal = null;
try {
  await main();
} catch (err) {
  fatal = err;
  console.error(`\n[FATAL] ${err?.message || err}`);
}

/* ------------------------------------------------------------------ Cleanup */
if (process.env.SECURITY_TEST_KEEP === "1") {
  console.log("[INFO] SECURITY_TEST_KEEP=1 — data uji dibiarkan di database.");
} else {
  try {
    if (sessionIds.length) {
      const att = await serviceRest(sb, serviceKey, "GET", `quiz_attempts?select=id&session_id=in.(${sessionIds.join(",")})`);
      const attemptIds = (att.data || []).map((a) => a.id);
      if (attemptIds.length) await serviceRest(sb, serviceKey, "DELETE", `answers?attempt_id=in.(${attemptIds.join(",")})`);
      await serviceRest(sb, serviceKey, "DELETE", `quiz_attempts?session_id=in.(${sessionIds.join(",")})`);
    }
    if (quizId) {
      await serviceRest(sb, serviceKey, "DELETE", `quiz_sessions?quiz_id=eq.${quizId}`);
      await serviceRest(sb, serviceKey, "DELETE", `quizzes?id=eq.${quizId}`);
    }
    if (draftQuizId) await serviceRest(sb, serviceKey, "DELETE", `quizzes?id=eq.${draftQuizId}`);
  } catch (err) {
    console.warn(`[WARN] Cleanup data uji gagal: ${err?.message || err}`);
  }
  try {
    if (userAId) await adminDeleteUser(sb, serviceKey, userAId);
    if (userBId) await adminDeleteUser(sb, serviceKey, userBId);
    if (registeredUserId) await adminDeleteUser(sb, serviceKey, registeredUserId);
  } catch (err) {
    console.warn(`[WARN] Cleanup user uji gagal: ${err?.message || err}`);
  }
}

/* ------------------------------------------------------------------ Summary */
const passed = checks.filter((c) => c.pass).length;
const failed = checks.length - passed;
console.log(`\n=============================================`);
console.log(`Security test: ${passed}/${checks.length} lulus, ${failed} gagal${fatal ? ", 1 error fatal" : ""}`);
console.log(`Target: ${base}`);
if (failed > 0) {
  console.log("Check yang gagal:");
  for (const c of checks.filter((x) => !x.pass)) console.log(`  - ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
}
console.log(`=============================================`);
process.exit(failed > 0 || fatal || passed === 0 ? 1 : 0);
