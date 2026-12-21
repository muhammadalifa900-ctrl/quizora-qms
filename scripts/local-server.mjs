#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — lightweight local server for development & test scripts
   Serves public/ and forwards /api/* to the real Netlify Function handler
   (netlify/functions/api.mjs) in-process. Unlike `netlify dev`, it does not
   spawn a new worker per request nor rewrite 403/404 API responses, so local
   security/load tests behave like the deployed site.

   Usage: npm run serve:local          (default http://localhost:8888)
          PORT=8899 npm run serve:local
   ========================================================================== */
import http from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { PROJECT_ROOT, loadEnv } from "./lib/common.mjs";

loadEnv();

const argPort = process.argv.find((a) => a.startsWith("--port="))?.split("=")[1];
const PORT = Math.max(1, Number.parseInt(process.env.PORT || argPort || "8888", 10) || 8888);
process.env.URL = process.env.URL || `http://localhost:${PORT}`;

const { default: handler } = await import("../netlify/functions/api.mjs");

const PUBLIC_DIR = resolve(PROJECT_ROOT, "public");
const MAX_BODY_BYTES = 1024 * 1024;

const BASE_HEADERS = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(self), payment=()",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self' https://*.supabase.co; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'",
};

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("Payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function findStatic(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0")) return null;
  const candidates = [];
  if (decoded.endsWith("/")) {
    candidates.push(`${decoded}index.html`);
  } else {
    candidates.push(decoded);
    if (!extname(decoded)) {
      candidates.push(`${decoded}.html`, `${decoded}/index.html`);
    }
  }
  for (const candidate of candidates) {
    const filePath = resolve(PUBLIC_DIR, `.${candidate}`);
    if (filePath !== PUBLIC_DIR && !filePath.startsWith(PUBLIC_DIR + sep)) continue;
    try {
      const info = await stat(filePath);
      if (info.isFile()) return { filePath, pathname: candidate };
    } catch {
      /* try next candidate */
    }
  }
  return null;
}

async function serveStatic(req, res, pathname) {
  const found = await findStatic(pathname);
  if (!found) {
    res.writeHead(404, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return;
  }
  const body = await readFile(found.filePath);
  const ext = extname(found.filePath).toLowerCase();
  const headers = { ...BASE_HEADERS, "Content-Type": MIME[ext] || "application/octet-stream" };
  if (found.pathname.startsWith("/css/") || found.pathname.startsWith("/js/")) {
    headers["Cache-Control"] = "public, max-age=3600";
  } else {
    headers["Cache-Control"] = "no-cache";
  }
  if (req.method === "HEAD") {
    res.writeHead(200, { ...headers, "Content-Length": body.length });
    res.end();
    return;
  }
  res.writeHead(200, { ...headers, "Content-Length": body.length });
  res.end(body);
}

async function serveApi(req, res, pathname, search) {
  const started = Date.now();
  let bodyText;
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const raw = await readBody(req);
    bodyText = raw.length ? raw.toString("utf8") : undefined;
  }
  const host = req.headers.host || `localhost:${PORT}`;
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (key.toLowerCase() === "connection" || key.toLowerCase() === "content-length") continue;
    if (Array.isArray(value)) value.forEach((v) => headers.append(key, v));
    else headers.set(key, value);
  }
  const ip = req.socket.remoteAddress || "127.0.0.1";
  headers.set("x-forwarded-for", ip);
  headers.set("x-nf-client-connection-ip", ip);

  const request = new Request(`http://${host}${pathname}${search}`, {
    method: req.method,
    headers,
    body: bodyText,
  });

  let response;
  try {
    response = await handler(request, { ip, requestId: `local-${started.toString(36)}` });
    if (!(response instanceof Response)) {
      throw new Error("Function handler did not return a Response");
    }
  } catch (err) {
    console.error("[local] Unhandled error:", err);
    response = new Response(JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Terjadi kesalahan pada server." } }), {
      status: 500,
      headers: { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  const responseHeaders = {};
  response.headers.forEach((value, key) => {
    responseHeaders[key] = value;
  });
  const buffer = Buffer.from(await response.arrayBuffer());
  res.writeHead(response.status, responseHeaders);
  res.end(req.method === "HEAD" ? undefined : buffer);
  if (response.status >= 500) {
    console.error(`[local] ${req.method} ${pathname} -> ${response.status} (${Date.now() - started}ms)`);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || "/", `http://localhost:${PORT}`);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      await serveApi(req, res, url.pathname, url.search);
      return;
    }
    if (req.method === "GET" || req.method === "HEAD") {
      await serveStatic(req, res, url.pathname);
      return;
    }
    res.writeHead(405, { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    res.end("Method Not Allowed");
  } catch (err) {
    const status = err?.status === 413 ? 413 : 500;
    if (status === 500) console.error("[local] Request error:", err);
    if (!res.headersSent) {
      res.writeHead(status, { ...BASE_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    }
    res.end(JSON.stringify({ error: { code: status === 413 ? "PAYLOAD_TOO_LARGE" : "INTERNAL_ERROR", message: status === 413 ? "Ukuran permintaan terlalu besar." : "Terjadi kesalahan pada server." } }));
  }
});

server.keepAliveTimeout = 65_000;
server.headersTimeout = 70_000;
server.listen(PORT, () => {
  console.log(`[local] RecliumQuiz local server ready: http://localhost:${PORT}`);
  console.log("[local] API -> netlify/functions/api.mjs (in-process); static -> public/");
});
