/* ==========================================================================
   RecliumQuiz — shared UI helpers (DOM, formatters, toasts, dialogs)
   ========================================================================== */
import { icon } from "./icons.js";

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export function debounce(fn, wait = 300) {
  let timer = null;
  return (...args) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn(...args);
    }, wait);
  };
}

/* ------------------------------------------------------------------ Toasts */
function ensureToastContainer() {
  let container = document.getElementById("toastContainer");
  if (!container) {
    container = document.createElement("div");
    container.id = "toastContainer";
    container.className = "toast-container";
    container.setAttribute("role", "status");
    container.setAttribute("aria-live", "polite");
    document.body.appendChild(container);
  }
  return container;
}

export function toast(message, type = "info", { duration = 4200 } = {}) {
  const container = ensureToastContainer();
  const icons = { success: "check-circle", error: "x-circle", warning: "alert-triangle", info: "info" };
  const node = document.createElement("div");
  node.className = `toast toast-${type}`;
  node.innerHTML = `${icon(icons[type] || "info")}<div class="toast-body"></div>`;
  node.querySelector(".toast-body").textContent = message;
  container.appendChild(node);

  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    node.classList.add("leaving");
    setTimeout(() => node.remove(), 220);
  };
  node.addEventListener("click", remove);
  setTimeout(remove, Math.max(1800, duration));
  return node;
}

/* ------------------------------------------------------------------ Confirm dialog */
/**
 * showConfirm({ title, message, confirmText, cancelText, variant: "primary"|"danger" })
 * Resolves true when confirmed, false otherwise.
 */
export function showConfirm({
  title = "Konfirmasi",
  message = "",
  confirmText = "Ya, lanjutkan",
  cancelText = "Batal",
  variant = "primary",
  iconName,
} = {}) {
  return new Promise((resolve) => {
    const dialog = document.createElement("dialog");
    dialog.className = "modal modal-sm";
    const iconTone = variant === "danger" ? "style-icon-danger" : "";
    const iconSvg = icon(iconName || (variant === "danger" ? "alert-triangle" : "info"));
    dialog.innerHTML = `
      <div class="modal-card">
        <div class="modal-head">
          <div class="confirm-head">
            <span class="confirm-icon ${iconTone}">${iconSvg}</span>
            <div>
              <h3 data-confirm-title></h3>
              <p data-confirm-message></p>
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn btn-secondary" data-cancel></button>
          <button type="button" class="btn ${variant === "danger" ? "btn-danger" : "btn-primary"}" data-confirm></button>
        </div>
      </div>`;
    dialog.querySelector("[data-confirm-title]").textContent = title;
    const msgEl = dialog.querySelector("[data-confirm-message]");
    msgEl.textContent = message;
    msgEl.classList.add("confirm-message");
    dialog.querySelector("[data-cancel]").textContent = cancelText;
    dialog.querySelector("[data-confirm]").textContent = confirmText;

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(value);
    };
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(false);
    });
    dialog.addEventListener("click", (event) => {
      if (event.target === dialog) finish(false);
    });
    dialog.querySelector("[data-confirm]").addEventListener("click", () => finish(true));
    dialog.querySelector("[data-cancel]").addEventListener("click", () => finish(false));
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.querySelector("[data-cancel]").focus();
  });
}

/* ------------------------------------------------------------------ Buttons */
export function setButtonLoading(button, loading, loadingText = "Memproses...") {
  if (!button) return;
  if (loading) {
    if (button.dataset.originalHtml === undefined) {
      button.dataset.originalHtml = button.innerHTML;
      button.dataset.wasDisabled = button.disabled ? "1" : "0";
    }
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    button.innerHTML = `<span class="spinner"></span><span>${escapeHtml(loadingText)}</span>`;
  } else {
    button.disabled = button.dataset.wasDisabled === "1";
    button.removeAttribute("aria-busy");
    if (button.dataset.originalHtml !== undefined) {
      button.innerHTML = button.dataset.originalHtml;
      delete button.dataset.originalHtml;
      delete button.dataset.wasDisabled;
    }
  }
}

