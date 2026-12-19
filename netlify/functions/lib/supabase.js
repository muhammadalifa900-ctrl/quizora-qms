export class DbError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "DbError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const eq = (value) => `eq.${value}`;
export const inList = (values) => `in.(${values.join(",")})`;

/**
 * Minimal Supabase REST (PostgREST) client using fetch.
 * Uses the service_role key and MUST only ever run on the server.
 */
export class SupabaseRest {
  constructor(url, key) {
    this.url = url.replace(/\/+$/, "");
    this.key = key;
  }

  async request(method, path, { query, body, headers = {}, prefer } = {}) {
    const url = new URL(this.url + path);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined || v === null) continue;
        url.searchParams.set(k, String(v));
      }
    }

    const h = {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      Accept: "application/json",
      ...headers,
    };
    if (body !== undefined) h["Content-Type"] = "application/json";
    if (prefer) h.Prefer = prefer;

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: h,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      throw new DbError(0, "NETWORK", "Tidak dapat terhubung ke database.");
    }

    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }

    if (!res.ok) {
      const msg =
        data && typeof data === "object"
          ? data.message || data.error_description || data.msg || data.hint || "Database error"
          : "Database error";
      throw new DbError(res.status, (data && (data.code || data.error)) || "DB_ERROR", msg, data);
    }

    return { data, headers: res.headers };
  }

  async select(table, query = {}) {
    const { data } = await this.request("GET", `/rest/v1/${table}`, { query });
    if (Array.isArray(data)) return data;
    return data ? [data] : [];
  }

  async selectWithCount(table, query = {}) {
    const { data, headers } = await this.request("GET", `/rest/v1/${table}`, {
      query,
      prefer: "count=exact",
    });
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    const contentRange = headers.get("content-range") || "";
    const totalRaw = contentRange.includes("/") ? Number(contentRange.split("/")[1]) : rows.length;
    const total = Number.isFinite(totalRaw) ? totalRaw : rows.length;
    return { data: rows, total };
  }

  async selectOne(table, query = {}) {
    const rows = await this.select(table, { ...query, limit: "1" });
    return rows[0] ?? null;
  }

  async insert(table, rows, { single = false } = {}) {
    const headers = single ? { Accept: "application/vnd.pgrst.object+json" } : {};
    const { data } = await this.request("POST", `/rest/v1/${table}`, {
      body: rows,
      prefer: "return=representation",
      headers,
    });
    if (single) return data;
    return Array.isArray(data) ? data : [data];
  }

  async update(table, match, patch) {
    const query = {};
    for (const [k, v] of Object.entries(match)) {
      query[k] = typeof v === "string" && /^(eq|neq|gt|gte|lt|lte|in|is|like|ilike)\./.test(v) ? v : `eq.${v}`;
    }
    const { data } = await this.request("PATCH", `/rest/v1/${table}`, {
      query,
      body: patch,
      prefer: "return=representation",
    });
    return Array.isArray(data) ? data : data ? [data] : [];
  }

  async remove(table, match) {
    const query = {};
    for (const [k, v] of Object.entries(match)) query[k] = `eq.${v}`;
    const { data } = await this.request("DELETE", `/rest/v1/${table}`, {
      query,
      prefer: "return=representation",
    });
    return Array.isArray(data) ? data : data ? [data] : [];
  }

  async rpc(fn, args = {}) {
    const { data } = await this.request("POST", `/rest/v1/rpc/${fn}`, { body: args });
    return data;
  }
}
