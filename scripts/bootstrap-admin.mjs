#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — bootstrap the first administrator account
   Uses Supabase Auth Admin API + service role (no DB password needed).
   Usage: npm run bootstrap-admin   (reads .env)
   ========================================================================== */
import {
  loadEnv,
  requireEnv,
  trimUrl,
  httpJson,
  apiError,
  signInWithPassword,
  adminEnsureUser,
  adminUpdateUser,
  serviceRest,
} from "./lib/common.mjs";

loadEnv();
const env = requireEnv(["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "ADMIN_EMAIL", "ADMIN_PASSWORD"]);
const supabaseUrl = trimUrl(env.SUPABASE_URL);
const anonKey = env.SUPABASE_ANON_KEY;
const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
const email = env.ADMIN_EMAIL.toLowerCase();
const password = env.ADMIN_PASSWORD;
const fullName = process.env.ADMIN_NAME?.trim() || "Administrator";

function fail(message) {
  console.error(`[FAIL] ${message}`);
  process.exit(1);
}

if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail("ADMIN_EMAIL tidak valid.");
if (password.length < 8) fail("ADMIN_PASSWORD minimal 8 karakter.");
if (!supabaseUrl.startsWith("https://")) fail("SUPABASE_URL harus berupa URL https://<project>.supabase.co.");

console.log(`[INFO] Menyiapkan akun administrator: ${email}`);

// 1. Create the auth user (or reuse the existing account with this email).
const ensured = await adminEnsureUser(supabaseUrl, serviceKey, { email, password, fullName, emailConfirm: true });
if (!ensured.ok) fail(`Gagal membuat/menemukan user: ${ensured.error}`);
const userId = ensured.user.id;
console.log(`[OK]   User auth ${ensured.created ? "dibuat" : "sudah ada"}: ${userId}`);

// 2. Make sure the account is confirmed and the password matches ADMIN_PASSWORD.
if (!ensured.created) {
  const updated = await adminUpdateUser(supabaseUrl, serviceKey, userId, {
    password,
    email_confirm: true,
    user_metadata: { full_name: fullName },
  });
  if (!updated.ok) fail(`Gagal memperbarui user yang sudah ada: ${apiError(updated)}`);
  console.log("[OK]   Password & konfirmasi email diselaraskan dengan ADMIN_EMAIL/ADMIN_PASSWORD.");
}

// 3. Upsert the profile with role = 'admin' (the trigger normally creates it as 'user').
const upsert = await httpJson(`${supabaseUrl}/rest/v1/profiles?on_conflict=id`, {
  method: "POST",
  token: serviceKey,
  apikey: serviceKey,
  body: { id: userId, email, full_name: fullName, role: "admin" },
  headers: { Prefer: "resolution=merge-duplicates,return=representation" },
});
if (!upsert.ok) {
  fail(
    `Profil gagal dijadikan admin: ${apiError(upsert)}. Pastikan migrasi SQL sudah dijalankan dan SUPABASE_SERVICE_ROLE_KEY benar.`
  );
}
console.log("[OK]   Profil disetel sebagai admin.");

// 4. Verify: sign in with the anon key and read the profile through RLS as that user.
const login = await signInWithPassword(supabaseUrl, anonKey, email, password);
if (!login.ok) fail(`Login verifikasi gagal: ${login.error || apiError(login)}`);
const verify = await serviceRest(supabaseUrl, serviceKey, "GET", `profiles?id=eq.${userId}&select=id,email,full_name,role`);
const profile = Array.isArray(verify.data) ? verify.data[0] : null;
if (!profile || profile.role !== "admin") fail("Verifikasi gagal: profil tidak ber-role admin.");

console.log("");
console.log("[DONE] Administrator siap digunakan:");
console.log(`       Email : ${email}`);
console.log(`       Nama  : ${profile.full_name}`);
console.log(`       Role  : ${profile.role}`);
console.log("       Password mengikuti ADMIN_PASSWORD di .env (tidak ditampilkan).");
console.log("       Login di aplikasi melalui halaman utama, lalu Anda akan diarahkan ke /admin/.");
