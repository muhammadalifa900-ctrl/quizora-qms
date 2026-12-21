/* ==========================================================================
   RecliumQuiz — Participant dashboard (available sessions, history, results)
   ========================================================================== */
import { api, requireAuth, signOut, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  toast,
  showConfirm,
  setButtonLoading,
  formatDateTime,
  formatLongDateTime,
  formatNumber,
  scorePercent,
  formatDuration,
  formatCountdown,
  formatLongCountdown,
  initials,
  optionLetter,
  attemptStatusBadge,
  sessionStatusBadge,
  loadingHtml,
  errorHtml,
  emptyHtml,
  renderPagination,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";
import { renderSafetyView, cleanupSafetyView, stopSafetyTracker } from "./user-safety.js";
import { renderSecretWordsView, cleanupSecretWordsView } from "./user-secret-words.js";

/* ------------------------------------------------------------------ State */
let profile = null;
let handlingRoute = false;
let pendingRoute = false;
let lastRoute = null;
let serverOffset = 0;

let dashRoot = null;
let dashTicker = null;
let dashReqToken = 0;
let dashAutoReloadArmed = false;
let refreshDashboardView = null;

const HISTORY_LIMIT = 10;
const historyState = { page: 1 };

const VIEW_META = {
  dashboard: { title: "Dasbor", sub: "Sesi quiz tersedia dan riwayat hasil Anda", view: "view-dashboard" },
  results: { title: "Hasil Saya", sub: "Riwayat percobaan quiz yang pernah Anda kerjakan", view: "view-results" },
  resultDetail: { title: "Rincian Hasil", sub: "Skor dan rincian jawaban Anda", view: "view-result-detail" },
  safety: { title: "Safety Check-in", sub: "Berbagi lokasi sukarela dan kabar aman ke panitia", view: "view-safety" },
  "secret-words": {
    title: "Secret Words",
    sub: "Bank huruf bersama, posisi terbuka, dan tebakan kalimat rahasia grup",
    view: "view-secret-words",
  },
};

function serverNow() {
  return Date.now() + serverOffset;
}

/* ------------------------------------------------------------------ Shell helpers */
function closeSidebar() {
  $("#sidebar").classList.remove("open");
  $("#sidebarOverlay").classList.remove("active");
  $("#menuBtn").setAttribute("aria-expanded", "false");
}

function setActiveNav(name) {
  const primary = name === "resultDetail" ? "results" : name;
  $$(".side-link").forEach((link) => {
    const active = link.dataset.nav === primary;
    link.classList.toggle("active", active);
    if (active) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
  });
}

function showView(viewId) {
  $$(".view").forEach((view) => {
    const active = view.id === viewId;
    view.classList.toggle("active", active);
    view.setAttribute("aria-hidden", active ? "false" : "true");
  });
}

function updateTopbar(meta) {
  $("#topbarTitle").textContent = meta.title;
  $("#topbarSub").textContent = meta.sub;
  document.title = `${meta.title} — RecliumQuiz`;
}

function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart] = raw.split("?");
  const segments = pathPart.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  if (!segments.length || segments[0] === "dashboard") return { name: "dashboard", key: "dashboard" };
  if (segments[0] === "safety") return { name: "safety", key: "safety" };
  if (segments[0] === "secret-words") return { name: "secret-words", key: "secret-words" };
  if (segments[0] === "results") {
    if (segments[1]) return { name: "resultDetail", id: segments[1], key: `results/${segments[1]}` };
    return { name: "results", key: "results" };
  }
  return null;
}

/* ==========================================================================
   Dashboard
   ========================================================================== */
function greetingText() {
  const hour = new Date(serverNow()).getHours();
  if (hour >= 4 && hour < 11) return "Selamat pagi";
  if (hour >= 11 && hour < 15) return "Selamat siang";
  if (hour >= 15 && hour < 18) return "Selamat sore";
  return "Selamat malam";
}

function statCard({ label, value, foot, iconName, tone = "" }) {
  return `
    <article class="stat-card">
      <div class="stat-top">
        <span class="stat-label">${escapeHtml(label)}</span>
        <span class="stat-icon ${tone}" aria-hidden="true">${icon(iconName)}</span>
      </div>
      <div class="stat-value">${escapeHtml(value)}</div>
      <div class="stat-foot">${escapeHtml(foot)}</div>
    </article>`;
}

