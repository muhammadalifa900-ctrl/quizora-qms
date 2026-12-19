import { randomUUID } from "node:crypto";
import { HttpError, jsonResponse, errorResponse } from "./http.js";
import { getEnv } from "./env.js";
import { SupabaseRest, DbError } from "./supabase.js";
import { authenticate } from "./auth.js";

const MAX_BODY_BYTES = 512 * 1024;

function compilePattern(pattern) {
  const keys = [];
  const parts = pattern.split("/").map((seg) => {
    if (seg.startsWith(":")) {
      keys.push(seg.slice(1));
      return "([^/]+)";
    }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  });
  return { regex: new RegExp(`^${parts.join("/")}/?$`), keys };
}

async function parseJsonBody(req) {
  if (!["POST", "PUT", "PATCH"].includes(req.method)) return undefined;
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > MAX_BODY_BYTES) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Ukuran permintaan terlalu besar.");
  }
  const text = await req.text();
  if (text.length > MAX_BODY_BYTES) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", "Ukuran permintaan terlalu besar.");
  }
  if (!text.trim()) return {};
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type harus application/json.");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Format JSON tidak valid.");
  }
}

export function mapDbError(err) {
  if (!(err instanceof DbError)) return null;
  if (err.code === "PGRST116") return new HttpError(404, "NOT_FOUND", "Data tidak ditemukan.");
  if (err.code === "23505") return new HttpError(409, "CONFLICT", "Data sudah ada (duplikat).");
  if (err.code === "23503") return new HttpError(409, "CONFLICT", "Operasi ditolak karena data masih berelasi dengan data lain.");
  if (err.code === "23514" || err.code === "23502") {
    return new HttpError(422, "VALIDATION_ERROR", "Data tidak memenuhi aturan validasi.");
  }
  if (err.code === "22P02") return new HttpError(422, "VALIDATION_ERROR", "Format data tidak valid.");
  if (err.code === "P0001") {
    const raw = String(err.message || "");
    const idx = raw.indexOf(":");
    const prefix = idx >= 0 ? raw.slice(0, idx) : raw;
    const message = idx >= 0 ? raw.slice(idx + 1).trim() : "Permintaan tidak dapat diproses.";
    if (prefix === "VALIDATION") return new HttpError(422, "VALIDATION_ERROR", message);
    if (prefix === "QUIZ_LOCKED") return new HttpError(409, "QUIZ_LOCKED", message);
    if (prefix === "SESSION_SNAPSHOT_IMMUTABLE") return new HttpError(409, "SESSION_LOCKED", "Snapshot sesi tidak dapat diubah.");
    return new HttpError(409, prefix || "DB_CONSTRAINT", message);
  }
  return new HttpError(502, "DATABASE_ERROR", "Terjadi kesalahan pada database.");
}

export class Router {
  constructor() {
    this.routes = [];
  }

  /** opts: { public?: boolean, admin?: boolean } */
  add(method, pattern, handler, opts = {}) {
    const { regex, keys } = compilePattern(pattern);
    this.routes.push({ method: method.toUpperCase(), pattern, regex, keys, handler, ...opts });
    return this;
  }

  async handle(req, context) {
    const started = Date.now();
    const requestId = randomUUID().slice(0, 8);
    const url = new URL(req.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    const method = req.method.toUpperCase();

    let finalResponse;
    try {
      if (method === "OPTIONS") {
        finalResponse = new Response(null, { status: 204 });
      } else {
        const matches = [];
        const pathMatchedMethods = new Set();

        for (const route of this.routes) {
          const m = route.regex.exec(pathname);
          if (!m) continue;
          pathMatchedMethods.add(route.method);
          if (route.method !== method) continue;
          const params = {};
          route.keys.forEach((key, i) => {
            params[key] = decodeURIComponent(m[i + 1]);
          });
          matches.push({ route, params });
        }

        if (matches.length === 0) {
          if (pathMatchedMethods.size > 0) {
            throw new HttpError(405, "METHOD_NOT_ALLOWED", "Metode tidak diizinkan untuk endpoint ini.");
          }
          throw new HttpError(404, "NOT_FOUND", "Endpoint tidak ditemukan.");
        }

        const { route, params } = matches[0];
        const env = getEnv();
        const supabase = new SupabaseRest(env.supabaseUrl, env.serviceKey);
        const ctx = {
          req,
          context,
          env,
          supabase,
          requestId,
          params,
          query: Object.fromEntries(url.searchParams.entries()),
          body: undefined,
          user: null,
          profile: null,
        };

        ctx.body = await parseJsonBody(req);

        if (!route.public) {
          const auth = await authenticate(req, env, supabase);
          ctx.user = auth.user;
          ctx.profile = auth.profile;
        }

        if (route.admin && ctx.profile?.role !== "admin") {
          throw new HttpError(403, "FORBIDDEN", "Akses ditolak. Fitur ini hanya untuk administrator.");
        }

        const result = await route.handler(ctx);
        if (result instanceof Response) {
          finalResponse = result;
        } else {
          finalResponse = jsonResponse(result.body ?? {}, {
            status: result.status ?? 200,
            headers: result.headers,
          });
        }
      }
    } catch (err) {
      let mapped = err;
      if (err instanceof DbError) mapped = mapDbError(err);
      if (!(mapped instanceof HttpError)) {
        console.error(`[${requestId}] Unhandled error:`, err);
        mapped = new HttpError(500, "INTERNAL_ERROR", "Terjadi kesalahan pada server.");
      } else if (mapped.status >= 500) {
        console.error(`[${requestId}] ${mapped.code}:`, err?.message || mapped.message);
      }
      finalResponse = errorResponse(mapped);
    }

    const elapsed = Date.now() - started;
    console.log(`${requestId} ${method} ${pathname} -> ${finalResponse.status} (${elapsed}ms)`);
    return finalResponse;
  }
}
