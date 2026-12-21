/* ==========================================================================
   RecliumQuiz — shared helpers for local/admin scripts
   Zero dependencies: uses Node's built-in fetch and reads .env directly.
   ========================================================================== */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Loads KEY=VALUE pairs from .env without overriding variables already set in the environment. */
export function loadEnv() {
  const envPath = resolve(PROJECT_ROOT, ".env");
  if (existsSync(envPath)) {
    const text = readFileSync(envPath, "utf8");
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
  return process.env;
}

export function requireEnv(names) {
  const missing = names.filter((name) => !process.env[name] || !String(process.env[name]).trim());
  if (missing.length > 0) {
    console.error(`Variabel environment belum diatur: ${missing.join(", ")}`);
    console.error("Salin .env.example menjadi .env lalu isi nilainya (atau set variabel di environment).");
    process.exit(1);
  }
  return Object.fromEntries(names.map((name) => [name, String(process.env[name]).trim()]));
}

export function trimUrl(url) {
  return String(url || "").trim().replace(/\/+$/, "");
}

export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/**
 * JSON HTTP request that never throws for HTTP/network errors.
 * Returns { ok, status, data, text, ms, headers, error? }.
 */
export async function httpJson(url, { method = "GET", token, apikey, body, headers = {} } = {}) {
  const h = { Accept: "application/json", ...headers };
  if (apikey) h.apikey = apikey;
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h["Content-Type"] = "application/json";

  const started = performance.now();
  let res;
  try {
    res = await fetch(url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
  } catch (err) {
    return {
      ok: false,
      status: 0,
      data: null,
      text: "",
      ms: performance.now() - started,
      headers: null,
      error: err?.cause?.code || err?.message || "NETWORK_ERROR",
    };
  }
  const text = await res.text();
  const ms = performance.now() - started;
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { ok: res.ok, status: res.status, data, text, ms, headers: res.headers };
}

export function apiError(result) {
  const err = result?.data?.error;
  if (err) return `${err.code || "ERROR"}: ${err.message || ""}`.trim();
  if (result?.error) return result.error;
  return `HTTP ${result?.status ?? 0}: ${String(result?.text || "").slice(0, 160)}`;
}

/* ------------------------------------------------------------------ Supabase helpers */
export async function signInWithPassword(supabaseUrl, anonKey, email, password) {
  const res = await httpJson(`${trimUrl(supabaseUrl)}/auth/v1/token?grant_type=password`, {
    method: "POST",
    apikey: anonKey,
    body: { email, password },
  });
  if (res.ok && res.data?.access_token) {
    return { ok: true, status: res.status, data: res.data, ms: res.ms };
  }
  return { ok: false, status: res.status, data: res.data, ms: res.ms, error: apiError(res) };
}

export async function refreshAccessToken(supabaseUrl, anonKey, refreshToken) {
  return httpJson(`${trimUrl(supabaseUrl)}/auth/v1/token?grant_type=refresh_token`, {
    method: "POST",
    apikey: anonKey,
    body: { refresh_token: refreshToken },
  });
}

/** Lists every auth user (paginated) using the service role key. */
export async function adminListUsers(supabaseUrl, serviceKey, { perPage = 1000, maxPages = 20 } = {}) {
  const users = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const res = await httpJson(`${trimUrl(supabaseUrl)}/auth/v1/admin/users?page=${page}&per_page=${perPage}`, {
      token: serviceKey,
      apikey: serviceKey,
    });
    if (!res.ok) throw new Error(`Gagal membaca daftar user: ${apiError(res)}`);
    const batch = res.data?.users || [];
    users.push(...batch);
    if (batch.length < perPage) break;
  }
  return users;
}

/** Creates an auth user via the GoTrue admin API. Returns { ok, user, error }. */
export async function adminCreateUser(supabaseUrl, serviceKey, { email, password, fullName, emailConfirm = true }) {
  const res = await httpJson(`${trimUrl(supabaseUrl)}/auth/v1/admin/users`, {
    method: "POST",
    token: serviceKey,
    apikey: serviceKey,
    body: {
      email,
      password,
      email_confirm: emailConfirm,
      user_metadata: { full_name: fullName || email.split("@")[0] },
    },
  });
  if (res.ok) {
    const user = res.data?.user || res.data;
    if (user?.id) return { ok: true, user };
    return { ok: false, error: `Respons pembuatan user tidak berisi id: ${String(res.text).slice(0, 200)}` };
  }
  const raw = String(res.data?.msg || res.data?.message || res.data?.error_description || res.data?.error || res.text || "").toLowerCase();
  const exists = res.status === 422 || res.status === 409 || raw.includes("already") || raw.includes("exists");
  return { ok: false, exists, status: res.status, error: apiError(res) };
}

/** Creates a user or returns the existing account with the same email. */
export async function adminEnsureUser(supabaseUrl, serviceKey, { email, password, fullName, emailConfirm = true }) {
  const created = await adminCreateUser(supabaseUrl, serviceKey, { email, password, fullName, emailConfirm });
  if (created.ok) return { ok: true, user: created.user, created: true };
  if (!created.exists) return { ok: false, error: created.error };

  try {
    const users = await adminListUsers(supabaseUrl, serviceKey);
    const found = users.find((u) => String(u.email || "").toLowerCase() === email.toLowerCase());
    if (!found) return { ok: false, error: `User ${email} sudah ada tetapi tidak ditemukan di daftar user.` };
    return { ok: true, user: found, created: false };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

export async function adminUpdateUser(supabaseUrl, serviceKey, userId, patch) {
  return httpJson(`${trimUrl(supabaseUrl)}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "PUT",
    token: serviceKey,
    apikey: serviceKey,
    body: patch,
  });
}

export async function adminDeleteUser(supabaseUrl, serviceKey, userId) {
  return httpJson(`${trimUrl(supabaseUrl)}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: "DELETE",
    token: serviceKey,
    apikey: serviceKey,
  });
}

/** Service-role REST call (bypasses RLS). Used only by local scripts. */
export async function serviceRest(supabaseUrl, serviceKey, method, pathAndQuery, body) {
  return httpJson(`${trimUrl(supabaseUrl)}/rest/v1/${pathAndQuery}`, {
    method,
    token: serviceKey,
    apikey: serviceKey,
    body,
    headers: body !== undefined ? { Prefer: "return=representation" } : {},
  });
}

/** UUID-ish ids for log labels. */
export function normalizePathLabel(method, pathname) {
  const normalized = pathname
    .replace(/\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\/|$)/gi, "/:id")
    .replace(/\/$/, "");
  return `${method.toUpperCase()} ${normalized}`;
}
