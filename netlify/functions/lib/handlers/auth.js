import { HttpError } from "../http.js";
import { eq } from "../supabase.js";
import { isEmail, isUsername, normalizeUsername, requiredString, invalid } from "../validation.js";
import { rateLimit } from "../rate-limit.js";

function clientIp(ctx) {
  return (
    ctx.context?.ip ||
    ctx.req.headers.get("x-nf-client-connection-ip") ||
    (ctx.req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown"
  );
}

// ---------------------------------------------------------------------------
// POST /api/register   { email, password, full_name, username }
// Creates a participant account with Supabase Auth Admin API (email confirmed
// immediately so registration works without an external SMTP provider).
// The client then signs in with username/email + password through POST /api/login.
// Role is never accepted from the client; the DB trigger assigns 'user'.
// ---------------------------------------------------------------------------
export async function register(ctx) {
  await rateLimit(ctx.supabase, `register:${clientIp(ctx)}`, { limit: 100, windowMs: 15 * 60_000 });

  const body = ctx.body || {};
  const email = requiredString(body.email, "Email", { min: 3, max: 320 }).toLowerCase();
  if (!isEmail(email)) throw invalid("Format email tidak valid.");
  const password = typeof body.password === "string" ? body.password : "";
  if (password.length < 8) throw invalid("Kata sandi minimal 8 karakter.");
  if (password.length > 200) throw invalid("Kata sandi maksimal 200 karakter.");
  const fullName = requiredString(body.full_name, "Nama lengkap", { min: 2, max: 120 });

  const username = normalizeUsername(body.username);
  if (!username) throw invalid("Username wajib diisi.");
  if (!isUsername(username)) {
    throw invalid("Username 3-30 karakter: huruf kecil, angka, titik, atau garis bawah, serta diawali dan diakhiri huruf/angka.");
  }

  const taken = await ctx.supabase.selectOne("profiles", { select: "id", username: eq(username) });
  if (taken) {
    throw new HttpError(409, "USERNAME_TAKEN", "Username sudah dipakai. Silakan pilih username lain.");
  }

  let res;
  try {
    res = await fetch(`${ctx.env.supabaseUrl}/auth/v1/admin/users`, {
      method: "POST",
      headers: {
        apikey: ctx.env.serviceKey,
        Authorization: `Bearer ${ctx.env.serviceKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        email,
        password,
        email_confirm: true,
        user_metadata: { full_name: fullName, username },
      }),
    });
  } catch {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Layanan pendaftaran sedang tidak dapat dihubungi.");
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = String(data?.error_code || data?.code || "").toLowerCase();
    const message = String(data?.msg || data?.message || data?.error_description || "").toLowerCase();
    if (message.includes("username") || message.includes("profiles_username")) {
      throw new HttpError(409, "USERNAME_TAKEN", "Username sudah dipakai. Silakan pilih username lain.");
    }
    if (code === "email_exists" || message.includes("already") || (message.includes("email") && message.includes("exists"))) {
      throw new HttpError(409, "EMAIL_TAKEN", "Email sudah terdaftar. Silakan masuk.");
    }
    if (code === "weak_password" || message.includes("password")) {
      throw invalid("Kata sandi terlalu lemah. Gunakan kombinasi yang lebih kuat.");
    }
    if (res.status === 429) {
      throw new HttpError(429, "RATE_LIMITED", "Terlalu banyak permintaan. Coba lagi sebentar lagi.", { retryAfter: 60 });
    }
    console.error(`[register] Supabase admin create failed: status=${res.status} code=${code}`);
    throw new HttpError(502, "REGISTRATION_FAILED", "Pendaftaran gagal diproses. Coba lagi.");
  }

  const user = data?.user || data || {};
  return { status: 201, body: { ok: true, user: { id: user.id || null, email, username } } };
}

// ---------------------------------------------------------------------------
// POST /api/login   { identifier, password }
// identifier is either an email or a username. Username resolution happens
// server-side with the service role so account emails are never exposed for
// enumeration; errors stay generic. Supabase Auth verifies the password and
// returns the session tokens, which are passed back to the browser.
// ---------------------------------------------------------------------------
export async function login(ctx) {
  await rateLimit(ctx.supabase, `login:${clientIp(ctx)}`, { limit: 100, windowMs: 15 * 60_000 });

  const body = ctx.body || {};
  const rawIdentifier = typeof body.identifier === "string" ? body.identifier.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!rawIdentifier || rawIdentifier.length > 320) throw invalid("Username atau email wajib diisi.");
  if (!password) throw invalid("Kata sandi wajib diisi.");
  if (password.length > 200) throw invalid("Kata sandi maksimal 200 karakter.");

  let email = "";
  let limitKey = "";
  if (rawIdentifier.includes("@")) {
    email = rawIdentifier.toLowerCase();
    if (!isEmail(email)) throw invalid("Format email tidak valid.");
    limitKey = `login:email:${email}`;
  } else {
    const username = normalizeUsername(rawIdentifier);
    if (!isUsername(username)) {
      throw new HttpError(401, "INVALID_CREDENTIALS", "Username/email atau kata sandi salah.");
    }
    limitKey = `login:user:${username}`;
    await rateLimit(ctx.supabase, limitKey, { limit: 30, windowMs: 15 * 60_000 });
    const profile = await ctx.supabase.selectOne("profiles", { select: "id,email", username: eq(username) });
    if (!profile?.email) {
      throw new HttpError(401, "INVALID_CREDENTIALS", "Username/email atau kata sandi salah.");
    }
    email = profile.email;
  }

  if (email.length > 320) {
    throw new HttpError(401, "INVALID_CREDENTIALS", "Username/email atau kata sandi salah.");
  }
  if (limitKey.startsWith("login:email:")) {
    await rateLimit(ctx.supabase, limitKey, { limit: 30, windowMs: 15 * 60_000 });
  }

  let res;
  try {
    res = await fetch(`${ctx.env.supabaseUrl}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: {
        apikey: ctx.env.anonKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ email, password }),
    });
  } catch {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Layanan autentikasi sedang tidak dapat dihubungi.");
  }

  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.access_token) {
    const raw = String(data?.error_description || data?.msg || data?.message || data?.error || data?.error_code || "").toLowerCase();
    if (raw.includes("email not confirmed") || raw.includes("email_not_confirmed")) {
      throw new HttpError(403, "EMAIL_NOT_CONFIRMED", "Email belum diverifikasi. Silakan periksa kotak masuk email Anda.");
    }
    if (res.status === 429 || raw.includes("rate limit") || raw.includes("too many")) {
      throw new HttpError(429, "RATE_LIMITED", "Terlalu banyak percobaan. Coba lagi beberapa saat lagi.", { retryAfter: 60 });
    }
    if (
      res.status === 400 ||
      res.status === 401 ||
      raw.includes("invalid login") ||
      raw.includes("invalid_grant") ||
      raw.includes("invalid_credentials")
    ) {
      throw new HttpError(401, "INVALID_CREDENTIALS", "Username/email atau kata sandi salah.");
    }
    console.error(`[login] Supabase token failed: status=${res.status}`);
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Layanan autentikasi sedang tidak dapat dihubungi.");
  }

  const expiresIn = Number(data.expires_in) || 3600;
  const expiresAt = data.expires_at ? Number(data.expires_at) : Math.floor(Date.now() / 1000) + expiresIn;
  return {
    body: {
      session: {
        access_token: data.access_token,
        refresh_token: data.refresh_token || "",
        expires_at: expiresAt,
        user: {
          id: data.user?.id || "",
          email: data.user?.email || email,
        },
      },
    },
  };
}
