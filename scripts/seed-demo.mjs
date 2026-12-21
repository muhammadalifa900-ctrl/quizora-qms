#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — seed demo content through the real API
   Creates (idempotently) a published demo quiz, one open manual session and
   one upcoming scheduled session, using the administrator account.
   Usage: npm run seed-demo   (requires BASE_URL, SUPABASE_*, ADMIN_* in .env)
   ========================================================================== */
import { loadEnv, requireEnv, trimUrl, signInWithPassword, httpJson, apiError } from "./lib/common.mjs";

loadEnv();
const env = requireEnv([
  "BASE_URL",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "ADMIN_EMAIL",
  "ADMIN_PASSWORD",
]);
const base = trimUrl(env.BASE_URL);
const supabaseUrl = trimUrl(env.SUPABASE_URL);
const anonKey = env.SUPABASE_ANON_KEY;

const DEMO_TITLE = "Pengetahuan Umum: Dasar Komputer";
const MANUAL_TITLE = "Sesi Latihan: Pengetahuan Umum";
const SCHEDULED_TITLE = "Sesi Terjadwal: Pengetahuan Umum";

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exit(1);
}

const login = await signInWithPassword(supabaseUrl, anonKey, env.ADMIN_EMAIL, env.ADMIN_PASSWORD);
if (!login.ok) fail(`Login admin gagal (${base}): ${login.error}`);

let token = login.data.access_token;
async function api(method, path, body) {
  const res = await httpJson(`${base}${path}`, { method, token, body });
  if (res.status === 401 && res.data?.error?.code === "UNAUTHENTICATED") {
    fail("Token admin ditolak oleh API. Periksa SUPABASE_URL / ANON_KEY di server.");
  }
  return res;
}
function expectOk(res, label, allowed = [200, 201]) {
  if (!allowed.includes(res.status)) fail(`${label} gagal: ${apiError(res)}`);
  return res.data;
}

// 0. Confirm the API is reachable and the account is an admin.
const health = await httpJson(`${base}/api/config`);
if (!health.ok) fail(`API tidak dapat dihubungi di ${base}/api/config. Jalankan "netlify dev" atau arahkan BASE_URL ke situs yang sudah dideploy.`);
const me = expectOk(await api("GET", "/api/profile"), "GET /api/profile");
if (me.profile?.role !== "admin") fail("ADMIN_EMAIL bukan akun administrator. Jalankan dulu: npm run bootstrap-admin");

const demoQuestions = [
  {
    prompt: "Apa kepanjangan dari CPU?",
    points: 10,
    options: [
      { text: "Central Processing Unit", is_correct: true },
      { text: "Computer Personal Unit", is_correct: false },
      { text: "Central Program Utility", is_correct: false },
      { text: "Control Processing User", is_correct: false },
    ],
  },
  {
    prompt: "Protokol yang digunakan untuk menjelajahi web secara aman (terenkripsi) adalah...",
    points: 10,
    options: [
      { text: "HTTP", is_correct: false },
      { text: "HTTPS", is_correct: true },
      { text: "FTP", is_correct: false },
      { text: "SMTP", is_correct: false },
    ],
  },
  {
    prompt: "Manakah yang termasuk praktik kata sandi yang baik?",
    points: 10,
    options: [
      { text: "Menggunakan kata sandi yang sama di semua akun", is_correct: false },
      { text: "Kombinasi panjang, unik, dan autentikasi dua faktor", is_correct: true },
      { text: "Menuliskan kata sandi di kertas yang ditempel di monitor", is_correct: false },
      { text: "Menggunakan tanggal lahir sebagai kata sandi", is_correct: false },
    ],
  },
];

/* ------------------------------------------------------------------ 1. Demo quiz */
let quiz = null;
const quizList = expectOk(
  await api("GET", `/api/quizzes?search=${encodeURIComponent(DEMO_TITLE)}&limit=50`),
  "GET /api/quizzes"
);
const existingQuiz = (quizList.items || []).find((q) => q.title === DEMO_TITLE);

if (!existingQuiz) {
  const created = expectOk(
    await api("POST", "/api/quizzes", {
      title: DEMO_TITLE,
      description: "Uji pemahaman dasar seputar komputer, jaringan, dan keamanan digital.",
      instructions:
        "Baca setiap pertanyaan dengan teliti. Setiap jawaban benar bernilai 10 poin. Waktu pengerjaan mengikuti batas sesi.",
      questions: demoQuestions,
    }),
    "POST /api/quizzes"
  );
  quiz = created.quiz;
  console.log(`[OK]   Quiz demo dibuat: ${quiz.id}`);
} else {
  quiz = existingQuiz;
  console.log(`[OK]   Quiz demo sudah ada: ${quiz.id}`);
}