function availableCardHtml(s) {
  const title = s.title || s.quiz_title || "Sesi Quiz";
  const closesMs = s.closes_at ? new Date(s.closes_at).getTime() : null;
  const desc = s.description?.trim() ? s.description : "Tidak ada deskripsi untuk sesi ini.";
  const state = s.user_state;

  let actionHtml;
  let badgeHtml = "";
  let attemptsText = `Percobaan ke-${formatNumber(Math.min(s.attempts_used + 1, s.max_attempts))} dari ${formatNumber(s.max_attempts)}`;

  if (state === "in_progress") {
    badgeHtml = '<span class="badge badge-info">Sedang dikerjakan</span>';
    attemptsText = `Percobaan ${formatNumber(s.attempts_used)} dari ${formatNumber(s.max_attempts)} sedang berjalan`;
    actionHtml = `<a class="btn btn-primary" href="/quiz.html?attempt=${encodeURIComponent(s.in_progress_attempt_id)}">${icon("play")}Lanjutkan Mengerjakan</a>`;
  } else if (state === "exhausted") {
    badgeHtml = '<span class="badge badge-neutral">Kesempatan habis</span>';
    attemptsText = `Seluruh ${formatNumber(s.max_attempts)} percobaan telah digunakan`;
    actionHtml = `<button type="button" class="btn btn-secondary" disabled>${icon("ban")}Kesempatan Habis</button>`;
  } else {
    actionHtml = `<button type="button" class="btn btn-primary" data-start-session="${escapeHtml(s.id)}" data-title="${escapeHtml(
      title
    )}" data-count="${escapeHtml(s.question_count)}" data-points="${escapeHtml(s.total_points)}" data-max="${escapeHtml(
      s.max_attempts
    )}" data-used="${escapeHtml(s.attempts_used)}" data-closes="${s.closes_at ? escapeHtml(s.closes_at) : ""}">${icon("play")}Mulai Quiz</button>`;
  }

  const closeMeta = closesMs
    ? `${icon("clock")}Berakhir ${escapeHtml(formatDateTime(s.closes_at))} &bull; <strong data-close-countdown="${escapeHtml(s.closes_at)}">${escapeHtml(
        formatCountdown(closesMs - serverNow())
      )}</strong>`
    : `${icon("clock")}Tanpa batas waktu`;

  return `
    <article class="session-card quiz-available-card">
      <div class="session-main">
        <div class="session-title-row">
          <h3>${escapeHtml(title)}</h3>
          <span class="badge badge-success"><span class="pulse-dot"></span>Berlangsung</span>
          ${badgeHtml}
        </div>
        <div class="session-quiz">Quiz: ${escapeHtml(s.quiz_title || "-")}</div>
        <p class="session-desc">${escapeHtml(desc)}</p>
        <div class="session-meta">
          <span>${icon("list")}${formatNumber(s.question_count)} pertanyaan</span>
          <span>${icon("award")}${formatNumber(s.total_points)} poin</span>
          <span>${icon("users")}${escapeHtml(attemptsText)}</span>
          <span>${closeMeta}</span>
        </div>
        ${s.instructions?.trim() ? `<div class="instructions-box">${escapeHtml(s.instructions)}</div>` : ""}
      </div>
      <div class="session-actions">${actionHtml}</div>
    </article>`;
}

function upcomingCardHtml(s) {
  const title = s.title || s.quiz_title || "Sesi Quiz";
  const startMs = new Date(s.scheduled_start_at).getTime();
  const remaining = startMs - serverNow();
  const desc = s.description?.trim() ? s.description : "Tidak ada deskripsi untuk sesi ini.";
  return `
    <article class="session-card quiz-available-card">
      <div class="session-main">
        <div class="session-title-row">
          <h3>${escapeHtml(title)}</h3>
          <span class="badge badge-info">${icon("calendar")}Terjadwal</span>
        </div>
        <div class="session-quiz">Quiz: ${escapeHtml(s.quiz_title || "-")}</div>
        <p class="session-desc">${escapeHtml(desc)}</p>
        <div class="session-meta">
          <span>${icon("list")}${formatNumber(s.question_count)} pertanyaan • ${formatNumber(s.total_points)} poin</span>
          <span>${icon("calendar")}Mulai ${escapeHtml(formatLongDateTime(s.scheduled_start_at))}</span>
          <span>${icon("timer")}Berakhir ${escapeHtml(formatLongDateTime(s.scheduled_end_at))}</span>
          <span>${icon("users")}Maks. ${formatNumber(s.max_attempts)} percobaan</span>
        </div>
      </div>
      <div class="session-actions">
        <div class="upcoming-countdown">
          <span class="count-label">Mulai dalam</span>
          <strong data-start-countdown="${escapeHtml(s.scheduled_start_at)}">${escapeHtml(
            remaining <= 0 ? "Segera dimulai..." : formatLongCountdown(remaining)
          )}</strong>
          <span class="muted upcoming-note">Sesi terbuka otomatis sesuai jadwal</span>
        </div>
      </div>
    </article>`;
}