/* ------------------------------------------------------------------ Formatters */
const dtfDateTime = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const dtfDate = new Intl.DateTimeFormat("id-ID", { day: "numeric", month: "short", year: "numeric" });
const dtfTime = new Intl.DateTimeFormat("id-ID", { hour: "2-digit", minute: "2-digit", hour12: false });
const dtfTimeSec = new Intl.DateTimeFormat("id-ID", {
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
});
const dtfLongDate = new Intl.DateTimeFormat("id-ID", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});
const numberFmt = new Intl.NumberFormat("id-ID");

function toDate(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export function formatDateTime(value) {
  const d = toDate(value);
  return d ? dtfDateTime.format(d).replace(",", " •") : "-";
}

export function formatLongDateTime(value) {
  const d = toDate(value);
  return d ? dtfLongDate.format(d).replace(",", " •") : "-";
}

export function formatDate(value) {
  const d = toDate(value);
  return d ? dtfDate.format(d) : "-";
}

export function formatTime(value, { seconds = false } = {}) {
  const d = toDate(value);
  if (!d) return "-";
  return (seconds ? dtfTimeSec : dtfTime).format(d).replace(/\./g, ":");
}

export function formatNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? numberFmt.format(n) : "0";
}

export function scorePercent(score, maxScore) {
  const s = Number(score);
  const m = Number(maxScore);
  if (!Number.isFinite(s) || !Number.isFinite(m) || m <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((s / m) * 100)));
}

export function formatDuration(totalSeconds) {
  if (totalSeconds === null || totalSeconds === undefined) return "-";
  const s = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (s < 60) return `${s} detik`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m < 60) return sec ? `${m} menit ${sec} detik` : `${m} menit`;
  const h = Math.floor(m / 60);
  const min = m % 60;
  return min ? `${h} jam ${min} menit` : `${h} jam`;
}

/** mm:ss or hh:mm:ss from milliseconds */
export function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Human friendly "2 hari 3 jam" style countdown for upcoming sessions */
export function formatLongCountdown(ms) {
  if (ms <= 0) return "segera";
  const totalMinutes = Math.ceil(ms / 60000);
  if (totalMinutes < 1) return "kurang dari 1 menit";
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  const parts = [];
  if (days) parts.push(`${days} hari`);
  if (hours) parts.push(`${hours} jam`);
  if (minutes && !days) parts.push(`${minutes} menit`);
  return parts.join(" ") || "kurang dari 1 menit";
}

export function relativeTime(value) {
  const d = toDate(value);
  if (!d) return "-";
  const diff = Date.now() - d.getTime();
  if (diff < 0) return formatDateTime(d);
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return "baru saja";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} menit lalu`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return `${hrs} jam lalu`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days} hari lalu`;
  return formatDateTime(d);
}