if (quiz.status === "draft") {
  const updated = expectOk(
    await api("PUT", `/api/quizzes/${quiz.id}`, {
      title: DEMO_TITLE,
      description: "Uji pemahaman dasar seputar komputer, jaringan, dan keamanan digital.",
      instructions:
        "Baca setiap pertanyaan dengan teliti. Setiap jawaban benar bernilai 10 poin. Waktu pengerjaan mengikuti batas sesi.",
      questions: demoQuestions,
    }),
    "PUT /api/quizzes/:id"
  );
  quiz = updated.quiz;
  console.log("[OK]   Konten quiz draft diperbarui.");
}
if (quiz.status !== "published") {
  const published = expectOk(await api("POST", `/api/quizzes/${quiz.id}/publish`), "POST /api/quizzes/:id/publish");
  quiz = published.quiz;
  console.log(`[OK]   Quiz dipublikasikan (${quiz.question_count} pertanyaan, ${quiz.total_points} poin).`);
} else {
  console.log("[OK]   Quiz sudah berstatus published.");
}

/* ------------------------------------------------------------------ 2. Sessions */
const sessionList = expectOk(await api("GET", "/api/sessions?limit=100"), "GET /api/sessions");
const sessions = sessionList.items || [];
const now = Date.now();

// 2a. Manual session — opened right away, 45 minute duration, 2 attempts.
let manual = sessions.find((s) => s.title === MANUAL_TITLE && s.status === "open" && (!s.closes_at || new Date(s.closes_at).getTime() > now));
if (!manual) {
  const created = expectOk(
    await api("POST", "/api/sessions", {
      quiz_id: quiz.id,
      title: MANUAL_TITLE,
      mode: "manual",
      duration_minutes: 45,
      max_attempts: 2,
      result_release: "immediate",
    }),
    "POST /api/sessions (manual)"
  );
  const opened = expectOk(await api("PATCH", `/api/sessions/${created.session.id}/open`), "PATCH /api/sessions/:id/open");
  manual = opened.session;
  console.log(`[OK]   Sesi manual dibuat & dibuka: ${manual.id} (ditutup ${manual.closes_at})`);
} else {
  console.log(`[OK]   Sesi manual sudah terbuka: ${manual.id}`);
}

// 2b. Scheduled session — starts in 15 minutes, ends 75 minutes from now.
let scheduled = sessions.find(
  (s) =>
    s.title === SCHEDULED_TITLE &&
    s.status === "scheduled" &&
    s.scheduled_end_at &&
    new Date(s.scheduled_end_at).getTime() > now + 60_000
);
if (!scheduled) {
  const startAt = new Date(now + 15 * 60_000).toISOString();
  const endAt = new Date(now + 75 * 60_000).toISOString();
  const created = expectOk(
    await api("POST", "/api/sessions", {
      quiz_id: quiz.id,
      title: SCHEDULED_TITLE,
      mode: "scheduled",
      scheduled_start_at: startAt,
      scheduled_end_at: endAt,
      max_attempts: 1,
      result_release: "after_close",
    }),
    "POST /api/sessions (scheduled)"
  );
  scheduled = created.session;
  console.log(`[OK]   Sesi terjadwal dibuat: ${scheduled.id} (mulai ${scheduled.scheduled_start_at}, berakhir ${scheduled.scheduled_end_at})`);
} else {
  console.log(`[OK]   Sesi terjadwal sudah ada: ${scheduled.id} (mulai ${scheduled.scheduled_start_at})`);
}

console.log("");
console.log("[DONE] Data demo siap:");
console.log(`       Aplikasi      : ${base}/`);
console.log(`       Admin         : ${base}/admin/`);
console.log(`       Quiz          : ${quiz.title} (${quiz.id})`);
console.log(`       Sesi terbuka  : ${manual.title} (${manual.id})`);
console.log(`       Sesi terjadwal: ${scheduled.title} (${scheduled.id})`);
console.log("       Peserta dapat mendaftar di halaman utama dan langsung mencoba sesi yang terbuka.");