function scoreCellHtml(r) {
  if (r.released) {
    return `<strong>${formatNumber(r.score)}</strong> / ${formatNumber(r.max_score)} <span class="muted">(${scorePercent(
      r.score,
      r.max_score
    )}%)</span>`;
  }
  if (r.status === "submitted") {
    return `<span class="muted">${icon("lock")} Belum dirilis</span>${
      r.message ? `<div class="cell-sub">${escapeHtml(r.message)}</div>` : ""
    }`;
  }
  if (r.status === "in_progress") return '<span class="muted">Sedang dikerjakan</span>';
  if (r.status === "expired") return `<span class="muted">—</span>${r.message ? `<div class="cell-sub">${escapeHtml(r.message)}</div>` : ""}`;
  return '<span class="muted">—</span>';
}

function resultActionHtml(r) {
  if (r.status === "in_progress") {
    return `<a class="link-btn" href="/quiz.html?attempt=${encodeURIComponent(r.id)}">Lanjutkan</a>`;
  }
  return `<a class="link-btn" href="#/results/${encodeURIComponent(r.id)}">Lihat rincian</a>`;
}

function recentTableHtml(items) {
  if (!items.length) {
    return emptyHtml({
      iconName: "trophy",
      title: "Belum ada riwayat",
      text: "Hasil quiz yang Anda kerjakan akan muncul di sini setelah Anda memulai sesi.",
    });
  }
  const rows = items
    .map(
      (r) => `
      <tr>
        <td>
          <div class="cell-main">${escapeHtml(r.session_title || "Sesi Quiz")}</div>
          <div class="cell-sub">${escapeHtml(r.quiz_title || "")}</div>
        </td>
        <td>Ke-${formatNumber(r.attempt_number)}</td>
        <td>${attemptStatusBadge(r.status)}</td>
        <td class="text-nowrap">${escapeHtml(formatDateTime(r.started_at))}</td>
        <td class="text-nowrap">${r.submitted_at ? escapeHtml(formatDateTime(r.submitted_at)) : '<span class="muted">—</span>'}</td>
        <td class="text-nowrap">${scoreCellHtml(r)}</td>
        <td class="cell-actions">${resultActionHtml(r)}</td>
      </tr>`
    )
    .join("");
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Sesi</th>
            <th>Percobaan</th>
            <th>Status</th>
            <th>Mulai</th>
            <th>Dikumpulkan</th>
            <th>Skor</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function dashboardHtml({ available, upcoming, recent, recentPagination }) {
  const firstName = (profile.full_name || profile.email || "Peserta").trim().split(/\s+/)[0];
  const usable = available.filter((s) => s.user_state !== "exhausted").length;
  const nextUpcoming = upcoming[0];
  const nextStartMs = nextUpcoming ? new Date(nextUpcoming.scheduled_start_at).getTime() : 0;
  const nextRemaining = nextUpcoming ? nextStartMs - serverNow() : 0;

  return `
    <div class="dash-hero">
      <div>
        <h1>${escapeHtml(greetingText())}, ${escapeHtml(firstName)}!</h1>
        <p>Siap mengerjakan quiz hari ini? Berikut sesi yang tersedia dan perkembangan hasil Anda.</p>
      </div>
      <div class="view-actions">
        <a class="btn btn-secondary" href="#/safety">${icon("shield")}Safety Check-in</a>
        <button type="button" class="btn btn-secondary" data-dash-refresh>${icon("refresh")}Muat Ulang</button>
      </div>
    </div>

    <div class="stats-grid cols-3">
      ${statCard({
        label: "Sesi Tersedia",
        value: formatNumber(available.length),
        foot: available.length ? `${formatNumber(usable)} dapat Anda kerjakan sekarang` : "Belum ada sesi yang dibuka",
        iconName: "zap",
      })}
      ${statCard({
        label: "Sesi Akan Datang",
        value: formatNumber(upcoming.length),
        foot: nextUpcoming ? `Terdekat mulai ${formatLongCountdown(nextRemaining)}` : "Belum ada jadwal berikutnya",
        iconName: "calendar",
        tone: "blue",
      })}
      ${statCard({
        label: "Riwayat Percobaan",
        value: formatNumber(recentPagination.total || 0),
        foot: "Total percobaan quiz yang pernah Anda ikuti",
        iconName: "trophy",
        tone: "green",
      })}
    </div>

    <div class="section-head">
      <h2>Sesi Tersedia Sekarang</h2>
      <span class="section-count">${
        available.length ? `${formatNumber(available.length)} sesi sedang berlangsung` : "Tidak ada sesi terbuka"
      }</span>
    </div>
    <div class="session-list">
      ${
        available.length
          ? available.map(availableCardHtml).join("")
          : emptyHtml({
              iconName: "inbox",
              title: "Belum ada sesi yang dapat dikerjakan",
              text: "Sesi quiz yang dibuka oleh administrator akan muncul di sini. Sesi terjadwal akan otomatis terbuka sesuai jadwalnya.",
            })
      }
    </div>

    <div class="section-head">
      <h2>Akan Datang</h2>
      <span class="section-count">${
        upcoming.length ? `${formatNumber(upcoming.length)} sesi terjadwal` : "Belum ada sesi terjadwal"
      }</span>
    </div>
    <div class="session-list">
      ${
        upcoming.length
          ? upcoming.map(upcomingCardHtml).join("")
          : emptyHtml({
              iconName: "calendar",
              title: "Tidak ada sesi terjadwal",
              text: "Saat ini belum ada sesi quiz terjadwal berikutnya. Halaman ini akan memperbarui hitungan waktu secara otomatis.",
            })
      }
    </div>

    <div class="section-head">
      <h2>Hasil Terbaru</h2>
      <span class="section-count"></span>
      <a class="link-btn" href="#/results">Lihat semua hasil ${icon("arrow-right")}</a>
    </div>
    ${recentTableHtml(recent)}`;
}

function stopDashTicker() {
  if (dashTicker) {
    clearInterval(dashTicker);
    dashTicker = null;
  }
}

function tickDashboardCountdowns() {
  if (!dashRoot || !document.contains(dashRoot) || lastRoute?.name !== "dashboard") {
    stopDashTicker();
    return;
  }
  const now = serverNow();
  let reloadNeeded = false;

  $$("[data-start-countdown]", dashRoot).forEach((el) => {
    const target = new Date(el.dataset.startCountdown).getTime();
    const remaining = target - now;
    el.textContent = remaining <= 0 ? "Segera dimulai..." : formatLongCountdown(remaining);
    if (remaining <= 0) reloadNeeded = true;
  });

  $$("[data-close-countdown]", dashRoot).forEach((el) => {
    const target = new Date(el.dataset.closeCountdown).getTime();
    const remaining = target - now;
    el.textContent = remaining <= 0 ? "berakhir" : formatCountdown(remaining);
    if (remaining <= 0) reloadNeeded = true;
  });

  if (reloadNeeded && !dashAutoReloadArmed) {
    dashAutoReloadArmed = true;
    // Give the server a moment to flip session states, then refresh once.
    setTimeout(() => {
      if (lastRoute?.name === "dashboard" && typeof refreshDashboardView === "function") {
        refreshDashboardView(true);
      }
      dashAutoReloadArmed = false;
    }, 1600);
  }
}

async function startSessionFromCard(button) {
  const { startSession, title, count, points, max, used, closes } = button.dataset;
  const nextNumber = Number(used) + 1;
  const confirmed = await showConfirm({
    title: `Mulai "${title}"?`,
    message: `Percobaan ke-${nextNumber} dari ${max} • ${count} pertanyaan • ${points} poin${
      closes ? ` • Berakhir ${formatDateTime(closes)}` : ""
    }. Waktu mulai berjalan begitu Anda menekan tombol mulai, dan jawaban tersimpan otomatis. Pastikan Anda siap sebelum melanjutkan.`,
    confirmText: "Ya, Mulai Sekarang",
    cancelText: "Batal",
    iconName: "play",
  });
  if (!confirmed) return;

  setButtonLoading(button, true, "Menyiapkan quiz...");
  try {
    const data = await api("/api/attempts/start", { method: "POST", body: { session_id: startSession } });
    if (data.resumed) toast("Melanjutkan percobaan yang masih berlangsung...", "info");
    location.href = `/quiz.html?attempt=${encodeURIComponent(data.attempt_id)}`;
  } catch (err) {
    toast(errorMessage(err), "error");
    setButtonLoading(button, false);
    // Session state may have changed (closed, expired, attempts exhausted): refresh.
    if (lastRoute?.name === "dashboard" && typeof refreshDashboardView === "function") {
      setTimeout(() => refreshDashboardView(true), 900);
    }
  }
}

async function renderDashboard(container) {
  const root = document.createElement("div");
  container.replaceChildren(root);
  dashRoot = root;
  root.innerHTML = loadingHtml("Memuat sesi dan hasil Anda...");

  async function load({ silent = false } = {}) {
    const myToken = ++dashReqToken;
    if (!silent) root.innerHTML = loadingHtml("Memuat sesi dan hasil Anda...");
    try {
      const [availData, resultsData] = await Promise.all([
        api("/api/sessions/available"),
        api(`/api/results?page=1&limit=5`),
      ]);
      if (myToken !== dashReqToken) return;
      serverOffset = new Date(availData.server_now || Date.now()).getTime() - Date.now();
      root.innerHTML = dashboardHtml({
        available: availData.available || [],
        upcoming: availData.upcoming || [],
        recent: resultsData.items || [],
        recentPagination: resultsData.pagination || {},
      });
      stopDashTicker();
      tickDashboardCountdowns();
      dashTicker = setInterval(tickDashboardCountdowns, 1000);
    } catch (err) {
      if (myToken !== dashReqToken) return;
      stopDashTicker();
      root.innerHTML = errorHtml(errorMessage(err));
      bindRetry(root, () => load());
    }
  }

  // Stable reload hook that always targets the latest dashboard render.
  refreshDashboardView = (silent) => {
    if (lastRoute?.name === "dashboard") load({ silent });
  };

  root.addEventListener("click", (event) => {
    const t = event.target;
    if (!t || !t.closest) return;

    const refreshBtn = t.closest("[data-dash-refresh]");
    if (refreshBtn) {
      setButtonLoading(refreshBtn, true, "Memuat...");
      load().finally(() => setButtonLoading(refreshBtn, false));
      return;
    }

    const startBtn = t.closest("[data-start-session]");
    if (startBtn && !startBtn.disabled) startSessionFromCard(startBtn);
  });

  await load();
}

/* ==========================================================================
   "Hasil Saya" — paginated history
   ========================================================================== */
function historyTableHtml(items) {
  const rows = items
    .map(
      (r) => `
      <tr>
        <td>
          <div class="cell-main">${escapeHtml(r.session_title || "Sesi Quiz")}</div>
          <div class="cell-sub">${escapeHtml(r.quiz_title || "")}</div>
        </td>
        <td>Ke-${formatNumber(r.attempt_number)}</td>
        <td>${attemptStatusBadge(r.status)}</td>
        <td class="text-nowrap">${escapeHtml(formatDateTime(r.started_at))}</td>
        <td class="text-nowrap">${r.submitted_at ? escapeHtml(formatDateTime(r.submitted_at)) : '<span class="muted">—</span>'}</td>
        <td class="text-nowrap">${scoreCellHtml(r)}</td>
        <td class="cell-actions">${resultActionHtml(r)}</td>
      </tr>`
    )
    .join("");
  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Sesi</th>
            <th>Percobaan</th>
            <th>Status</th>
            <th>Mulai</th>
            <th>Dikumpulkan</th>
            <th>Skor</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function renderHistory(container) {
  const root = document.createElement("div");
  container.replaceChildren(root);

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1>Hasil Saya</h1>
        <p>Riwayat seluruh percobaan quiz Anda. Skor dan rincian jawaban mengikuti kebijakan rilis hasil dari masing-masing sesi.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" id="historyRefreshBtn">${icon("refresh")}Muat Ulang</button>
      </div>
    </div>
    <div id="historyBody" aria-live="polite"></div>
    <nav class="pagination hidden" id="historyPagination" aria-label="Navigasi halaman riwayat hasil"></nav>
  `;

  const body = $("#historyBody", root);
  const paginationEl = $("#historyPagination", root);
  const refreshBtn = $("#historyRefreshBtn", root);
  let reqToken = 0;

  async function load() {
    const token = ++reqToken;
    body.innerHTML = loadingHtml("Memuat riwayat hasil...");
    paginationEl.classList.add("hidden");
    try {
      const data = await api(`/api/results?page=${historyState.page}&limit=${HISTORY_LIMIT}`);
      if (token !== reqToken) return;
      const items = data.items || [];
      const pagination = data.pagination || {};
      if (items.length === 0 && pagination.total > 0 && historyState.page > 1) {
        historyState.page -= 1;
        await load();
        return;
      }
      if (items.length === 0) {
        body.innerHTML = emptyHtml({
          iconName: "trophy",
          title: "Belum ada riwayat quiz",
          text: "Anda belum pernah mengerjakan quiz. Buka dasbor untuk melihat sesi yang sedang tersedia.",
          actionHtml: `<a class="btn btn-primary" href="#/dashboard">${icon("play")}Lihat Sesi Tersedia</a>`,
        });
        paginationEl.classList.add("hidden");
        paginationEl.innerHTML = "";
        return;
      }
      body.innerHTML = historyTableHtml(items);
      renderPagination(paginationEl, pagination, (page) => {
        historyState.page = page;
        load();
        root.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    } catch (err) {
      if (token !== reqToken) return;
      body.innerHTML = errorHtml(errorMessage(err));
      bindRetry(body, load);
    }
  }

  refreshBtn.addEventListener("click", () => {
    setButtonLoading(refreshBtn, true, "Memuat...");
    load().finally(() => setButtonLoading(refreshBtn, false));
  });

  await load();
}

/* ==========================================================================
   Result detail (participant view — never receives answer keys)
   ========================================================================== */
function userBreakdownItemHtml(item, index) {
  const answered = Boolean(item.selected_option_id);
  const isCorrect = item.is_correct === true;
  const toneClass = !answered ? "" : isCorrect ? "correct" : "wrong";

  let statusHtml;
  if (!answered) {
    statusHtml = `<span class="answer-status muted">${icon("x")}Tidak dijawab</span>`;
  } else if (isCorrect) {
    statusHtml = `<span class="answer-status text-success">${icon("check-circle")}Benar</span>`;
  } else {
    statusHtml = `<span class="answer-status text-danger">${icon("x-circle")}Salah</span>`;
  }

  const pointsHtml = `<span class="breakdown-points">${formatNumber(answered ? item.points_awarded : 0)} / ${formatNumber(
    item.points
  )} poin</span>`;

  const optionsHtml = (item.options || [])
    .map((o, oi) => {
      const selected = o.id === item.selected_option_id;
      const cls = selected ? (isCorrect ? "correct-answer" : "selected-wrong") : "";
      return `
        <li class="${cls}">
          <span class="opt-letter" aria-hidden="true">${optionLetter(oi)}.</span>
          <span class="opt-text">${escapeHtml(o.text)}</span>
          ${selected ? '<span class="mark">Jawaban Anda</span>' : ""}
        </li>`;
    })
    .join("");

  return `
    <article class="breakdown-item ${toneClass}">
      <div class="breakdown-top">
        <div class="breakdown-prompt"><span class="q-index">${index + 1}.</span>${escapeHtml(item.prompt)}</div>
        <div class="breakdown-top-right">${statusHtml}${pointsHtml}</div>
      </div>
      <ul class="breakdown-options">${optionsHtml}</ul>
      ${answered ? "" : '<p class="options-hint unanswered-note">Anda tidak menjawab pertanyaan ini.</p>'}
    </article>`;
}

function userDetailMetaHtml(detail, { includeScore }) {
  const { attempt, session, result } = detail;
  const boxes = [];
  const box = (label, valueHtml) =>
    `<div class="meta-box"><div class="meta-label">${escapeHtml(label)}</div><div class="meta-value">${valueHtml}</div></div>`;

  if (includeScore) {
    boxes.push(box("Skor", `${formatNumber(result.score)} / ${formatNumber(result.max_score)}`));
    boxes.push(box("Jawaban Benar", `${formatNumber(result.correct_count)} / ${formatNumber(result.total_questions)}`));
    boxes.push(box("Waktu Pengerjaan", escapeHtml(formatDuration(result.time_spent_seconds))));
  } else if (attempt.status === "in_progress") {
    boxes.push(box("Waktu Pengerjaan", '<span class="muted">Sedang berjalan</span>'));
  } else if (attempt.status === "expired") {
    boxes.push(box("Waktu Pengerjaan", escapeHtml(formatDuration(attempt.time_spent_seconds))));
  }

  boxes.push(box("Mulai Dikerjakan", escapeHtml(formatDateTime(attempt.started_at))));
  boxes.push(
    box("Dikumpulkan", attempt.submitted_at ? escapeHtml(formatDateTime(attempt.submitted_at)) : '<span class="muted">—</span>')
  );
  boxes.push(
    box("Batas Waktu", attempt.deadline_at ? escapeHtml(formatDateTime(attempt.deadline_at)) : "Tanpa batas waktu")
  );
  boxes.push(box("Status Sesi", sessionStatusBadge(session.status)));

  return boxes.join("");
}

function userResultDetailHtml(detail) {
  const { attempt, session, result, breakdown } = detail;
  const title = session.title || session.quiz_title || "Sesi Quiz";
  const released = Boolean(result?.released);
  const inProgress = attempt.status === "in_progress";
  const expired = attempt.status === "expired" || Boolean(result?.expired);

  let summaryHtml = "";
  let breakdownSection = "";

  if (released) {
    const pct = scorePercent(result.score, result.max_score);
    summaryHtml = `
      <div class="score-hero">
        <div class="score-ring" data-score-ring="${pct}">
          <div class="score-ring-inner">${pct}%</div>
        </div>
        <div class="score-hero-info">
          <h3>${formatNumber(result.score)} dari ${formatNumber(result.max_score)} poin</h3>
          <p>${formatNumber(result.correct_count)} dari ${formatNumber(result.total_questions)} jawaban benar</p>
          <p class="muted">${escapeHtml(title)}</p>
        </div>
      </div>`;

    const items = Array.isArray(breakdown) ? breakdown.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0)) : [];
    breakdownSection = `
      <section class="card result-breakdown-card" aria-labelledby="userBreakdownHeading">
        <div class="card-header">
          <h3 id="userBreakdownHeading">Rincian Jawaban</h3>
          <span class="muted">${formatNumber(items.length)} pertanyaan</span>
        </div>
        <div class="card-body">
          ${
            items.length
              ? `<div class="breakdown-list">${items.map(userBreakdownItemHtml).join("")}</div>`
              : emptyHtml({
                  iconName: "clipboard-check",
                  title: "Tidak ada rincian jawaban",
                  text: "Rincian jawaban tidak tersedia untuk percobaan ini.",
                })
          }
        </div>
      </section>`;
  } else if (inProgress) {
    summaryHtml = `
      <div class="result-notice">
        ${icon("info")}
        <div>Anda masih mengerjakan quiz ini. Selesaikan dan kumpulkan jawaban Anda untuk melihat skor dan rincian jawaban.</div>
      </div>`;
    breakdownSection = `
      <div class="result-detail-action">
        <a class="btn btn-primary" href="/quiz.html?attempt=${encodeURIComponent(attempt.id)}">${icon("play")}Lanjutkan Mengerjakan</a>
      </div>`;
  } else if (expired) {
    summaryHtml = `
      <div class="result-notice result-notice-warning">
        ${icon("alert-triangle")}
        <div>Pengerjaan ini <strong>kedaluwarsa</strong> — waktu pengerjaan habis atau sesi telah ditutup sebelum jawaban dikumpulkan. Percobaan yang kedaluwarsa tidak dinilai.</div>
      </div>`;
  } else {
    summaryHtml = `
      <div class="result-notice">
        ${icon("lock")}
        <div>${escapeHtml(result?.message || "Hasil belum tersedia.")} Jawaban Anda sudah tersimpan dan dikumpulkan dengan aman.</div>
      </div>`;
  }

  const stateBadges = `${attemptStatusBadge(attempt.status)}`;
  const subParts = [session.quiz_title || title, `Percobaan ke-${formatNumber(attempt.attempt_number)}`];

  return `
    <a class="back-link" href="#/results">${icon("arrow-left")}Kembali ke Hasil Saya</a>

    <div class="view-head">
      <div>
        <h1>${escapeHtml(title)}</h1>
        <p>${escapeHtml(subParts.filter(Boolean).join(" • "))}</p>
      </div>
      <div class="view-actions">${stateBadges}</div>
    </div>

    <section class="card card-pad result-summary-card" aria-labelledby="userResultSummaryHeading">
      <h2 id="userResultSummaryHeading" class="sr-only">Ringkasan Hasil</h2>
      ${summaryHtml}
      <div class="meta-grid result-meta">
        ${userDetailMetaHtml(detail, { includeScore: released })}
      </div>
    </section>

    ${breakdownSection}`;
}

async function renderResultDetailView(container, attemptId) {
  const root = document.createElement("div");
  container.replaceChildren(root);

  const back = `<a class="back-link" href="#/results">${icon("arrow-left")}Kembali ke Hasil Saya</a>`;
  root.innerHTML = loadingHtml("Memuat rincian hasil...");

  try {
    const detail = await api(`/api/results/${encodeURIComponent(attemptId)}`);
    if (!container.contains(root)) return;
    root.innerHTML = userResultDetailHtml(detail);
    const ring = root.querySelector("[data-score-ring]");
    if (ring) ring.style.setProperty("--pct", ring.dataset.scoreRing || "0");
  } catch (err) {
    if (!container.contains(root)) return;
    const notFound = err?.status === 404;
    root.innerHTML = `${back}${errorHtml(errorMessage(err), { retry: !notFound })}`;
    bindRetry(root, () => renderResultDetailView(container, attemptId));
  }
}

/* ==========================================================================
   Router & shell boot
   ========================================================================== */
async function handleRoute() {
  if (handlingRoute) {
    // Queue hash changes that arrive while a view is still loading.
    pendingRoute = true;
    return;
  }
  handlingRoute = true;
  try {
    const route = parseHash();
    if (!route) {
      location.replace("#/dashboard");
      return;
    }
    stopDashTicker();
    cleanupSafetyView();
    cleanupSecretWordsView();
    const meta = VIEW_META[route.name];
    const container = document.getElementById(meta.view);
    setActiveNav(route.name);
    showView(meta.view);
    updateTopbar(meta);
    closeSidebar();
    if (lastRoute?.key !== route.key) window.scrollTo(0, 0);
    lastRoute = route;

    if (route.name === "dashboard") await renderDashboard(container);
    else if (route.name === "safety") await renderSafetyView(container);
    else if (route.name === "secret-words") await renderSecretWordsView(container);
    else if (route.name === "results") await renderHistory(container);
    else await renderResultDetailView(container, route.id);
  } catch (err) {
    toast(errorMessage(err), "error");
  } finally {
    handlingRoute = false;
    if (pendingRoute) {
      pendingRoute = false;
      handleRoute();
    }
  }
}

function fillProfile() {
  const name = profile.full_name || profile.email || "Peserta";
  $("#sideName").textContent = name;
  $("#topName").textContent = name;
  $("#sideAvatar").textContent = initials(profile.full_name, profile.email);
  $("#topAvatar").textContent = initials(profile.full_name, profile.email);
}

function wireShell() {
  const sidebar = $("#sidebar");
  const overlay = $("#sidebarOverlay");
  const menuBtn = $("#menuBtn");

  menuBtn.addEventListener("click", () => {
    const open = !sidebar.classList.contains("open");
    sidebar.classList.toggle("open", open);
    overlay.classList.toggle("active", open);
    menuBtn.setAttribute("aria-expanded", String(open));
  });
  overlay.addEventListener("click", closeSidebar);

  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && sidebar.classList.contains("open")) closeSidebar();
  });

  sidebar.addEventListener("click", (event) => {
    if (event.target.closest("a[href^='#/']")) closeSidebar();
  });

  $("#logoutBtn").addEventListener("click", async () => {
    const confirmed = await showConfirm({
      title: "Keluar dari akun?",
      message: "Anda perlu masuk kembali untuk melihat sesi quiz dan hasil Anda.",
      confirmText: "Ya, Keluar",
      cancelText: "Batal",
      variant: "danger",
      iconName: "logout",
    });
    if (confirmed) {
      stopSafetyTracker();
      signOut();
    }
  });

  // Pause timers while the tab is hidden, refresh on return so countdowns stay accurate.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && lastRoute?.name === "dashboard" && typeof refreshDashboardView === "function") {
      refreshDashboardView(true);
    }
  });
}

(async function init() {
  try {
    profile = await requireAuth("user");
  } catch (err) {
    document.getElementById("content").innerHTML = errorHtml(errorMessage(err));
    return;
  }
  if (!profile) return;
  fillProfile();
  wireShell();
  if (!location.hash || location.hash === "#" || location.hash === "#/") {
    history.replaceState(null, "", "#/dashboard");
  }
  window.addEventListener("hashchange", handleRoute);
  await handleRoute();
})();
