import { HttpError } from "../http.js";
import { isEmail, requiredString, invalid } from "../validation.js";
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
// POST /api/register   { email, password, full_name }
// Creates a participant account with Supabase Auth Admin API (email confirmed
// immediately so registration works without an external SMTP provider).
// The client then signs in with the password grant to obtain its own session.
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
        user_metadata: { full_name: fullName },
      }),
    });
  } catch {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Layanan pendaftaran sedang tidak dapat dihubungi.");
  }

  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = String(data?.error_code || data?.code || "").toLowerCase();
    const message = String(data?.msg || data?.message || data?.error_description || "").toLowerCase();
    if (code === "email_exists" || message.includes("already") || message.includes("exists")) {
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
  return { status: 201, body: { ok: true, user: { id: user.id || null, email } } };
}
