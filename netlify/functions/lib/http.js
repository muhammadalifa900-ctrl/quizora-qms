export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const BASE_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

export function jsonResponse(data, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...BASE_HEADERS, ...headers },
  });
}

export function errorResponse(err) {
  const status = err instanceof HttpError ? err.status : 500;
  const code = err instanceof HttpError ? err.code : "INTERNAL_ERROR";
  const message = err instanceof HttpError ? err.message : "Terjadi kesalahan pada server.";
  const headers = {};

  if (status === 429 && err.extra?.retryAfter) {
    headers["Retry-After"] = String(err.extra.retryAfter);
  }

  const body = { error: { code, message } };
  if (err instanceof HttpError && err.extra?.details !== undefined) {
    body.error.details = err.extra.details;
  }
  return jsonResponse(body, { status, headers });
}
