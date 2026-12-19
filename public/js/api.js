/* ==========================================================================
   Quizora — API & auth client (browser)
   Talks to our own Netlify Functions under /api/* and directly to Supabase
   Auth for sign in / sign up / token refresh. No third-party dependencies.
   ========================================================================== */

const SESSION_KEY = "qms_session";
const CONFIG_KEY = "qms_public_config";
const REFRESH_MARGIN_MS = 45_000;

let configCache = null;
let refreshPromise = null;
let redirecting = false;

export class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message || "Terjadi kesalahan.");
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function dashboardPath(role) {
  return role === "admin" ? "/admin/" : "/user/";
}

function isOnLoginPage() {
  return location.pathname === "/" || location.pathname === "/index.html";
}

export function redirectToLogin(reason = "") {
  if (redirecting || isOnLoginPage()) return;
  redirecting = true;
  const url = new URL("/", location.origin);
  if (reason) url.searchParams.set("reason", reason);
  location.replace(url.toString());
}

export function getStoredSession() {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const session = JSON.parse(raw);
    if (!session || typeof session.access_token !== "string") return null;
    return session;
  } catch {
    return null;
  }
}

function storeSession(session) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* storage may be unavailable (private mode); session stays in memory only */
  }
}

/**
 * Handles Supabase email-confirmation redirects that return tokens in the URL
 * hash (#access_token=...&refresh_token=...). Returns true if a session was adopted.
 */
export function adoptSessionFromUrl() {
  const raw = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!raw || raw.includes("error=")) return false;
  const params = new URLSearchParams(raw);
  const accessToken = params.get("access_token");
  const refreshToken = params.get("refresh_token");
  if (!accessToken || !refreshToken) return false;
  const expiresIn = Number(params.get("expires_in")) || 3600;
  storeSession({
    access_token: accessToken,
    refresh_token: refreshToken,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    user: { id: "", email: "" },
  });
  history.replaceState(null, "", location.pathname + location.search);
  return true;
}

/** Returns a Supabase auth error description from the URL hash, if present. */
export function authErrorFromUrl() {
  const raw = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!raw || !raw.includes("error")) return "";
  const params = new URLSearchParams(raw);
  const desc = params.get("error_description") || params.get("error") || "";
  history.replaceState(null, "", location.pathname + location.search);
  return desc.replace(/\+/g, " ");
}

export function clearSession() {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}

function sessionFromTokenPayload(data, previous = null) {
  const expiresIn = Number(data.expires_in) || 3600;
  const expiresAt = data.expires_at ? Number(data.expires_at) : Math.floor(Date.now() / 1000) + expiresIn;
  return {
    access_token: data.access_token,
    refresh_token: data.refresh_token || previous?.refresh_token || "",
    expires_at: expiresAt,
    user: {
      id: data.user?.id || previous?.user?.id || "",
      email: data.user?.email || previous?.user?.email || "",
    },
  };
}

