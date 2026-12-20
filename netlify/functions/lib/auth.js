import { createHash } from "node:crypto";
import { HttpError } from "./http.js";
import { eq } from "./supabase.js";

/**
 * Verifies a Supabase access token against Supabase Auth and loads the
 * authoritative role from public.profiles (never from client input or JWT
 * metadata). Successful verifications are cached briefly per warm instance to
 * avoid calling Supabase Auth on every API request.
 */
const tokenCache = new Map();
const AUTH_CACHE_TTL_MS = 60_000;

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

function readTokenExpiry(token) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0;
  } catch {
    return 0;
  }
}

function extractBearer(req) {
  const header = req.headers.get("authorization") || req.headers.get("Authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : "";
}

async function verifyWithSupabase(token, env) {
  let res;
  try {
    res = await fetch(`${env.supabaseUrl}/auth/v1/user`, {
      headers: { apikey: env.anonKey, Authorization: `Bearer ${token}` },
    });
  } catch {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Layanan autentikasi sedang tidak dapat dihubungi.");
  }
  if (res.status === 401 || res.status === 403) {
    throw new HttpError(401, "UNAUTHENTICATED", "Sesi tidak valid atau sudah berakhir. Silakan masuk kembali.");
  }
  if (!res.ok) {
    throw new HttpError(503, "AUTH_UNAVAILABLE", "Gagal memverifikasi sesi.");
  }
  const user = await res.json();
  if (!user || typeof user.id !== "string") {
    throw new HttpError(401, "UNAUTHENTICATED", "Sesi tidak valid.");
  }
  return user;
}

/**
 * @returns {{ user: {id:string,email?:string}, profile: object, token: string }}
 */
export async function authenticate(req, env, supabase) {
  const token = extractBearer(req);
  if (!token) {
    throw new HttpError(401, "UNAUTHENTICATED", "Anda harus masuk terlebih dahulu.");
  }

  const now = Date.now();
  const tokenExpiry = readTokenExpiry(token);
  if (tokenExpiry && tokenExpiry <= now) {
    throw new HttpError(401, "UNAUTHENTICATED", "Sesi sudah berakhir. Silakan masuk kembali.");
  }

  const cacheKey = hashToken(token);
  let cached = tokenCache.get(cacheKey);
  let user;

  if (cached && cached.cacheUntil > now) {
    user = cached.user;
  } else {
    user = await verifyWithSupabase(token, env);
    const cacheUntil = Math.min(now + AUTH_CACHE_TTL_MS, tokenExpiry || now + AUTH_CACHE_TTL_MS);
    if (tokenCache.size > 2000) tokenCache.clear();
    tokenCache.set(cacheKey, { user, cacheUntil });
  }

  const profile = await supabase.selectOne("profiles", {
    select: "id,email,full_name,username,role,created_at,updated_at",
    id: eq(user.id),
  });
  if (!profile) {
    throw new HttpError(403, "PROFILE_MISSING", "Profil pengguna tidak ditemukan.");
  }

  return { user, profile, token };
}
