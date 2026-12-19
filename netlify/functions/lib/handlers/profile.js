import { eq } from "../supabase.js";
import { requiredString } from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";

export async function getProfile(ctx) {
  return { body: { profile: ctx.profile } };
}

export async function updateProfile(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "profile-update", ctx.profile.id), { limit: 30, windowMs: 60_000 });
  const body = ctx.body || {};
  const fullName = requiredString(body.full_name, "Nama lengkap", { min: 1, max: 120 });
  const updated = await ctx.supabase.update("profiles", { id: eq(ctx.profile.id) }, { full_name: fullName });
  return { body: { profile: updated[0] } };
}