export async function getConfig() {
  if (configCache) return configCache;
  try {
    const cached = JSON.parse(sessionStorage.getItem(CONFIG_KEY) || "null");
    if (cached?.supabaseUrl && cached?.supabaseAnonKey) {
      configCache = cached;
      return cached;
    }
  } catch {
    /* ignore */
  }
  let res;
  try {
    res = await fetch("/api/config", { headers: { Accept: "application/json" } });
  } catch {
    throw new ApiError(0, "NETWORK", "Tidak dapat terhubung ke server. Periksa koneksi internet Anda.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.supabaseUrl || !data?.supabaseAnonKey) {
    throw new ApiError(res.status || 500, "CONFIG_ERROR", data?.error?.message || "Konfigurasi aplikasi belum tersedia.");
  }
  configCache = { supabaseUrl: data.supabaseUrl, supabaseAnonKey: data.supabaseAnonKey };
  try {
    sessionStorage.setItem(CONFIG_KEY, JSON.stringify(configCache));
  } catch {
    /* ignore */
  }
  return configCache;
}

function authHeaders(cfg, token = "") {
  const headers = { apikey: cfg.supabaseAnonKey, "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function mapAuthError(data, status) {
  const raw = String(data?.error_description || data?.msg || data?.message || data?.error || "").toLowerCase();
  if (raw.includes("invalid login credentials") || raw.includes("invalid_grant")) {
    return new ApiError(status, "INVALID_CREDENTIALS", "Email atau kata sandi salah.");
  }
  if (raw.includes("email not confirmed")) {
    return new ApiError(status, "EMAIL_NOT_CONFIRMED", "Email belum diverifikasi. Silakan periksa kotak masuk email Anda.");
  }
  if (raw.includes("already registered") || raw.includes("already exists") || raw.includes("user_already_exists")) {
    return new ApiError(status, "EMAIL_TAKEN", "Email sudah terdaftar. Silakan masuk.");
  }
  if (raw.includes("password") && (raw.includes("at least") || raw.includes("length") || raw.includes("weak"))) {
    return new ApiError(status, "WEAK_PASSWORD", "Kata sandi terlalu lemah. Gunakan minimal 8 karakter.");
  }
  if (raw.includes("rate limit") || raw.includes("too many") || status === 429) {
    return new ApiError(429, "RATE_LIMITED", "Terlalu banyak percobaan. Coba lagi beberapa saat lagi.");
  }
  if (raw.includes("unable to validate email") || raw.includes("invalid email") || raw.includes("email address")) {
    return new ApiError(status, "INVALID_EMAIL", "Format email tidak valid.");
  }
  return new ApiError(status >= 400 ? status : 400, "AUTH_ERROR", "Permintaan autentikasi gagal. Coba lagi.");
}

async function authRequest(path, body, token = "") {
  const cfg = await getConfig();
  let res;
  try {
    res = await fetch(`${cfg.supabaseUrl}/auth/v1${path}`, {
      method: "POST",
      headers: authHeaders(cfg, token),
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Tidak dapat terhubung ke layanan autentikasi. Periksa koneksi internet Anda.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw mapAuthError(data, res.status);
  return data;
}

/** POST /auth/v1/token?grant_type=password */
export async function signIn(email, password) {
  const data = await authRequest("/token?grant_type=password", { email: email.trim(), password });
  if (!data?.access_token) throw new ApiError(500, "AUTH_ERROR", "Respons autentikasi tidak valid.");
  const session = sessionFromTokenPayload(data);
  storeSession(session);
  return session;
}

/**
 * POST /api/register (server-side, creates a confirmed participant account)
 * followed by /auth/v1/token?grant_type=password to open a session.
 * Returns { needsConfirmation: boolean, session: object|null }.
 */
export async function signUp({ email, password, fullName }) {
  let res;
  try {
    res = await fetch("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ email: email.trim(), password, full_name: fullName.trim() }),
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Tidak dapat terhubung ke server. Periksa koneksi internet Anda.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = data?.error?.code || "AUTH_ERROR";
    const fallback =
      code === "EMAIL_TAKEN"
        ? "Email sudah terdaftar. Silakan masuk."
        : code === "RATE_LIMITED"
          ? "Terlalu banyak percobaan. Coba lagi beberapa saat lagi."
          : "Pendaftaran gagal. Coba lagi.";
    throw new ApiError(res.status, code, data?.error?.message || fallback);
  }
  try {
    const session = await signIn(email, password);
    return { needsConfirmation: false, session };
  } catch {
    // Account was created; if auto sign-in fails for any reason the user can log in manually.
    return { needsConfirmation: true, session: null };
  }
}

/**
 * Refreshes the stored access token. Returns the new session or null when the
 * refresh token is no longer valid. Network failures throw ApiError(0).
 */
export async function refreshSession() {
  if (refreshPromise) return refreshPromise;
  const current = getStoredSession();
  if (!current?.refresh_token) return null;

  refreshPromise = (async () => {
    let cfg;
    let res;
    try {
      cfg = await getConfig();
      res = await fetch(`${cfg.supabaseUrl}/auth/v1/token?grant_type=refresh_token`, {
        method: "POST",
        headers: authHeaders(cfg),
        body: JSON.stringify({ refresh_token: current.refresh_token }),
      });
    } catch {
      throw new ApiError(0, "NETWORK", "Tidak dapat terhubung ke layanan autentikasi.");
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.access_token) {
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        clearSession();
        return null;
      }
      throw new ApiError(res.status || 500, "AUTH_ERROR", "Gagal memperbarui sesi.");
    }
    const next = sessionFromTokenPayload(data, current);
    storeSession(next);
    return next;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

async function getFreshSession({ forceRefresh = false } = {}) {
  let session = getStoredSession();
  if (!session) return null;
  const now = Date.now();
  const expiresMs = Number(session.expires_at) * 1000;
  if (forceRefresh || !expiresMs || expiresMs - REFRESH_MARGIN_MS <= now) {
    session = await refreshSession();
  }
  return session;
}

async function rawApiFetch(path, { method = "GET", body, token, keepalive = false } = {}) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  try {
    return await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      keepalive,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "NETWORK", "Tidak dapat terhubung ke server. Periksa koneksi internet Anda.");
  }
}

async function parseApiResponse(res) {
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = data?.error || {};
    throw new ApiError(res.status, err.code || "REQUEST_FAILED", err.message || "Permintaan gagal diproses.", err.details);
  }
  return data;
}

/**
 * Authenticated request to our backend API.
 * api("/api/profile") -> parsed JSON body.
 */
export async function api(path, { method = "GET", body, keepalive = false } = {}) {
  let session;
  try {
    session = await getFreshSession();
  } catch (err) {
    if (err instanceof ApiError && err.status === 0) throw err;
    session = null;
  }
  if (!session) {
    if (!keepalive) redirectToLogin("expired");
    throw new ApiError(401, "UNAUTHENTICATED", "Sesi Anda telah berakhir. Silakan masuk kembali.");
  }

  let res = await rawApiFetch(path, { method, body, token: session.access_token, keepalive });

  if (res.status === 401) {
    let refreshed = null;
    try {
      refreshed = await getFreshSession({ forceRefresh: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 0) throw err;
    }
    if (!refreshed) {
      if (!keepalive) redirectToLogin("expired");
      throw new ApiError(401, "UNAUTHENTICATED", "Sesi Anda telah berakhir. Silakan masuk kembali.");
    }
    res = await rawApiFetch(path, { method, body, token: refreshed.access_token, keepalive });
    if (res.status === 401) {
      clearSession();
      if (!keepalive) redirectToLogin("expired");
      throw new ApiError(401, "UNAUTHENTICATED", "Sesi Anda telah berakhir. Silakan masuk kembali.");
    }
  }

  return parseApiResponse(res);
}

export async function fetchProfile() {
  const data = await api("/api/profile");
  return data.profile;
}

/**
 * Ensures the visitor is signed in and has the required role.
 * Returns the authoritative profile, or null when a redirect was triggered.
 */
export async function requireAuth(role = "any") {
  if (!getStoredSession()) {
    redirectToLogin();
    return null;
  }
  let profile;
  try {
    profile = await fetchProfile();
  } catch (err) {
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      clearSession();
      redirectToLogin("expired");
      return null;
    }
    throw err;
  }
  if (role === "admin" && profile.role !== "admin") {
    location.replace(dashboardPath(profile.role));
    return null;
  }
  if (role === "user" && profile.role !== "user") {
    location.replace(dashboardPath(profile.role));
    return null;
  }
  return profile;
}

/** Signs out locally and revokes the session on Supabase (best effort). */
export async function signOut() {
  const session = getStoredSession();
  clearSession();
  if (session?.access_token) {
    try {
      const cfg = await getConfig();
      await fetch(`${cfg.supabaseUrl}/auth/v1/logout`, {
        method: "POST",
        headers: { apikey: cfg.supabaseAnonKey, Authorization: `Bearer ${session.access_token}` },
        keepalive: true,
      });
    } catch {
      /* best effort only */
    }
  }
  location.replace("/");
}

export function errorMessage(err) {
  if (err instanceof ApiError) return err.message;
  if (err?.message) return err.message;
  return "Terjadi kesalahan. Silakan coba lagi.";
}
