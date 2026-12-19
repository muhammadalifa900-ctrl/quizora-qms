import { HttpError } from "./http.js";

/**
 * Shared fixed-window rate limiter backed by PostgreSQL
 * (`public.check_rate_limit`), so limits hold across serverless instances.
 * The RPC is executable by service_role only.
 */
export async function rateLimit(supabase, key, { limit, windowMs }) {
  const result = await supabase.rpc("check_rate_limit", {
    p_key: key,
    p_limit: limit,
    p_window_ms: windowMs,
  });
  if (result?.allowed === true) return result;
  if (result?.allowed === false && !result.error) {
    const retryAfter = Math.max(1, Number(result.retry_after) || 1);
    throw new HttpError(429, "RATE_LIMITED", "Terlalu banyak permintaan. Coba lagi sebentar lagi.", { retryAfter });
  }
  throw new HttpError(503, "RATE_LIMIT_UNAVAILABLE", "Layanan pembatasan permintaan sedang tidak tersedia.");
}

export function rateLimitKey(req, scope, userId = "") {
  const ip =
    req.headers.get("x-nf-client-connection-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "local";
  return `${scope}:${userId || ip}`;
}