export function initials(name, email = "") {
  const source = String(name || "").trim() || String(email || "").trim();
  if (!source) return "?";
  const words = source.split(/[\s._-]+/).filter(Boolean);
  if (words.length >= 2 && /[a-zA-Z]/.test(words[0]) && /[a-zA-Z]/.test(words[1])) {
    return (words[0][0] + words[1][0]).toUpperCase();
  }
  return source.replace(/[^a-zA-Z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
}

export function optionLetter(index) {
  return String.fromCharCode(65 + index);
}

/** Date -> value for <input type="datetime-local"> in local time */
export function toLocalInputValue(date) {
  const d = toDate(date) || new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** <input type="datetime-local"> value -> ISO string (or null) */
export function fromLocalInputValue(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/* ------------------------------------------------------------------ Badges & labels */
const QUIZ_STATUS = {
  draft: { label: "Draft", variant: "badge-neutral" },
  published: { label: "Dipublikasikan", variant: "badge-success" },
  archived: { label: "Diarsipkan", variant: "badge-neutral" },
};

const SESSION_STATUS = {
  draft: { label: "Draft", variant: "badge-neutral" },
  scheduled: { label: "Terjadwal", variant: "badge-info" },
  open: { label: "Berlangsung", variant: "badge-success" },
  closed: { label: "Selesai", variant: "badge-neutral" },
  cancelled: { label: "Dibatalkan", variant: "badge-danger" },
};

const ATTEMPT_STATUS = {
  in_progress: { label: "Sedang mengerjakan", variant: "badge-info" },
  submitted: { label: "Selesai", variant: "badge-success" },
  expired: { label: "Kedaluwarsa", variant: "badge-warning" },
};

export function quizStatusBadge(status) {
  const info = QUIZ_STATUS[status] || { label: status || "-", variant: "badge-neutral" };
  return `<span class="badge ${info.variant}">${escapeHtml(info.label)}</span>`;
}

export function sessionStatusBadge(status) {
  const info = SESSION_STATUS[status] || { label: status || "-", variant: "badge-neutral" };
  const dot = status === "open" ? '<span class="pulse-dot"></span>' : "";
  return `<span class="badge ${info.variant}">${dot}${escapeHtml(info.label)}</span>`;
}

export function attemptStatusBadge(status) {
  const info = ATTEMPT_STATUS[status] || { label: status || "-", variant: "badge-neutral" };
  return `<span class="badge ${info.variant}">${escapeHtml(info.label)}</span>`;
}

export function modeLabel(mode) {
  return mode === "scheduled" ? "Terjadwal" : "Manual";
}

export function releaseLabel(release) {
  if (release === "after_close") return "Setelah sesi ditutup";
  if (release === "hidden") return "Disembunyikan dari peserta";
  return "Langsung setelah submit";
}

export function releaseShort(release) {
  if (release === "after_close") return "Setelah ditutup";
  if (release === "hidden") return "Disembunyikan";
  return "Langsung";
}

/* ------------------------------------------------------------------ HTML snippets */
export function loadingHtml(text = "Memuat data...") {
  return `<div class="loading-block"><span class="spinner spinner-primary spinner-lg"></span><span>${escapeHtml(text)}</span></div>`;
}

export function errorHtml(message = "Gagal memuat data.", { retry = true } = {}) {
  return `
    <div class="empty-state">
      <span class="empty-icon empty-icon-danger">${icon("alert-triangle")}</span>
      <h3>Terjadi kendala</h3>
      <p>${escapeHtml(message)}</p>
      ${retry ? `<button type="button" class="btn btn-secondary" data-retry>${icon("refresh")}Coba Lagi</button>` : ""}
    </div>`;
}

export function emptyHtml({ iconName = "inbox", title = "Belum ada data", text = "", actionHtml = "" } = {}) {
  return `
    <div class="empty-state">
      <span class="empty-icon">${icon(iconName)}</span>
      <h3>${escapeHtml(title)}</h3>
      ${text ? `<p>${escapeHtml(text)}</p>` : ""}
      ${actionHtml}
    </div>`;
}

export function renderPagination(element, pagination, onChange) {
  if (!element) return;
  const { page = 1, total_pages: totalPages = 1, total = 0, limit = 20 } = pagination || {};
  if (!total || totalPages <= 1) {
    element.innerHTML = "";
    element.classList.add("hidden");
    return;
  }
  element.classList.remove("hidden");
  const from = (page - 1) * limit + 1;
  const to = Math.min(total, page * limit);
  element.innerHTML = `
    <div>Menampilkan <strong>${escapeHtml(from)}–${escapeHtml(to)}</strong> dari <strong>${escapeHtml(total)}</strong> data</div>
    <div class="pagination-actions">
      <button type="button" class="btn btn-secondary btn-sm" data-page="${page - 1}" ${page <= 1 ? "disabled" : ""}>${icon("chevron-left")}Sebelumnya</button>
      <button type="button" class="btn btn-secondary btn-sm" data-page="${page + 1}" ${page >= totalPages ? "disabled" : ""}>Berikutnya${icon("chevron-right")}</button>
    </div>`;
  $$("button[data-page]", element).forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = Number(btn.dataset.page);
      if (Number.isInteger(next) && next >= 1 && next <= totalPages && next !== page) onChange(next);
    });
  });
}

/** Injects a retry handler into a container showing errorHtml(). */
export function bindRetry(container, handler) {
  const btn = container.querySelector("[data-retry]");
  if (btn) btn.addEventListener("click", handler);
}

export function buildQuery(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}
