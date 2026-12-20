import { HttpError } from "./http.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9._]{1,28}[a-z0-9]$/;

export function invalid(message) {
  return new HttpError(422, "VALIDATION_ERROR", message);
}

export function isUuid(value) {
  return typeof value === "string" && UUID_RE.test(value);
}

export function isEmail(value) {
  return typeof value === "string" && value.length <= 320 && EMAIL_RE.test(value.trim());
}

/** Usernames are stored lowercase: 3-30 chars, letters/digits/dots/underscores. */
export function normalizeUsername(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

export function isUsername(value) {
  return typeof value === "string" && USERNAME_RE.test(value);
}

export function requiredString(value, label, { min = 1, max = 255 } = {}) {
  if (typeof value !== "string") throw invalid(`${label} wajib diisi.`);
  const s = value.trim();
  if (s.length < min) throw invalid(min === 1 ? `${label} wajib diisi.` : `${label} minimal ${min} karakter.`);
  if (s.length > max) throw invalid(`${label} maksimal ${max} karakter.`);
  return s;
}

export function optionalString(value, label, { max = 5000 } = {}) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalid(`${label} harus berupa teks.`);
  const s = value.trim();
  if (s.length > max) throw invalid(`${label} maksimal ${max} karakter.`);
  return s;
}

export function requiredUuid(value, label) {
  if (!isUuid(value)) throw invalid(`${label} tidak valid.`);
  return value.toLowerCase();
}

export function intInRange(value, label, { min, max, fallback }) {
  if ((value === undefined || value === null || value === "") && fallback !== undefined) return fallback;
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  if (!Number.isInteger(n) || n < min || n > max) {
    throw invalid(`${label} harus bilangan bulat antara ${min} dan ${max}.`);
  }
  return n;
}

export function oneOf(value, label, allowed, fallback) {
  if ((value === undefined || value === null || value === "") && fallback !== undefined) return fallback;
  if (!allowed.includes(value)) {
    throw invalid(`${label} harus salah satu dari: ${allowed.join(", ")}.`);
  }
  return value;
}

export function isoDateTime(value, label) {
  if (typeof value !== "string" || !value.trim()) throw invalid(`${label} wajib diisi.`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw invalid(`${label} tidak valid.`);
  return d.toISOString();
}

export function parsePagination(query) {
  const rawPage = Number(query.page ?? 1);
  const rawLimit = Number(query.limit ?? 20);
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? Math.min(rawPage, 10000) : 1;
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(rawLimit, 100) : 20;
  return { page, limit, offset: (page - 1) * limit };
}

export function paginationMeta(total, page, limit) {
  return { page, limit, total, total_pages: Math.max(1, Math.ceil(total / limit)) };
}

export function sanitizeSearch(value, max = 80) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .slice(0, max)
    .replace(/[%_,()*\\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
