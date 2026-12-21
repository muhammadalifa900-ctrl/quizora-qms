#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — security test suite (real requests against a running stack)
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
function countHidden(value) {
  return Array.from(String(value || "")).filter((ch) => /[\p{L}\p{N}]/u.test(ch)).length;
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
let regToken = "";
let quizId = "";
let draftQuizId = "";
const sessionIds = [];
let s1Id = "";
let s2Id = "";
let s3Id = "";
const secretGroupIds = [];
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
  const permissionsPolicy = page.headers?.get("permissions-policy") || "";
  check(
    "Permissions-Policy allows geolocation only for self (camera/mic stay blocked)",
    /geolocation=\(self\)/.test(permissionsPolicy) && permissionsPolicy.includes("camera=()") && permissionsPolicy.includes("microphone=()"),
    `policy=${permissionsPolicy}`
  );
  check("Homepage HTML/JS never contains the service role key", !page.text.includes(serviceKey) && !page.text.includes("service_role"));

  const apiCfg = await api("", "GET", "/api/profile");
  check("API responses are marked Cache-Control: no-store", (apiCfg.headers?.get("cache-control") || "").includes("no-store"));

  // ================================================================== 1b. Public registration
  section("Public participant registration & username/email login");
  const regEmail = `qms.reg.${runId}@example.com`;
  const regUsername = `qms.reg.${runId}`;
  const regPass = `Reg#${runId}Pass1!`;
  const reg = await api("", "POST", "/api/register", {
    email: regEmail,
    password: regPass,
    full_name: "Security Registrant",
    username: regUsername,
    role: "admin",
  });
  registeredUserId = r(reg).user?.id || "";
  check(
    "POST /api/register creates a participant account (201, confirmed, username)",
    reg.status === 201 && r(reg).ok === true && r(reg).user?.email === regEmail && r(reg).user?.username === regUsername,
    info(reg)
  );
  const regLogin = await signInWithPassword(sb, anonKey, regEmail, regPass);
  check("Newly registered participant can sign in immediately", regLogin.ok && !!regLogin.data?.access_token, regLogin.ok ? "ok" : regLogin.error);
  if (regLogin.ok) {
    regToken = regLogin.data.access_token;
    const regProfile = await api(regLogin.data.access_token, "GET", "/api/profile");
    check(
      "Registered profile always has role 'user' and shows the chosen username",
      regProfile.status === 200 && r(regProfile).profile?.role === "user" && r(regProfile).profile?.full_name === "Security Registrant" && r(regProfile).profile?.username === regUsername,
      info(regProfile)
    );
  }

  const regNoUsername = await api("", "POST", "/api/register", {
    email: `qms.reg.nouser.${runId}@example.com`,
    password: regPass,
    full_name: "No Username",
  });
  check("POST /api/register without username -> 422", regNoUsername.status === 422, info(regNoUsername));
  const regBadUsername = await api("", "POST", "/api/register", {
    email: `qms.reg.baduser.${runId}@example.com`,
    password: regPass,
    full_name: "Bad Username",
    username: "bad username!",
  });
  check("POST /api/register with invalid username -> 422", regBadUsername.status === 422, info(regBadUsername));

  const loginByUsername = await api("", "POST", "/api/login", { identifier: regUsername.toUpperCase(), password: regPass });
  check(
    "POST /api/login accepts username (case-insensitive) and returns a working session",
    loginByUsername.status === 200 && !!r(loginByUsername).session?.access_token,
    info(loginByUsername) + " code/body=" + String(loginByUsername.text || "").slice(0, 160)
  );
  if (loginByUsername.status === 200) {
    const me = await api(r(loginByUsername).session.access_token, "GET", "/api/profile");
    check("Username login session maps to the registered participant", me.status === 200 && r(me).profile?.id === registeredUserId && r(me).profile?.username === regUsername, info(me));
  }
  const loginByEmail = await api("", "POST", "/api/login", { identifier: regEmail.toUpperCase(), password: regPass });
  check("POST /api/login still accepts email", loginByEmail.status === 200 && !!r(loginByEmail).session?.access_token, info(loginByEmail));
  const loginLegacy = await api("", "POST", "/api/login", { identifier: userAEmail, password: testPassword });
  check("POST /api/login accepts email for legacy accounts without a username", loginLegacy.status === 200 && !!r(loginLegacy).session?.access_token, info(loginLegacy));
  const loginWrongPass = await api("", "POST", "/api/login", { identifier: regUsername, password: `${regPass}wrong` });
  check("POST /api/login with wrong password -> 401 INVALID_CREDENTIALS", loginWrongPass.status === 401 && code(loginWrongPass) === "INVALID_CREDENTIALS", info(loginWrongPass));
  const loginUnknown = await api("", "POST", "/api/login", { identifier: `unknown.${runId}`, password: regPass });
  check("POST /api/login with unknown username -> 401 INVALID_CREDENTIALS", loginUnknown.status === 401 && code(loginUnknown) === "INVALID_CREDENTIALS", info(loginUnknown));
  const loginEmpty = await api("", "POST", "/api/login", { identifier: "", password: regPass });
  check("POST /api/login without identifier -> 422", loginEmpty.status === 422, info(loginEmpty));

  const regDupUsername = await api("", "POST", "/api/register", {
    email: `qms.reg.dupuser.${runId}@example.com`,
    password: regPass,
    full_name: "Duplicate Username",
    username: regUsername.toUpperCase(),
  });
  check("Duplicate username (case-insensitive) -> 409 USERNAME_TAKEN", regDupUsername.status === 409 && code(regDupUsername) === "USERNAME_TAKEN", info(regDupUsername));
  const regDup = await api("", "POST", "/api/register", { email: regEmail.toUpperCase(), password: regPass, full_name: "Duplicate User", username: `dup.${runId}` });
  check("Duplicate registration -> 409 EMAIL_TAKEN", regDup.status === 409 && code(regDup) === "EMAIL_TAKEN", info(regDup));
  const regWeak = await api("", "POST", "/api/register", { email: `qms.reg.weak.${runId}@example.com`, password: "short", full_name: "Weak Password", username: `weak.${runId}` });
  check("Weak registration password -> 422", regWeak.status === 422, info(regWeak));

  if (regToken) {
    const hijackUsername = await sbAs(regToken, "PATCH", `profiles?id=eq.${registeredUserId}`, { username: "hijacked.name" }, { Prefer: "return=representation" });
    const profileAfterHijack = r(await api(regToken, "GET", "/api/profile")).profile;
    check(
      "Direct PostgREST PATCH cannot change profile username (column grant + RLS)",
      !hijackUsername.ok && profileAfterHijack?.username === regUsername,
      `${info(hijackUsername)} username=${profileAfterHijack?.username}`
    );
  }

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
  const noAuthSafetyMe = await api("", "GET", "/api/safety/me");
  check("GET /api/safety/me without token -> 401", noAuthSafetyMe.status === 401, info(noAuthSafetyMe));
  const noAuthSafetyStart = await api("", "POST", "/api/safety/share/start", { consent: true });
  check("POST /api/safety/share/start without token -> 401", noAuthSafetyStart.status === 401, info(noAuthSafetyStart));
  const noAuthSafetyOverview = await api("", "GET", "/api/safety/overview");
  check("GET /api/safety/overview without token -> 401", noAuthSafetyOverview.status === 401, info(noAuthSafetyOverview));
  const noAuthSwMe = await api("", "GET", "/api/secret-words/me");
  check("GET /api/secret-words/me without token -> 401", noAuthSwMe.status === 401, info(noAuthSwMe));
  const noAuthSwClaim = await api("", "POST", `/api/secret-words/rewards/${RANDOM_UUID}/claim`, { choice: "letter" });
  check("POST /api/secret-words/rewards/:id/claim without token -> 401", noAuthSwClaim.status === 401, info(noAuthSwClaim));
  const noAuthSwGuess = await api("", "POST", "/api/secret-words/guess", { guess: "tes" });
  check("POST /api/secret-words/guess without token -> 401", noAuthSwGuess.status === 401, info(noAuthSwGuess));
  const noAuthSwGroups = await api("", "GET", "/api/secret-words/groups");
  check("GET /api/secret-words/groups without token -> 401", noAuthSwGroups.status === 401, info(noAuthSwGroups));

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
    ["GET", "/api/safety/overview"],
    ["GET", "/api/secret-words/groups"],
    ["POST", "/api/secret-words/groups"],
    ["PUT", `/api/secret-words/groups/${RANDOM_UUID}`],
    ["DELETE", `/api/secret-words/groups/${RANDOM_UUID}`],
    ["POST", `/api/secret-words/groups/${RANDOM_UUID}/members`],
    ["DELETE", `/api/secret-words/groups/${RANDOM_UUID}/members/${userAId}`],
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

  // ================================================================== 7. Safety check-in & opt-in location sharing
  section("Safety check-in & opt-in location sharing (consent, privacy, expiry)");
  {
    const overviewOf = async () => (r(await api(adminToken, "GET", "/api/safety/overview")).items || []);
    const findItem = (items, id) => items.find((i) => i.user_id === id);
    const baseShare = { consent: true, duration_minutes: 60, group_label: "Bus 2", latitude: -6.2, longitude: 106.8166, accuracy: 12 };

    const noConsent = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, consent: undefined });
    check("Share start without consent -> 422 CONSENT_REQUIRED (default off)", noConsent.status === 422 && code(noConsent) === "CONSENT_REQUIRED", info(noConsent));
    const falseConsent = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, consent: "yes" });
    check("Share start with non-boolean consent ('yes') -> 422 CONSENT_REQUIRED", falseConsent.status === 422 && code(falseConsent) === "CONSENT_REQUIRED", info(falseConsent));
    const meBefore = r(await api(tokenA, "GET", "/api/safety/me"));
    check("Before sharing: GET /api/safety/me is inactive with no location", meBefore.share?.active === false && meBefore.share?.last_state === "none" && meBefore.share?.location_updated_at === null, JSON.stringify(meBefore));

    const badDuration = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, duration_minutes: 10 });
    check("Share start with duration below 15 minutes -> 422", badDuration.status === 422, info(badDuration));
    const tooLong = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, duration_minutes: 481 });
    check("Share start with duration above 480 minutes -> 422", tooLong.status === 422, info(tooLong));
    const badLat = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, latitude: 91 });
    check("Share start with out-of-range latitude -> 422", badLat.status === 422, info(badLat));
    const badAcc = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, accuracy: -1 });
    check("Share start with negative accuracy -> 422", badAcc.status === 422, info(badAcc));
    const badGroup = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, group_label: "x".repeat(81) });
    check("Share start with group label over 80 chars -> 422", badGroup.status === 422, info(badGroup));

    const startA = await api(tokenA, "POST", "/api/safety/share/start", baseShare);
    check("Consented share start -> 201 with expiry window", startA.status === 201 && r(startA).ok === true && !!r(startA).share_started_at && !!r(startA).share_expires_at, info(startA));
    const meA = r(await api(tokenA, "GET", "/api/safety/me"));
    check(
      "GET /api/safety/me shows active share, consent version & accuracy but no coordinates",
      meA.share?.active === true && meA.share?.consent_version === "safety-2026-12-19" && meA.share?.accuracy_m === 12 && meA.share?.location_updated_at && !("last_lat" in meA.share) && !("last_lng" in meA.share) && !("last_lat" in meA),
      JSON.stringify(meA)
    );
    const doubleStart = await api(tokenA, "POST", "/api/safety/share/start", baseShare);
    check("Starting a second share while one is active -> 409 SHARE_ACTIVE", doubleStart.status === 409 && code(doubleStart) === "SHARE_ACTIVE", info(doubleStart));

    const overviewA = findItem(await overviewOf(), userAId);
    check(
      "Admin overview shows shared location for consenting participant only",
      overviewA?.share_active === true && overviewA?.last_lat === -6.2 && overviewA?.last_lng === 106.8166 && overviewA?.accuracy_m === 12 && overviewA?.location_stale === false && overviewA?.group_label === "Bus 2",
      JSON.stringify(overviewA)
    );
    const overviewB0 = findItem(await overviewOf(), userBId);
    check("Admin overview shows no location for user B (no consent given)", overviewB0?.share_active === false && overviewB0?.last_lat === null && overviewB0?.last_lng === null, JSON.stringify(overviewB0));

    const moveA = await api(tokenA, "POST", "/api/safety/share/location", { latitude: -6.21, longitude: 106.82, accuracy: 9 });
    check("Active share accepts a location update -> 200", moveA.status === 200 && r(moveA).ok === true && !!r(moveA).location_updated_at, info(moveA));
    const overviewA2 = findItem(await overviewOf(), userAId);
    check("Admin overview reflects latest coordinates and accuracy", overviewA2?.last_lat === -6.21 && overviewA2?.last_lng === 106.82 && overviewA2?.accuracy_m === 9, JSON.stringify(overviewA2));
    const badMove = await api(tokenA, "POST", "/api/safety/share/location", { latitude: -6.21, longitude: 181, accuracy: 9 });
    check("Location update with out-of-range longitude -> 422", badMove.status === 422, info(badMove));

    // User B never consented: updates must not create a share or location.
    const sneakyB = await api(tokenB, "POST", "/api/safety/share/location", { latitude: -6.3, longitude: 106.9, accuracy: 20 });
    check("Location update without an active/consented share -> 409 SHARE_NOT_ACTIVE", sneakyB.status === 409 && code(sneakyB) === "SHARE_NOT_ACTIVE", info(sneakyB));
    const overviewB1 = findItem(await overviewOf(), userBId);
    check("Rejected location update stored nothing for user B", overviewB1?.share_active === false && overviewB1?.last_lat === null && overviewB1?.last_lng === null, JSON.stringify(overviewB1));

    // RLS / direct access: browsers cannot read the table or call the RPCs.
    const rlsSafetyA = await sbAs(tokenA, "GET", "safety_shares?select=*");
    check("RLS: participant direct read of safety_shares returns no rows", [200, 401, 403].includes(rlsSafetyA.status) && (!Array.isArray(rlsSafetyA.data) || rlsSafetyA.data.length === 0), info(rlsSafetyA));
    const rlsSafetyAnon = await httpJson(`${sb}/rest/v1/safety_shares?select=*`, { apikey: anonKey });
    check("Anon key alone cannot read safety_shares", [401, 403].includes(rlsSafetyAnon.status) && !rlsSafetyAnon.ok, info(rlsSafetyAnon));
    const directRpc = await sbAs(tokenA, "POST", "rpc/safety_update_location", { p_user_id: userBId, p_lat: -6.3, p_lng: 106.9, p_accuracy: 20 });
    check("Participant cannot execute safety RPCs directly", directRpc.status >= 400, info(directRpc));
    const directInsert = await sbAs(tokenA, "POST", "safety_shares", { user_id: userAId, group_label: "x" });
    check("Participant cannot insert safety_shares directly", [401, 403].includes(directInsert.status), info(directInsert));

    // Admin overview never exposes coordinates in a forged/inactive state.
    const overviewText = (await api(adminToken, "GET", "/api/safety/overview")).text;
    check("Admin overview never leaks service role key or consent internals of other users", !overviewText.includes(serviceKey) && !overviewText.includes("consent_accepted"));

    // Check-in without any location consent (registered user who never shares).
    const needHelp = await api(regToken, "POST", "/api/safety/checkin", { status: "need_help", note: "Tertinggal di gerbang belakang", group_label: "Bus 3" });
    check("Check-in 'need_help' works without location sharing -> 200", needHelp.status === 200 && r(needHelp).safety_status === "need_help" && r(needHelp).status_note === "Tertinggal di gerbang belakang", info(needHelp));
    const regMe = r(await api(regToken, "GET", "/api/safety/me"));
    check("Check-in stores no location and keeps share inactive", regMe.share?.active === false && regMe.share?.location_updated_at === null && regMe.group_label === "Bus 3" && regMe.safety_status === "need_help", JSON.stringify(regMe));
    const overviewReg = findItem(await overviewOf(), registeredUserId);
    check("Admin overview flags need_help with no location for non-sharing participant", overviewReg?.safety_status === "need_help" && overviewReg?.share_active === false && overviewReg?.last_lat === null && overviewReg?.status_note === "Tertinggal di gerbang belakang", JSON.stringify(overviewReg));
    const badStatus = await api(regToken, "POST", "/api/safety/checkin", { status: "lost" });
    check("Check-in with invalid status -> 422", badStatus.status === 422, info(badStatus));
    const longNote = await api(regToken, "POST", "/api/safety/checkin", { status: "safe", note: "n".repeat(301) });
    check("Check-in with note over 300 chars -> 422", longNote.status === 422, info(longNote));
    const safeCheckin = await api(regToken, "POST", "/api/safety/checkin", { status: "safe" });
    check("Check-in 'safe' updates status -> 200", safeCheckin.status === 200 && r(safeCheckin).safety_status === "safe", info(safeCheckin));

    // Participant-initiated stop clears location immediately on server.
    const stopA = await api(tokenA, "POST", "/api/safety/share/stop", {});
    check("Participant stops sharing -> 200 with stopped_at", stopA.status === 200 && r(stopA).ok === true && !!r(stopA).share_stopped_at, info(stopA));
    const meAStopped = r(await api(tokenA, "GET", "/api/safety/me"));
    check("After stop: share inactive, last_state 'stopped', no location fields exposed", meAStopped.share?.active === false && meAStopped.share?.last_state === "stopped" && meAStopped.share?.location_updated_at === null && meAStopped.share?.accuracy_m === null, JSON.stringify(meAStopped));
    const dbA = (await serviceRest(sb, serviceKey, "GET", `safety_shares?user_id=eq.${userAId}&select=last_lat,last_lng,accuracy_m,location_updated_at,consent_accepted,consent_version,share_stop_reason`)).data?.[0] || {};
    check(
      "DB after stop: coordinates & accuracy are NULL, stop reason 'user', consent evidence retained",
      dbA.last_lat === null && dbA.last_lng === null && dbA.accuracy_m === null && dbA.location_updated_at === null && dbA.share_stop_reason === "user" && dbA.consent_accepted === true && dbA.consent_version === "safety-2026-12-19",
      JSON.stringify(dbA)
    );
    const overviewAStopped = findItem(await overviewOf(), userAId);
    check("Admin overview after stop: no location, share_state 'stopped'", overviewAStopped?.share_active === false && overviewAStopped?.share_state === "stopped" && overviewAStopped?.last_lat === null && overviewAStopped?.last_lng === null && overviewAStopped?.location_updated_at === null, JSON.stringify(overviewAStopped));
    const moveAfterStop = await api(tokenA, "POST", "/api/safety/share/location", { latitude: -6.22, longitude: 106.83, accuracy: 9 });
    check("Location update after stop -> 409 SHARE_NOT_ACTIVE", moveAfterStop.status === 409 && code(moveAfterStop) === "SHARE_NOT_ACTIVE", info(moveAfterStop));

    // Expiry path: start a share for B, then move its window into the past (service role), and verify lazy sync.
    const startB = await api(tokenB, "POST", "/api/safety/share/start", { ...baseShare, group_label: "Bus 4", latitude: -6.4, longitude: 106.7, accuracy: 15 });
    check("User B can start a consented share -> 201", startB.status === 201, info(startB));
    const overviewBShared = findItem(await overviewOf(), userBId);
    check("Admin overview shows B's location while active", overviewBShared?.share_active === true && overviewBShared?.last_lat === -6.4 && overviewBShared?.last_lng === 106.7, JSON.stringify(overviewBShared));
    const nowIso = new Date();
    const pastStart = new Date(nowIso.getTime() - 2 * 60 * 60 * 1000).toISOString();
    const pastEnd = new Date(nowIso.getTime() - 60 * 60 * 1000).toISOString();
    const expireB = await serviceRest(sb, serviceKey, "PATCH", `safety_shares?user_id=eq.${userBId}`, { share_started_at: pastStart, share_expires_at: pastEnd });
    check("Test fixture: moved B's share window into the past", expireB.ok, info(expireB));
    const meBExpired = r(await api(tokenB, "GET", "/api/safety/me"));
    check("Expired share is detected on read: inactive, last_state 'expired', no location exposed", meBExpired.share?.active === false && meBExpired.share?.last_state === "expired" && meBExpired.share?.location_updated_at === null && meBExpired.share?.accuracy_m === null, JSON.stringify(meBExpired));
    const dbB = (await serviceRest(sb, serviceKey, "GET", `safety_shares?user_id=eq.${userBId}&select=last_lat,last_lng,accuracy_m,location_updated_at,share_stop_reason`)).data?.[0] || {};
    check("DB after expiry: coordinates cleared and stop reason 'expired'", dbB.last_lat === null && dbB.last_lng === null && dbB.accuracy_m === null && dbB.location_updated_at === null && dbB.share_stop_reason === "expired", JSON.stringify(dbB));
    const overviewBExpired = findItem(await overviewOf(), userBId);
    check("Admin overview after expiry: share_state 'expired' and no location", overviewBExpired?.share_active === false && overviewBExpired?.share_state === "expired" && overviewBExpired?.last_lat === null && overviewBExpired?.last_lng === null && overviewBExpired?.location_updated_at === null, JSON.stringify(overviewBExpired));
    const moveAfterExpiry = await api(tokenB, "POST", "/api/safety/share/location", { latitude: -6.41, longitude: 106.71, accuracy: 15 });
    check("Location update after expiry -> 409 SHARE_NOT_ACTIVE", moveAfterExpiry.status === 409 && code(moveAfterExpiry) === "SHARE_NOT_ACTIVE", info(moveAfterExpiry));
    const restartAfterStop = await api(tokenA, "POST", "/api/safety/share/start", { ...baseShare, duration_minutes: 30, latitude: -6.25, longitude: 106.85 });
    check("Participant can start a fresh share after stopping -> 201", restartAfterStop.status === 201, info(restartAfterStop));
    const freshA = r(await api(tokenA, "GET", "/api/safety/me"));
    check("Fresh share is active again with a new expiry", freshA.share?.active === true && freshA.share?.expires_at !== null, JSON.stringify(freshA.share));
    await api(tokenA, "POST", "/api/safety/share/stop", {});

    // Rate limit on share start (20 per 10 minutes per user; 429 keeps Retry-After).
    let first429 = null;
    let retryAfter = null;
    for (let i = 0; i < 26; i += 1) {
      const res = await api(tokenB, "POST", "/api/safety/share/start", { ...baseShare, consent: false });
      if (res.status === 429) {
        first429 = i + 1;
        retryAfter = res.headers?.get("retry-after");
        break;
      }
    }
    check("Burst above the share-start limit triggers 429 RATE_LIMITED", first429 !== null, `first429=${first429}`);
    check("Safety 429 response includes Retry-After header", Boolean(retryAfter), `retry-after=${retryAfter}`);
  }

  // ================================================================== 7b. Secret Words
  section("Secret Words — groups, rewards, shared bank, reveals, guesses & win");
  {
    const secretSentence = "Reclium3000 juara";
    const adminId = r(await api(adminToken, "GET", "/api/profile")).profile?.id || "";

    // Admin creation validations
    const badName = await api(adminToken, "POST", "/api/secret-words/groups", { name: "", secret_sentence: secretSentence });
    check("Admin create group with empty name -> 422", badName.status === 422, info(badName));
    const shortSentence = await api(adminToken, "POST", "/api/secret-words/groups", { name: "Grup Pendek", secret_sentence: "ab" });
    check("Admin create group with fewer than 3 letters -> 422", shortSentence.status === 422, info(shortSentence));
    const noSentence = await api(adminToken, "POST", "/api/secret-words/groups", { name: "Grup Kosong" });
    check("Admin create group without secret sentence -> 422", noSentence.status === 422, info(noSentence));
    const tooLongSentence = await api(adminToken, "POST", "/api/secret-words/groups", {
      name: "Grup Terlalu Panjang",
      secret_sentence: "abcdefghij klmnopqrst u",
    });
    check(
      "Admin create group with more than 20 hidden chars -> 422 mentioning 20",
      tooLongSentence.status === 422 && /20/.test(r(tooLongSentence).error?.message || ""),
      info(tooLongSentence)
    );
    const maxOk = await api(adminToken, "POST", "/api/secret-words/groups", {
      name: `[SECURITY TEST ${runId}] Grup 20`,
      secret_sentence: "Abcde fghij klmno pqrst",
    });
    const maxOkId = r(maxOk).group?.id || "";
    if (maxOkId) await api(adminToken, "DELETE", `/api/secret-words/groups/${maxOkId}`);
    check(
      "Admin can create a sentence with exactly 20 hidden chars (201)",
      maxOk.status === 201 && !!maxOkId && r(maxOk).group?.secret_sentence === "Abcde fghij klmno pqrst",
      info(maxOk)
    );

    const created1 = await api(adminToken, "POST", "/api/secret-words/groups", {
      name: `[SECURITY TEST ${runId}] Grup Utama`,
      secret_sentence: `  ${secretSentence.replace(/ /g, "   ")}  `,
    });
    const group1Id = r(created1).group?.id || "";
    if (group1Id) secretGroupIds.push(group1Id);
    check(
      "Admin creates Secret Words group with normalized secret sentence (201)",
      created1.status === 201 && !!group1Id && r(created1).group.secret_sentence === secretSentence,
      info(created1)
    );
    const group1Name = r(created1).group?.name || "";

    const created2 = await api(adminToken, "POST", "/api/secret-words/groups", {
      name: `[SECURITY TEST ${runId}] Grup Posisi`,
      secret_sentence: "Sementara untuk uji",
    });
    const group2Id = r(created2).group?.id || "";
    if (group2Id) secretGroupIds.push(group2Id);
    check("Admin creates second Secret Words group (201)", created2.status === 201 && !!group2Id, info(created2));
    const tooLongEdit = await api(adminToken, "PUT", `/api/secret-words/groups/${group2Id}`, {
      secret_sentence: "abcdefghij klmnopqrst u",
    });
    check("Admin edit with more than 20 hidden chars -> 422", tooLongEdit.status === 422, info(tooLongEdit));
    const edited2 = await api(adminToken, "PUT", `/api/secret-words/groups/${group2Id}`, {
      name: `[SECURITY TEST ${runId}] Grup Posisi A`,
      secret_sentence: "  A   A A ",
    });
    check(
      "Inactive group sentence & name can be edited before any activity",
      edited2.status === 200 && r(edited2).group?.secret_sentence === "A A A",
      info(edited2)
    );
    const dbLongSentence = await serviceRest(sb, serviceKey, "POST", "secret_groups", {
      name: `[SECURITY TEST ${runId}] Direct Long`,
      secret_sentence: "abcdefghij klmnopqrst u",
    });
    check(
      "DB constraint rejects >20 hidden chars even on direct service_role insert",
      !dbLongSentence.ok && String(dbLongSentence.text || dbLongSentence.data?.message || "").includes("secret_groups_sentence_max_hidden_chars"),
      info(dbLongSentence)
    );

    const created3 = await api(adminToken, "POST", "/api/secret-words/groups", {
      name: `[SECURITY TEST ${runId}] Grup Hapus`,
      secret_sentence: "Sementara saja",
    });
    const group3Id = r(created3).group?.id || "";
    if (group3Id) secretGroupIds.push(group3Id);
    const deleted3 = await api(adminToken, "DELETE", `/api/secret-words/groups/${group3Id}`);
    check("Admin deletes an unused group (200)", deleted3.status === 200 && r(deleted3).ok === true, info(deleted3));

    // Membership
    const addA = await api(adminToken, "POST", `/api/secret-words/groups/${group1Id}/members`, { user_id: userAId });
    check("Admin adds participant A to group 1 (201)", addA.status === 201 && r(addA).member?.user_id === userAId, info(addA));
    const addADup = await api(adminToken, "POST", `/api/secret-words/groups/${group1Id}/members`, { user_id: userAId });
    check("Adding the same member again -> 409 ALREADY_MEMBER", addADup.status === 409 && code(addADup) === "ALREADY_MEMBER", info(addADup));
    const addAdmin = await api(adminToken, "POST", `/api/secret-words/groups/${group1Id}/members`, { user_id: adminId });
    check("Admin account cannot be added as participant member -> 404", addAdmin.status === 404, info(addAdmin));
    const addB = await api(adminToken, "POST", `/api/secret-words/groups/${group1Id}/members`, { user_id: userBId });
    check("Admin adds participant B to group 1 (201)", addB.status === 201 && r(addB).member?.user_id === userBId, info(addB));
    const addReg2 = await api(adminToken, "POST", `/api/secret-words/groups/${group2Id}/members`, { user_id: registeredUserId });
    check("Admin adds registrant to group 2 (201)", addReg2.status === 201, info(addReg2));
    const addReg1 = await api(adminToken, "POST", `/api/secret-words/groups/${group1Id}/members`, { user_id: registeredUserId });
    check("Participant can belong to only one group -> 409 ALREADY_IN_GROUP", addReg1.status === 409 && code(addReg1) === "ALREADY_IN_GROUP", info(addReg1));

    // Participant view before activity: hidden sentence, no leaked chars
    const meA0 = await api(tokenA, "GET", "/api/secret-words/me");
    const meA0Data = r(meA0);
    const meA0Letters = (meA0Data.tokens || []).filter((t) => t.type === "letter");
    check(
      "GET /api/secret-words/me: active group hides sentence and all letter chars",
      meA0.status === 200 &&
        meA0Data.in_group === true &&
        meA0Data.won === false &&
        meA0Data.group &&
        !("secret_sentence" in meA0Data.group) &&
        !meA0.text.includes(secretSentence) &&
        meA0Letters.length > 0 &&
        meA0Letters.every((t) => t.revealed === false && t.char === null),
      info(meA0)
    );
    const secretChars = Array.from(secretSentence);
    const digitPositions = secretChars.map((ch, idx) => ({ ch, position: idx + 1 })).filter((x) => /\d/.test(x.ch));
    const digitTokens = (meA0Data.tokens || []).filter((t) => digitPositions.some((d) => d.position === t.position));
    check(
      "Digits in the secret sentence are hidden like letters (no digits leaked while active)",
      digitPositions.length === 4 &&
        digitTokens.length === 4 &&
        digitTokens.every((t) => t.type === "letter" && t.revealed === false && t.char === null) &&
        !meA0.text.includes("Reclium3000") &&
        meA0Data.revealed?.total === countHidden(secretSentence),
      JSON.stringify({ digitTokens, revealed: meA0Data.revealed })
    );
    check(
      "New group shows empty shared bank and no pending rewards",
      meA0Data.bank?.total === 0 && meA0Data.revealed?.count === 0 && (meA0Data.pending_rewards || []).length === 0,
      JSON.stringify({ bank: meA0Data.bank, revealed: meA0Data.revealed, pending: meA0Data.pending_rewards })
    );

    // Non-member & cross-group guess isolation
    const adminGuess = await api(adminToken, "POST", "/api/secret-words/guess", { guess: secretSentence });
    check("Non-member guess -> 403 NOT_IN_GROUP", adminGuess.status === 403 && code(adminGuess) === "NOT_IN_GROUP", info(adminGuess));
    const regCrossGuess = await api(regToken, "POST", "/api/secret-words/guess", { guess: secretSentence });
    check(
      "Member of another group cannot win group 1 by guessing its sentence",
      regCrossGuess.status === 200 && r(regCrossGuess).correct === false && r(regCrossGuess).state?.won === false,
      info(regCrossGuess)
    );
    const wrongGuessA = await api(tokenA, "POST", "/api/secret-words/guess", { guess: "Tebakan yang pasti salah" });
    check(
      "Wrong guess returns correct=false with no-penalty message",
      wrongGuessA.status === 200 && r(wrongGuessA).correct === false && /tidak|belum/i.test(r(wrongGuessA).message || ""),
      info(wrongGuessA)
    );

    // Attempts helper + sessions
    const completeAttempt = async (token, sessionId) => {
      const started = await api(token, "POST", "/api/attempts/start", { session_id: sessionId });
      const attemptId = r(started).attempt_id;
      if (!attemptId) return { started, attemptId: "", submit: started };
      const detail = r(await api(token, "GET", `/api/attempts/${attemptId}`));
      const q = (detail.questions || [])[0];
      const opt = q?.options?.[0];
      if (q && opt) {
        await api(token, "PUT", `/api/attempts/${attemptId}/answers`, { answers: [{ question_id: q.id, option_id: opt.id }] });
      }
      const submit = await api(token, "POST", `/api/attempts/${attemptId}/submit`);
      return { started, attemptId, submit };
    };

    const swSessionA = await createOpenSession(`[SECURITY TEST ${runId}] SW A`, { maxAttempts: 1 });
    const swSessionB = await createOpenSession(`[SECURITY TEST ${runId}] SW B`, { maxAttempts: 1 });
    const swSessionA2 = await createOpenSession(`[SECURITY TEST ${runId}] SW A2`, { maxAttempts: 1 });
    const swSessionPost = await createOpenSession(`[SECURITY TEST ${runId}] SW PostWin`, { maxAttempts: 1 });
    const swSessionReg = await createOpenSession(`[SECURITY TEST ${runId}] SW Reg`, { maxAttempts: 5 });

    // Attempt A -> reward on completion
    const attA = await completeAttempt(tokenA, swSessionA);
    const swA = r(attA.submit).secret_words || {};
    const rewardAId = swA.reward_id || "";
    check(
      "Completing a quiz as group member grants a pending Secret Words reward in submit response",
      attA.submit.status === 200 &&
        !!rewardAId &&
        swA.group_id === group1Id &&
        swA.group_name === group1Name &&
        Array.isArray(swA.bank_letters) &&
        swA.bank_letters.length === 0,
      info(attA.submit)
    );
    check("Submit response does not leak the secret sentence", !attA.submit.text.includes(secretSentence));
    const attAInfo = await api(tokenA, "GET", `/api/attempts/${attA.attemptId}`);
    check(
      "GET /api/attempts/:id returns the same pending reward while claimable",
      attAInfo.status === 200 && r(attAInfo).secret_words?.reward_id === rewardAId && !attAInfo.text.includes(secretSentence),
      info(attAInfo)
    );
    const dbRewardsA = (
      await serviceRest(sb, serviceKey, "GET", `secret_rewards?attempt_id=eq.${attA.attemptId}&select=id,status,group_id,user_id,choice`)
    ).data || [];
    check(
      "Exactly one pending reward row exists for the submitted attempt",
      dbRewardsA.length === 1 &&
        dbRewardsA[0].id === rewardAId &&
        dbRewardsA[0].status === "pending" &&
        dbRewardsA[0].group_id === group1Id &&
        dbRewardsA[0].user_id === userAId,
      JSON.stringify(dbRewardsA)
    );
    await api(tokenA, "POST", `/api/attempts/${attA.attemptId}/submit`);
    const dbRewardsA2 = (await serviceRest(sb, serviceKey, "GET", `secret_rewards?attempt_id=eq.${attA.attemptId}&select=id`)).data || [];
    check("Resubmitting the same attempt does not create a second reward", dbRewardsA2.length === 1, JSON.stringify(dbRewardsA2));

    const meA1 = r(await api(tokenA, "GET", "/api/secret-words/me"));
    check("Pending reward appears in GET /api/secret-words/me for its owner", (meA1.pending_rewards || []).some((x) => x.id === rewardAId), JSON.stringify(meA1.pending_rewards));

    const idorClaim = await api(tokenB, "POST", `/api/secret-words/rewards/${rewardAId}/claim`, { choice: "letter" });
    check("IDOR: member B cannot claim member A's reward -> 404 REWARD_NOT_FOUND", idorClaim.status === 404 && code(idorClaim) === "REWARD_NOT_FOUND", info(idorClaim));
    const badChoice = await api(tokenA, "POST", `/api/secret-words/rewards/${rewardAId}/claim`, { choice: "both" });
    check("Claim with invalid choice -> 422", badChoice.status === 422, info(badChoice));
    const posEmptyBank = await api(tokenA, "POST", `/api/secret-words/rewards/${rewardAId}/claim`, { choice: "position", letter: "A" });
    check("Position claim with empty bank -> 422 LETTER_NOT_IN_BANK", posEmptyBank.status === 422 && code(posEmptyBank) === "LETTER_NOT_IN_BANK", info(posEmptyBank));

    const claimLetterA = await api(tokenA, "POST", `/api/secret-words/rewards/${rewardAId}/claim`, { choice: "letter" });
    const bankLetter = r(claimLetterA).claim?.letter || "";
    const stateAfterLetterA = r(claimLetterA).state || {};
    check(
      "Claim 'letter' adds one random sentence letter to the shared bank",
      claimLetterA.status === 200 &&
        r(claimLetterA).claim?.choice === "letter" &&
        /^[A-Z]$/.test(bankLetter) &&
        secretSentence.toUpperCase().includes(bankLetter) &&
        stateAfterLetterA.bank?.total === 1 &&
        stateAfterLetterA.bank?.letters?.some((l) => l.letter === bankLetter && l.count === 1) &&
        (stateAfterLetterA.pending_rewards || []).length === 0,
      info(claimLetterA)
    );
    const dbBank = (
      await serviceRest(sb, serviceKey, "GET", `secret_letter_bank?group_id=eq.${group1Id}&select=id,letter,source_attempt_id,awarded_by`)
    ).data || [];
    check(
      "Bank row stored with source attempt and awarding user",
      dbBank.length === 1 && dbBank[0].letter === bankLetter && dbBank[0].source_attempt_id === attA.attemptId && dbBank[0].awarded_by === userAId,
      JSON.stringify(dbBank)
    );
    const dbClaimedA =
      (await serviceRest(sb, serviceKey, "GET", `secret_rewards?id=eq.${rewardAId}&select=status,choice,letter_id,claimed_at`)).data?.[0] || {};
    check(
      "Reward row marked claimed with letter choice and bank link",
      dbClaimedA.status === "claimed" && dbClaimedA.choice === "letter" && dbClaimedA.letter_id === dbBank[0]?.id && !!dbClaimedA.claimed_at,
      JSON.stringify(dbClaimedA)
    );
    const claimTwice = await api(tokenA, "POST", `/api/secret-words/rewards/${rewardAId}/claim`, { choice: "letter" });
    check("Claiming the same reward twice -> 409 REWARD_ALREADY_CLAIMED", claimTwice.status === 409 && code(claimTwice) === "REWARD_ALREADY_CLAIMED", info(claimTwice));
    const attAAfter = await api(tokenA, "GET", `/api/attempts/${attA.attemptId}`);
    check("Claimed attempt's GET no longer advertises a pending reward", attAAfter.status === 200 && r(attAAfter).secret_words === null, info(attAAfter));

    const meB1 = await api(tokenB, "GET", "/api/secret-words/me");
    const meB1Data = r(meB1);
    check(
      "Shared bank letter is visible to other group members without leaking unrevealed chars",
      meB1.status === 200 &&
        meB1Data.bank?.total === 1 &&
        meB1Data.bank?.letters?.[0]?.letter === bankLetter &&
        meB1Data.revealed?.count === 0 &&
        !("secret_sentence" in (meB1Data.group || {})) &&
        !meB1.text.includes(secretSentence) &&
        (meB1Data.tokens || []).filter((t) => t.type === "letter").every((t) => t.revealed === false && t.char === null),
      info(meB1)
    );

    // Attempt B -> position claim using the shared bank letter
    const attB = await completeAttempt(tokenB, swSessionB);
    const swB = r(attB.submit).secret_words || {};
    const rewardBId = swB.reward_id || "";
    check(
      "Second member's completed quiz gets own reward with shared bank letters listed",
      attB.submit.status === 200 && !!rewardBId && rewardBId !== rewardAId && (swB.bank_letters || []).includes(bankLetter),
      info(attB.submit)
    );
    const notInBankLetter = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("").find((ch) => ch !== bankLetter) || "Z";
    const claimNotInBank = await api(tokenB, "POST", `/api/secret-words/rewards/${rewardBId}/claim`, { choice: "position", letter: notInBankLetter });
    check("Position claim with a letter not in the bank -> 422 LETTER_NOT_IN_BANK", claimNotInBank.status === 422 && code(claimNotInBank) === "LETTER_NOT_IN_BANK", info(claimNotInBank));
    const badLetterClaim = await api(tokenB, "POST", `/api/secret-words/rewards/${rewardBId}/claim`, { choice: "position", letter: "1" });
    check("Position claim with non-letter -> 422", badLetterClaim.status === 422, info(badLetterClaim));

    const sentenceChars = Array.from(secretSentence);
    const claimPosB = await api(tokenB, "POST", `/api/secret-words/rewards/${rewardBId}/claim`, { choice: "position", letter: bankLetter.toLowerCase() });
    const claimPosData = r(claimPosB).claim || {};
    const posBNumber = Number(claimPosData.position);
    const expectedCharAtPos = sentenceChars[posBNumber - 1] || "";
    const stateAfterPosB = r(claimPosB).state || {};
    const revealedToken = (stateAfterPosB.tokens || []).find((t) => t.type === "letter" && t.position === posBNumber);
    check(
      "Claim 'position' reveals one unrevealed position of the chosen bank letter",
      claimPosB.status === 200 &&
        claimPosData.choice === "position" &&
        claimPosData.letter === bankLetter &&
        Number.isInteger(posBNumber) &&
        posBNumber >= 1 &&
        posBNumber <= sentenceChars.length &&
        expectedCharAtPos.toUpperCase() === bankLetter &&
        stateAfterPosB.revealed?.count === 1 &&
        stateAfterPosB.revealed?.positions?.[0]?.position === posBNumber &&
        revealedToken?.revealed === true &&
        revealedToken?.char === expectedCharAtPos,
      `${info(claimPosB)} expectedChar=${expectedCharAtPos}`
    );
    const dbRevealed = (
      await serviceRest(sb, serviceKey, "GET", `secret_revealed_positions?group_id=eq.${group1Id}&select=position,letter,reward_id`)
    ).data || [];
    check(
      "Revealed position row stored once and linked to the claimed reward",
      dbRevealed.length === 1 && dbRevealed[0].position === posBNumber && dbRevealed[0].letter?.toUpperCase() === bankLetter && dbRevealed[0].reward_id === rewardBId,
      JSON.stringify(dbRevealed)
    );
    const meA2 = r(await api(tokenA, "GET", "/api/secret-words/me"));
    check(
      "Revealed position is shared with the other member",
      meA2.revealed?.count === 1 &&
        meA2.revealed?.positions?.[0]?.position === posBNumber &&
        meA2.tokens?.find((t) => t.type === "letter" && t.position === posBNumber)?.revealed === true,
      JSON.stringify(meA2.revealed)
    );
    const attBAfter = await api(tokenB, "GET", `/api/attempts/${attB.attemptId}`);
    check("Claimed B attempt no longer returns secret_words payload", attBAfter.status === 200 && r(attBAfter).secret_words === null, info(attBAfter));

    // Sentence lock after activity (group 1) while name stays editable
    const lockedSentence = await api(adminToken, "PUT", `/api/secret-words/groups/${group1Id}`, { secret_sentence: "Kalimat baru dilarang" });
    check("Sentence edit after reward activity -> 409 SECRET_SENTENCE_LOCKED", lockedSentence.status === 409 && code(lockedSentence) === "SECRET_SENTENCE_LOCKED", info(lockedSentence));
    const renamed1 = await api(adminToken, "PUT", `/api/secret-words/groups/${group1Id}`, { name: `${group1Name} Baru` });
    check(
      "Group name stays editable after activity and sentence is unchanged",
      renamed1.status === 200 && r(renamed1).group?.name === `${group1Name} Baru` && r(renamed1).group?.secret_sentence === secretSentence,
      info(renamed1)
    );
    const directLockPatch = await serviceRest(sb, serviceKey, "PATCH", `secret_groups?id=eq.${group1Id}`, { secret_sentence: "Paksa ubah kalimat" });
    check(
      "DB trigger blocks even service_role sentence changes once active",
      !directLockPatch.ok && String(directLockPatch.text || directLockPatch.data?.message || "").includes("SECRET_SENTENCE_LOCKED"),
      info(directLockPatch)
    );

    // Group 2: exhaust all positions of the only bank letter (A A A) -> NO_UNREVEALED_POSITION
    const regRewards = [];
    for (let i = 0; i < 5; i += 1) {
      const att = await completeAttempt(regToken, swSessionReg);
      regRewards.push(r(att.submit).secret_words?.reward_id || "");
    }
    check("Member of group 2 earns 5 rewards from 5 completed attempts (maxAttempts 5)", regRewards.every(Boolean) && new Set(regRewards).size === 5, JSON.stringify(regRewards));
    const regLetterClaim = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[0]}/claim`, { choice: "letter" });
    check(
      "Group 2 letter claim yields only 'A' with count 1 in bank",
      regLetterClaim.status === 200 && r(regLetterClaim).claim?.letter === "A" && r(regLetterClaim).state?.bank?.total === 1,
      info(regLetterClaim)
    );
    const regPos1 = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[1]}/claim`, { choice: "position", letter: "A" });
    const regPos2 = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[2]}/claim`, { choice: "position", letter: "A" });
    const regPos3 = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[3]}/claim`, { choice: "position", letter: "A" });
    const regPositions = [regPos1, regPos2, regPos3].map((res) => Number(r(res).claim?.position));
    check(
      "Three position claims reveal three distinct positions of 'A A A' until all letters are open",
      [regPos1, regPos2, regPos3].every((res) => res.status === 200 && r(res).claim?.choice === "position") &&
        new Set(regPositions).size === 3 &&
        regPositions.every((p) => p >= 1 && p <= Array.from("A A A").length && Array.from("A A A")[p - 1]?.toUpperCase() === "A") &&
        r(regPos3).state?.revealed?.count === 3,
      `${regPositions.join(",")} ${info(regPos3)}`
    );
    const regPos4 = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[4]}/claim`, { choice: "position", letter: "A" });
    check("Position claim when all positions of the letter are revealed -> 409 NO_UNREVEALED_POSITION", regPos4.status === 409 && code(regPos4) === "NO_UNREVEALED_POSITION", info(regPos4));
    const dbRegPending = (await serviceRest(sb, serviceKey, "GET", `secret_rewards?id=eq.${regRewards[4]}&select=status,choice`)).data?.[0] || {};
    check("Failed position claim does not consume the reward (still pending)", dbRegPending.status === "pending" && dbRegPending.choice === null, JSON.stringify(dbRegPending));

    const g2Locked = await api(adminToken, "PUT", `/api/secret-words/groups/${group2Id}`, { secret_sentence: "B B B" });
    check("Group 2 sentence also locked after activity -> 409 SECRET_SENTENCE_LOCKED", g2Locked.status === 409 && code(g2Locked) === "SECRET_SENTENCE_LOCKED", info(g2Locked));
    const g2Rename = await api(adminToken, "PUT", `/api/secret-words/groups/${group2Id}`, { name: "Grup Posisi A Diubah" });
    check("Group 2 can still be renamed without touching the locked sentence", g2Rename.status === 200 && r(g2Rename).group?.secret_sentence === "A A A", info(g2Rename));

    // Removing a member cancels only their pending rewards; shared bank/reveals stay
    const removeReg = await api(adminToken, "DELETE", `/api/secret-words/groups/${group2Id}/members/${registeredUserId}`);
    check("Admin removes member from group 2 -> 200", removeReg.status === 200 && r(removeReg).ok === true, info(removeReg));
    const dbRegAfterRemove = (
      await serviceRest(sb, serviceKey, "GET", `secret_rewards?group_id=eq.${group2Id}&user_id=eq.${registeredUserId}&select=id,status`)
    ).data || [];
    check(
      "Removed member's pending reward is deleted; claimed history stays",
      dbRegAfterRemove.length === 4 && dbRegAfterRemove.every((x) => x.status === "claimed"),
      JSON.stringify(dbRegAfterRemove)
    );
    const regMeAfterRemove = r(await api(regToken, "GET", "/api/secret-words/me"));
    check("Removed member sees in_group=false", regMeAfterRemove.in_group === false, JSON.stringify(regMeAfterRemove));
    const regClaimAfterRemove = await api(regToken, "POST", `/api/secret-words/rewards/${regRewards[4]}/claim`, { choice: "letter" });
    check("Removed member cannot claim the deleted pending reward -> 404", regClaimAfterRemove.status === 404 && code(regClaimAfterRemove) === "REWARD_NOT_FOUND", info(regClaimAfterRemove));

    // Pending reward before win -> wrong guess keeps it -> correct normalized guess wins, reveals, voids pending
    const attA2 = await completeAttempt(tokenA, swSessionA2);
    const rewardA2Id = r(attA2.submit).secret_words?.reward_id || "";
    check("Third attempt A earns a pending reward to be voided on win", attA2.submit.status === 200 && !!rewardA2Id, info(attA2.submit));
    const wrongBeforeWin = await api(tokenA, "POST", "/api/secret-words/guess", { guess: `${secretSentence} salah` });
    const meAAfterWrong = r(await api(tokenA, "GET", "/api/secret-words/me"));
    check(
      "Wrong guess has no penalty: reward, bank and reveals unchanged",
      wrongBeforeWin.status === 200 &&
        r(wrongBeforeWin).correct === false &&
        (meAAfterWrong.pending_rewards || []).some((x) => x.id === rewardA2Id) &&
        meAAfterWrong.bank?.total === 1 &&
        meAAfterWrong.revealed?.count === 1 &&
        meAAfterWrong.won === false,
      JSON.stringify({ wrong: r(wrongBeforeWin), pending: meAAfterWrong.pending_rewards })
    );

    const normalizedGuess = "  rECLIUM3000   JUARA  ";
    const winGuessA = await api(tokenA, "POST", "/api/secret-words/guess", { guess: normalizedGuess });
    const winData = r(winGuessA);
    const wonLetterTokens = (winData.state?.tokens || []).filter((t) => t.type === "letter");
    const expectedLettersOnly = Array.from(secretSentence).filter((ch) => /[\p{L}\p{N}]/u.test(ch)).join("");
    check(
      "Correct guess (case/whitespace-insensitive) wins the group and reveals the sentence",
      winGuessA.status === 200 &&
        winData.correct === true &&
        winData.already_won === false &&
        winData.sentence === secretSentence &&
        winData.state?.won === true &&
        winData.state?.group?.secret_sentence === secretSentence &&
        wonLetterTokens.length === expectedLettersOnly.length &&
        wonLetterTokens.every((t) => t.revealed === true && typeof t.char === "string" && t.char.length === 1) &&
        wonLetterTokens.map((t) => t.char).join("") === expectedLettersOnly,
      info(winGuessA)
    );
    check("Win voids pending rewards in the participant state", (winData.state?.pending_rewards || []).length === 0, JSON.stringify(winData.state?.pending_rewards));
    const dbGroup1AfterWin =
      (await serviceRest(sb, serviceKey, "GET", `secret_groups?id=eq.${group1Id}&select=status,won_by,won_at,winning_guess,secret_sentence`)).data?.[0] || {};
    check(
      "DB: group marked won by A with winning guess preserved",
      dbGroup1AfterWin.status === "won" && dbGroup1AfterWin.won_by === userAId && !!dbGroup1AfterWin.won_at && dbGroup1AfterWin.winning_guess === normalizedGuess.trim(),
      JSON.stringify(dbGroup1AfterWin)
    );
    const dbPendingAfterWin = (await serviceRest(sb, serviceKey, "GET", `secret_rewards?group_id=eq.${group1Id}&select=id,status`)).data || [];
    check("DB: pending reward deleted on win while claimed history remains", dbPendingAfterWin.length === 2 && dbPendingAfterWin.every((x) => x.status === "claimed"), JSON.stringify(dbPendingAfterWin));
    const claimVoided = await api(tokenA, "POST", `/api/secret-words/rewards/${rewardA2Id}/claim`, { choice: "letter" });
    check("Voided pending reward can no longer be claimed -> 404 REWARD_NOT_FOUND", claimVoided.status === 404 && code(claimVoided) === "REWARD_NOT_FOUND", info(claimVoided));
    const attA2AfterWin = await api(tokenA, "GET", `/api/attempts/${attA2.attemptId}`);
    check("Attempt response after win no longer advertises the voided reward", attA2AfterWin.status === 200 && r(attA2AfterWin).secret_words === null, info(attA2AfterWin));

    const meBWin = r(await api(tokenB, "GET", "/api/secret-words/me"));
    check(
      "All group members see the revealed sentence and winner after the win",
      meBWin.won === true &&
        meBWin.group?.secret_sentence === secretSentence &&
        (meBWin.tokens || []).filter((t) => t.type === "letter").every((t) => t.revealed === true && !!t.char) &&
        meBWin.group?.winner?.id === userAId,
      JSON.stringify(meBWin.group)
    );
    const bGuessAfterWin = await api(tokenB, "POST", "/api/secret-words/guess", { guess: "apa saja" });
    check(
      "Guess after win returns already_won=true with sentence, without changing winner",
      bGuessAfterWin.status === 200 && r(bGuessAfterWin).correct === true && r(bGuessAfterWin).already_won === true && r(bGuessAfterWin).sentence === secretSentence,
      info(bGuessAfterWin)
    );
    const lockedAfterWin = await api(adminToken, "PUT", `/api/secret-words/groups/${group1Id}`, { secret_sentence: "Kalimat sesudah menang" });
    check("Sentence edit after win -> 409 SECRET_SENTENCE_LOCKED", lockedAfterWin.status === 409 && code(lockedAfterWin) === "SECRET_SENTENCE_LOCKED", info(lockedAfterWin));

    // Post-win completions must not grant rewards
    const attPost = await completeAttempt(tokenB, swSessionPost);
    check("Completing a quiz after the group won grants no reward", attPost.submit.status === 200 && r(attPost.submit).secret_words === null, info(attPost.submit));
    const dbPostRewards = (await serviceRest(sb, serviceKey, "GET", `secret_rewards?attempt_id=eq.${attPost.attemptId}&select=id`)).data || [];
    check("No secret_rewards row created for post-win attempt", dbPostRewards.length === 0, JSON.stringify(dbPostRewards));

    // Removing B after win keeps shared bank/reveals and admin visibility
    const removeB = await api(adminToken, "DELETE", `/api/secret-words/groups/${group1Id}/members/${userBId}`);
    check("Admin removes B from won group -> 200", removeB.status === 200 && r(removeB).ok === true, info(removeB));
    const meBOut = r(await api(tokenB, "GET", "/api/secret-words/me"));
    check("Removed member no longer sees group state (in_group=false)", meBOut.in_group === false, JSON.stringify(meBOut));
    const bGuessOut = await api(tokenB, "POST", "/api/secret-words/guess", { guess: secretSentence });
    check("Removed member cannot guess group sentence -> 403 NOT_IN_GROUP", bGuessOut.status === 403 && code(bGuessOut) === "NOT_IN_GROUP", info(bGuessOut));

    const adminGroups = await api(adminToken, "GET", "/api/secret-words/groups");
    const adminGroup1 = (r(adminGroups).groups || []).find((g) => g.id === group1Id);
    check(
      "Admin group list shows won status, winner, bank, reveals, rewards and members",
      adminGroups.status === 200 &&
        adminGroup1?.status === "won" &&
        adminGroup1?.secret_sentence === secretSentence &&
        adminGroup1?.winner?.id === userAId &&
        adminGroup1?.bank?.total === 1 &&
        adminGroup1?.revealed_count === 1 &&
        adminGroup1?.rewards?.total === 2 &&
        adminGroup1?.rewards?.pending === 0 &&
        adminGroup1?.rewards?.letter_claims === 1 &&
        adminGroup1?.rewards?.position_claims === 1 &&
        adminGroup1?.member_count === 1,
      JSON.stringify(adminGroup1)
    );
    const adminGroupNames = (r(adminGroups).groups || []).map((g) => g.id);
    check("Deleted group 3 is absent from admin list", !adminGroupNames.includes(group3Id), JSON.stringify(adminGroupNames));
    const adminParticipants = r(adminGroups).participants || [];
    const partA = adminParticipants.find((p) => p.id === userAId);
    const partB = adminParticipants.find((p) => p.id === userBId);
    check("Admin participant list maps A to group 1 and B to no group", partA?.group_id === group1Id && partB?.group_id === null, JSON.stringify({ partA, partB }));

    // Direct PostgREST/RPC access denied for all Secret Words tables & functions
    const swTables = ["secret_groups", "secret_group_members", "secret_letter_bank", "secret_rewards", "secret_revealed_positions"];
    for (const table of swTables) {
      const res = await sbAs(tokenA, "GET", `${table}?select=*`);
      check(`Direct PostgREST read of ${table} denied for participants`, [401, 403].includes(res.status) && !res.ok, info(res));
    }
    for (const table of swTables) {
      const res = await httpJson(`${sb}/rest/v1/${table}?select=*`, { apikey: anonKey });
      check(`Anon key cannot read ${table}`, [401, 403].includes(res.status) && !res.ok, info(res));
    }
    const directInsertGroup = await sbAs(tokenA, "POST", "secret_groups", { name: "Hack", secret_sentence: "Hack hack hack" });
    check("Participant cannot insert secret_groups directly", [401, 403].includes(directInsertGroup.status), info(directInsertGroup));
    const directInsertReward = await sbAs(tokenA, "POST", "secret_rewards", { group_id: group1Id, user_id: userAId, attempt_id: RANDOM_UUID });
    check("Participant cannot insert secret_rewards directly", [401, 403].includes(directInsertReward.status), info(directInsertReward));
    const directClaimRpc = await sbAs(tokenA, "POST", "rpc/secret_claim_reward", { p_reward_id: RANDOM_UUID, p_user_id: userAId, p_choice: "letter" });
    check("Participant cannot execute secret_claim_reward RPC directly", [401, 403, 404].includes(directClaimRpc.status) && !directClaimRpc.ok, info(directClaimRpc));
    const directGuessRpc = await sbAs(tokenA, "POST", "rpc/secret_guess_sentence", { p_user_id: userAId, p_guess: secretSentence });
    check("Participant cannot execute secret_guess_sentence RPC directly", [401, 403, 404].includes(directGuessRpc.status) && !directGuessRpc.ok, info(directGuessRpc));
    check("Admin Secret Words response never contains the service role key", !adminGroups.text.includes(serviceKey));

    // Rate limit sentence guesses for a participant (20 per minute).
    // Issues the burst concurrently so a slow per-request round trip cannot
    // spread the requests across two fixed windows.
    const guessBurst = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        api(tokenA, "POST", "/api/secret-words/guess", { guess: `Tebakan beruntun ${i}` })
      )
    );
    const guessLimited = guessBurst.find((res) => res.status === 429);
    const guessRetryAfter = guessLimited ? guessLimited.headers?.get("retry-after") : null;
    check(
      "Guess burst above the per-user limit triggers 429 RATE_LIMITED",
      Boolean(guessLimited) && guessBurst.some((res) => res.status === 200),
      `statuses=${guessBurst.map((res) => res.status).join(",")}`
    );
    check("Guess 429 includes Retry-After header", Boolean(guessRetryAfter), `retry-after=${guessRetryAfter}`);
  }

  // ================================================================== 8. Rate limiting (durable DB-backed fixed window)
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
    if (secretGroupIds.length) await serviceRest(sb, serviceKey, "DELETE", `secret_groups?id=in.(${secretGroupIds.join(",")})`);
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
