import { HttpError } from "./http.js";

/**
 * Reads and validates server-side environment variables.
 * Never logs values.
 */
export function getEnv() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const anonKey = (process.env.SUPABASE_ANON_KEY || "").trim();
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();

  if (!url || !anonKey || !serviceKey) {
    throw new HttpError(
      500,
      "SERVER_MISCONFIGURED",
      "Konfigurasi server belum lengkap. Pastikan SUPABASE_URL, SUPABASE_ANON_KEY, dan SUPABASE_SERVICE_ROLE_KEY sudah diatur."
    );
  }
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) {
    throw new HttpError(500, "SERVER_MISCONFIGURED", "SUPABASE_URL tidak valid.");
  }
  return { supabaseUrl: url, anonKey, serviceKey };
}

/** Public subset safe to send to the browser. */
export function getPublicEnv() {
  const url = (process.env.SUPABASE_URL || "").trim().replace(/\/+$/, "");
  const anonKey = (process.env.SUPABASE_ANON_KEY || "").trim();
  if (!url || !anonKey) {
    throw new HttpError(500, "SERVER_MISCONFIGURED", "Konfigurasi Supabase publik belum diatur.");
  }
  return { supabaseUrl: url, anonKey };
}
