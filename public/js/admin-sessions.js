/* ==========================================================================
   RecliumQuiz — Admin: sessions view, create-session dialog, participants monitor
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  toast,
  showConfirm,
  setButtonLoading,
  formatDateTime,
  formatTime,
  formatNumber,
  formatDuration,
  initials,
  toLocalInputValue,
  fromLocalInputValue,
  sessionStatusBadge,
  attemptStatusBadge,
  modeLabel,
  releaseShort,
  loadingHtml,
  errorHtml,
  emptyHtml,
  renderPagination,
  bindRetry,
  buildQuery,
} from "./ui.js";
import { icon } from "./icons.js";

/* ------------------------------------------------------------------ State */
const sessionsState = { page: 1, status: "" };
let sessionsById = new Map();
let reloadSessions = null;

let participantsCtx = null; // { sessionId, token, timer }
let dialogQuizLoadToken = 0;

const sessionDialog = $("#sessionDialog");
const sessionForm = $("#sessionForm");
const sessQuiz = $("#sessQuiz");
const sessTitle = $("#sessTitle");
const sessDuration = $("#sessDuration");
const sessStart = $("#sessStart");
const sessEnd = $("#sessEnd");
const sessMaxAttempts = $("#sessMaxAttempts");
const sessRelease = $("#sessRelease");
const sessModeInputs = $$('input[name="sessMode"]', sessionForm);
const sessionFormError = $("#sessionFormError");
const sessionSubmit = $("#sessionSubmit");

const participantsDialog = $("#participantsDialog");
const participantsBody = $("#participantsBody");
const participantsMeta = $("#participantsMeta");
const participantsSub = $("#participantsDialogSub");
const participantsUpdated = $("#participantsUpdated");
const participantsRefresh = $("#participantsRefresh");

const REFRESH_INTERVAL_MS = 12_000;

/* ------------------------------------------------------------------ Dialog plumbing */
document.addEventListener("click", (event) => {
  const closer = event.target.closest?.("[data-close-dialog]");
  if (!closer) return;
  const dialog = document.getElementById(closer.dataset.closeDialog);
  if (dialog?.open) dialog.close();
});

[sessionDialog, participantsDialog].forEach((dialog) => {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
});

participantsDialog.addEventListener("close", () => {
  if (participantsCtx?.timer) clearInterval(participantsCtx.timer);
  participantsCtx = null;
});

export function closeSessionDialogs() {
  if (sessionDialog?.open) sessionDialog.close();
  if (participantsDialog?.open) participantsDialog.close();
}

/* ==========================================================================
   Sessions list
   ========================================================================== */
function isScheduledExpired(session) {
  return (
    session.mode === "scheduled" &&
    session.status === "scheduled" &&
    session.scheduled_end_at &&
    new Date(session.scheduled_end_at).getTime() <= Date.now()
  );
}

function scheduleInfo(session) {
  if (session.mode === "scheduled") {
    if (session.status === "scheduled") {
      if (isScheduledExpired(session)) {
        return `${icon("clock")}Jadwal berakhir ${formatDateTime(session.scheduled_end_at)} (kedaluwarsa)`;
      }
      return `${icon("clock")}Terjadwal ${formatDateTime(session.scheduled_start_at)} – ${formatDateTime(session.scheduled_end_at)}`;
    }
    if (session.status === "open") {
      return `${icon("clock")}Berakhir otomatis ${formatDateTime(session.closes_at || session.scheduled_end_at)}`;
    }
    return `${icon("clock")}Jadwal ${formatDateTime(session.scheduled_start_at)} – ${formatDateTime(session.scheduled_end_at)}`;
  }
  // Manual
  if (session.status === "open") {
    return session.closes_at
      ? `${icon("clock")}Berakhir otomatis ${formatDateTime(session.closes_at)}`
      : `${icon("clock")}Tanpa batas waktu — tutup secara manual`;
  }
  if (session.status === "draft") {
    return `${icon("clock")}${
      session.duration_minutes
        ? `Durasi ${formatNumber(session.duration_minutes)} menit setelah dibuka`
        : "Tanpa batas waktu setelah dibuka"
    }`;
  }
  return "";
}

function sessionActionsHtml(s) {
  const id = encodeURIComponent(s.id);
  const buttons = [];
  const titleAttr = `data-id="${escapeHtml(s.id)}" data-title="${escapeHtml(s.title || s.quiz_title || "Sesi Quiz")}"`;

  if (s.status === "draft") {
    buttons.push(
      `<button type="button" class="btn btn-success btn-sm" data-session-action="open" data-mode="${escapeHtml(s.mode)}" ${titleAttr}>${icon("play")}Buka Sesi</button>`
    );
  } else if (s.status === "scheduled") {
    if (!isScheduledExpired(s)) {
      buttons.push(
        `<button type="button" class="btn btn-success btn-sm" data-session-action="open" data-mode="scheduled" ${titleAttr}>${icon("play")}Buka Sekarang</button>`
      );
    }
  } else if (s.status === "open") {
    buttons.push(
      `<button type="button" class="btn btn-secondary btn-sm" data-session-action="close" ${titleAttr}>${icon("lock")}Tutup Sesi</button>`
    );
  }

  buttons.push(
    `<button type="button" class="btn btn-secondary btn-sm" data-session-action="participants" ${titleAttr}>${icon("users")}Peserta${
      s.attempts_total ? ` (${formatNumber(s.attempts_total)})` : ""
    }</button>`
  );

  if (["draft", "scheduled", "open"].includes(s.status)) {
    buttons.push(
      `<button type="button" class="btn btn-danger-soft btn-sm" data-session-action="cancel" ${titleAttr}>${icon("ban")}Batalkan</button>`
    );
  }

  return buttons.join("");
}

function sessionCardHtml(s) {
  const expiredScheduled = isScheduledExpired(s);
  const schedule = scheduleInfo(s);
  const attemptsLine =
    s.attempts_total > 0
      ? `${formatNumber(s.attempts_submitted)} selesai • ${formatNumber(s.attempts_in_progress)} berlangsung${
          s.attempts_expired ? ` • ${formatNumber(s.attempts_expired)} kedaluwarsa` : ""
        }`
      : "Belum ada peserta";

  return `
    <article class="session-card" data-session-id="${escapeHtml(s.id)}">
      <div class="session-main">
        <div class="session-title-row">
          <h3>${escapeHtml(s.title || s.quiz_title || "Sesi Quiz")}</h3>
          ${sessionStatusBadge(s.status)}
          ${expiredScheduled ? '<span class="badge badge-warning">Kedaluwarsa</span>' : ""}
          <span class="badge badge-primary">${escapeHtml(modeLabel(s.mode))}</span>
        </div>
        <div class="session-quiz">Quiz: ${escapeHtml(s.quiz_title || "-")}</div>
        <div class="session-meta">
          <span>${icon("list")}${formatNumber(s.question_count)} pertanyaan • ${formatNumber(s.total_points)} poin</span>
          <span>${icon("users")}Maks. ${formatNumber(s.max_attempts)} percobaan</span>
          <span>${icon("eye")}Hasil: ${escapeHtml(releaseShort(s.result_release))}</span>
          ${schedule ? `<span>${schedule}</span>` : ""}
          <span>${icon("chart")}${escapeHtml(attemptsLine)}</span>
        </div>
      </div>
      <div class="session-actions">${sessionActionsHtml(s)}</div>
    </article>`;
}

export async function renderSessionsView(container) {
  const root = document.createElement("div");
  container.replaceChildren(root);

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1>Sesi Quiz</h1>
        <p>Jalankan quiz secara manual atau jadwalkan sesi. Sesi terjadwal terbuka dan tertutup otomatis mengikuti waktu server.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-primary" id="newSessionBtn">${icon("plus")}Buat Sesi</button>
      </div>
    </div>

    <div class="toolbar">
      <select class="select" id="sessionStatusFilter" aria-label="Filter status sesi">
        <option value="">Semua Status</option>
        <option value="draft">Draft</option>
        <option value="scheduled">Terjadwal</option>
        <option value="open">Berlangsung</option>
        <option value="closed">Selesai</option>
        <option value="cancelled">Dibatalkan</option>
      </select>
      <div class="toolbar-spacer"></div>
      <button type="button" class="btn btn-secondary" id="sessionRefreshBtn">${icon("refresh")}Muat Ulang</button>
    </div>

    <div id="sessionListBody" aria-live="polite"></div>
    <nav class="pagination hidden" id="sessionPagination" aria-label="Navigasi halaman daftar sesi"></nav>
  `;

  const statusFilter = $("#sessionStatusFilter", root);
  const listBody = $("#sessionListBody", root);
  const paginationEl = $("#sessionPagination", root);
  const refreshBtn = $("#sessionRefreshBtn", root);
  const newBtn = $("#newSessionBtn", root);

  statusFilter.value = sessionsState.status;
  let reqToken = 0;

  async function load() {
    const token = ++reqToken;
    listBody.innerHTML = loadingHtml("Memuat daftar sesi...");
    paginationEl.classList.add("hidden");
    try {
      const qs = buildQuery({ page: sessionsState.page, limit: 10, status: sessionsState.status });
      const data = await api(`/api/sessions${qs}`);
      if (token !== reqToken) return;
      const items = data.items || [];
      const pagination = data.pagination || {};
      if (items.length === 0 && pagination.total > 0 && sessionsState.page > 1) {
        sessionsState.page -= 1;
        await load();
        return;
      }
      sessionsById = new Map(items.map((s) => [s.id, s]));
      renderList(items, pagination);
    } catch (err) {
      if (token !== reqToken) return;
      listBody.innerHTML = errorHtml(errorMessage(err));
      bindRetry(listBody, load);
    }
  }

  function renderList(items, pagination) {
    if (items.length === 0) {
      listBody.innerHTML = sessionsState.status
        ? emptyHtml({
            iconName: "search",
            title: "Tidak ada sesi dengan status ini",
            text: "Coba pilih status lain atau tampilkan semua sesi.",
            actionHtml: `<button type="button" class="btn btn-secondary" data-reset-session-filter>${icon("rotate-ccw")}Tampilkan Semua</button>`,
          })
        : emptyHtml({
            iconName: "calendar",
            title: "Belum ada sesi quiz",
            text: "Buat sesi dari quiz yang sudah dipublikasikan. Anda dapat membukanya secara manual atau menjadwalkannya otomatis.",
            actionHtml: `<button type="button" class="btn btn-primary" data-open-create-session>${icon("plus")}Buat Sesi Pertama</button>`,
          });
      paginationEl.classList.add("hidden");
      paginationEl.innerHTML = "";
      return;
    }
    listBody.innerHTML = `<div class="session-list">${items.map(sessionCardHtml).join("")}</div>`;
    renderPagination(paginationEl, pagination, (page) => {
      sessionsState.page = page;
      load();
      root.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  reloadSessions = async () => {
    if (sessionsState.status) {
      sessionsState.status = "";
      statusFilter.value = "";
    }
    sessionsState.page = 1;
    await load();
  };

  statusFilter.addEventListener("change", () => {
    sessionsState.status = statusFilter.value;
    sessionsState.page = 1;
    load();
  });

  refreshBtn.addEventListener("click", () => {
    setButtonLoading(refreshBtn, true, "Memuat...");
    load().finally(() => setButtonLoading(refreshBtn, false));
  });

  newBtn.addEventListener("click", () => openCreateSessionDialog());

  listBody.addEventListener("click", async (event) => {
    const target = event.target.closest("button");
    if (!target) return;

    if (target.matches("[data-reset-session-filter]")) {
      sessionsState.status = "";
      sessionsState.page = 1;
      statusFilter.value = "";
      load();
      return;
    }
    if (target.matches("[data-open-create-session]")) {
      openCreateSessionDialog();
      return;
    }

    const action = target.dataset.sessionAction;
    if (!action) return;
    const id = target.dataset.id;
    const title = target.dataset.title || "Sesi Quiz";

    if (action === "participants") {
      openParticipants(id, title);
      return;
    }

    if (action === "open") {
      const scheduled = target.dataset.mode === "scheduled";
      const confirmed = await showConfirm({
        title: scheduled ? "Buka sesi sekarang?" : "Buka sesi quiz?",
        message: scheduled
          ? `Sesi "${title}" akan dibuka lebih awal dari jadwal. Peserta dapat mulai mengerjakan dan sesi tetap tertutup otomatis pada waktu selesai yang ditentukan.`
          : `Sesi "${title}" akan dibuka sekarang dan peserta dapat mulai mengerjakan. Sesi berakhir otomatis sesuai durasi, atau saat Anda menutupnya secara manual.`,
        confirmText: scheduled ? "Ya, Buka Sekarang" : "Ya, Buka Sesi",
        cancelText: "Batal",
        iconName: "play",
      });
      if (!confirmed) return;
      setButtonLoading(target, true, "Membuka...");
      try {
        await api(`/api/sessions/${encodeURIComponent(id)}/open`, { method: "PATCH" });
        toast("Sesi berhasil dibuka. Peserta sekarang dapat bergabung.", "success");
        await load();
      } catch (err) {
        toast(errorMessage(err), "error");
        setButtonLoading(target, false);
      }
      return;
    }

    if (action === "close") {
      const confirmed = await showConfirm({
        title: "Tutup sesi sekarang?",
        message: `Sesi "${title}" akan ditutup. Peserta yang masih mengerjakan akan dihentikan dan jawaban yang belum dikumpulkan tidak dinilai.`,
        confirmText: "Ya, Tutup Sesi",
        cancelText: "Batal",
        variant: "danger",
        iconName: "lock",
      });
      if (!confirmed) return;
      setButtonLoading(target, true, "Menutup...");
      try {
        await api(`/api/sessions/${encodeURIComponent(id)}/close`, { method: "PATCH" });
        toast("Sesi berhasil ditutup.", "success");
        await load();
      } catch (err) {
        toast(errorMessage(err), "error");
        setButtonLoading(target, false);
      }
      return;
    }

    if (action === "cancel") {
      const confirmed = await showConfirm({
        title: "Batalkan sesi?",
        message: `Sesi "${title}" akan dibatalkan dan tidak dapat dibuka kembali. Peserta tidak dapat mengerjakan sesi ini, dan peserta yang sedang mengerjakan akan dihentikan.`,
        confirmText: "Ya, Batalkan Sesi",
        cancelText: "Kembali",
        variant: "danger",
        iconName: "ban",
      });
      if (!confirmed) return;
      setButtonLoading(target, true, "Membatalkan...");
      try {
        await api(`/api/sessions/${encodeURIComponent(id)}/cancel`, { method: "PATCH" });
        toast("Sesi berhasil dibatalkan.", "success");
        await load();
      } catch (err) {
        toast(errorMessage(err), "error");
        setButtonLoading(target, false);
      }
    }
  });

  await load();
}

/* ==========================================================================
   Create-session dialog
   ========================================================================== */
function selectedMode() {
  return sessModeInputs.find((input) => input.checked)?.value === "scheduled" ? "scheduled" : "manual";
}

function setSessionMode(mode) {
  const scheduled = mode === "scheduled";
  $("#manualFields", sessionForm).classList.toggle("hidden", scheduled);
  $("#scheduledFields", sessionForm).classList.toggle("hidden", !scheduled);
  sessStart.required = scheduled;
  sessEnd.required = scheduled;
  sessDuration.required = false;

  if (scheduled && !sessStart.value && !sessEnd.value) {
    const start = new Date(Date.now() + 10 * 60_000);
    start.setSeconds(0, 0);
    start.setMinutes(Math.ceil(start.getMinutes() / 5) * 5);
    const end = new Date(start.getTime() + 60 * 60_000);
    sessStart.value = toLocalInputValue(start);
    sessEnd.value = toLocalInputValue(end);
  }
}

function showSessionFormError(message) {
  sessionFormError.textContent = message;
  sessionFormError.classList.remove("hidden");
}

function clearSessionFormError() {
  sessionFormError.textContent = "";
  sessionFormError.classList.add("hidden");
}

async function loadPublishedQuizzes(preselectId) {
  const token = ++dialogQuizLoadToken;
  sessQuiz.disabled = true;
  sessQuiz.innerHTML = `<option value="">Memuat quiz...</option>`;
  sessionSubmit.disabled = true;
  try {
    const data = await api(`/api/quizzes${buildQuery({ status: "published", limit: 100, page: 1 })}`);
    if (token !== dialogQuizLoadToken) return;
    const items = data.items || [];
    if (items.length === 0) {
      sessQuiz.innerHTML = `<option value="">Tidak ada quiz yang dipublikasikan</option>`;
      showSessionFormError(
        "Belum ada quiz yang dipublikasikan. Publikasikan minimal satu quiz terlebih dahulu melalui menu Kelola Quiz."
      );
      sessionSubmit.disabled = true;
      return;
    }
    sessQuiz.innerHTML =
      `<option value="">Pilih quiz...</option>` +
      items
        .map(
          (q) =>
            `<option value="${escapeHtml(q.id)}">${escapeHtml(q.title)} (${q.question_count} pertanyaan, ${q.total_points} poin)</option>`
        )
        .join("");
    sessQuiz.disabled = false;
    sessionSubmit.disabled = false;
    if (preselectId && items.some((q) => q.id === preselectId)) sessQuiz.value = preselectId;
    clearSessionFormError();
  } catch (err) {
    if (token !== dialogQuizLoadToken) return;
    sessQuiz.innerHTML = `<option value="">Gagal memuat quiz</option>`;
    showSessionFormError(errorMessage(err));
  }
}

export function openCreateSessionDialog(preselectQuizId = null) {
  if (!sessionDialog) return;
  sessionForm.reset();
  clearSessionFormError();
  setSessionMode("manual");
  sessDuration.value = "";
  sessStart.value = "";
  sessEnd.value = "";
  sessMaxAttempts.value = "1";
  sessRelease.value = "immediate";
  sessionSubmit.disabled = false;
  sessionDialog.showModal();
  loadPublishedQuizzes(preselectQuizId);
}

sessionForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  clearSessionFormError();
  [sessQuiz, sessDuration, sessStart, sessEnd, sessMaxAttempts].forEach((el) => el.classList.remove("input-error"));

  const fail = (message, el) => {
    showSessionFormError(message);
    if (el) {
      if (el.matches(".input, .select")) el.classList.add("input-error");
      el.focus();
    }
  };

  const quizId = sessQuiz.value;
  if (!quizId) return fail("Pilih quiz yang akan dijadikan sesi.", sessQuiz);

  const mode = selectedMode();
  const payload = {
    quiz_id: quizId,
    title: sessTitle.value.trim(),
    mode,
    max_attempts: 1,
    result_release: sessRelease.value,
  };

  const attemptsRaw = sessMaxAttempts.value.trim();
  const attempts = Number(attemptsRaw);
  if (!attemptsRaw || !Number.isInteger(attempts) || attempts < 1 || attempts > 10) {
    return fail("Maksimal percobaan harus berupa angka bulat antara 1 dan 10.", sessMaxAttempts);
  }
  payload.max_attempts = attempts;

  if (mode === "manual") {
    const durationRaw = sessDuration.value.trim();
    if (durationRaw !== "") {
      const duration = Number(durationRaw);
      if (!Number.isInteger(duration) || duration < 1 || duration > 1440) {
        return fail("Durasi pengerjaan harus berupa angka bulat antara 1 dan 1440 menit, atau kosongkan.", sessDuration);
      }
      payload.duration_minutes = duration;
    }
  } else {
    if (!sessStart.value) return fail("Waktu mulai wajib diisi untuk sesi terjadwal.", sessStart);
    if (!sessEnd.value) return fail("Waktu selesai wajib diisi untuk sesi terjadwal.", sessEnd);
    const startIso = fromLocalInputValue(sessStart.value);
    const endIso = fromLocalInputValue(sessEnd.value);
    if (!startIso || Number.isNaN(new Date(startIso).getTime())) {
      return fail("Format waktu mulai tidak valid.", sessStart);
    }
    if (!endIso || Number.isNaN(new Date(endIso).getTime())) {
      return fail("Format waktu selesai tidak valid.", sessEnd);
    }
    if (new Date(endIso).getTime() <= new Date(startIso).getTime()) {
      return fail("Waktu selesai harus setelah waktu mulai.", sessEnd);
    }
    if (new Date(endIso).getTime() <= Date.now()) {
      return fail("Waktu selesai harus berada di masa depan.", sessEnd);
    }
    payload.scheduled_start_at = startIso;
    payload.scheduled_end_at = endIso;
  }

  setButtonLoading(sessionSubmit, true, "Membuat sesi...");
  try {
    const data = await api("/api/sessions", { method: "POST", body: payload });
    const created = data.session;
    if (created.mode === "scheduled") {
      toast(
        created.status === "open"
          ? "Sesi terjadwal berhasil dibuat dan langsung dibuka karena waktu mulai sudah tiba."
          : "Sesi terjadwal berhasil dibuat. Sesi akan terbuka otomatis sesuai jadwal.",
        "success"
      );
    } else {
      toast('Sesi draft berhasil dibuat. Klik "Buka Sesi" saat Anda siap memulai.', "success");
    }
    sessionDialog.close();
    if (reloadSessions) await reloadSessions();
  } catch (err) {
    showSessionFormError(errorMessage(err));
  } finally {
    setButtonLoading(sessionSubmit, false);
  }
});

sessModeInputs.forEach((input) => {
  input.addEventListener("change", () => {
    if (input.checked) setSessionMode(input.value);
  });
});

[sessTitle, sessDuration, sessStart, sessEnd, sessMaxAttempts, sessQuiz].forEach((el) => {
  el.addEventListener("input", () => el.classList.remove("input-error"));
});

/* ==========================================================================
   Participants dialog (live monitor with auto-refresh)
   ========================================================================== */
function participantsSummaryHtml(session, participants) {
  const counts = { in_progress: 0, submitted: 0, expired: 0 };
  participants.forEach((p) => {
    counts[p.status] = (counts[p.status] || 0) + 1;
  });
  const box = (label, value) =>
    `<div class="meta-box"><div class="meta-label">${escapeHtml(label)}</div><div class="meta-value">${value}</div></div>`;

  return `
    <div class="meta-grid">
      ${box("Status Sesi", sessionStatusBadge(session.status))}
      ${box("Total Percobaan", formatNumber(participants.length))}
      ${box("Sedang Mengerjakan", formatNumber(counts.in_progress))}
      ${box("Selesai", formatNumber(counts.submitted))}
      ${box("Kedaluwarsa", formatNumber(counts.expired))}
      ${box(
        "Mode & Kebijakan Hasil",
        escapeHtml(`${modeLabel(session.mode)} • ${releaseShort(session.result_release)}`)
      )}
    </div>`;
}

function participantsTableHtml(participants) {
  if (!participants.length) {
    return emptyHtml({
      iconName: "users",
      title: "Belum ada peserta",
      text: "Peserta akan muncul di sini setelah mereka bergabung dan memulai sesi quiz ini.",
    });
  }

  const rows = participants
    .map((p) => {
      const name = p.full_name || p.email || "Peserta";
      const scoreText =
        p.status === "submitted" ? `${formatNumber(p.score)} / ${formatNumber(p.max_score)}` : "—";
      const timeText = p.status === "submitted" ? formatDuration(p.time_spent_seconds) : "—";
      const submittedText = p.submitted_at ? formatTime(p.submitted_at, { seconds: true }) : "—";
      return `
        <tr>
          <td>
            <div class="participant-cell">
              <span class="avatar" aria-hidden="true">${escapeHtml(initials(p.full_name, p.email))}</span>
              <div>
                <div class="cell-main">${escapeHtml(name)}</div>
                <div class="cell-sub">${escapeHtml(p.email || "-")}</div>
              </div>
            </div>
          </td>
          <td>Ke-${formatNumber(p.attempt_number)}</td>
          <td>${attemptStatusBadge(p.status)}</td>
          <td>${escapeHtml(formatTime(p.started_at))}</td>
          <td>${escapeHtml(submittedText)}</td>
          <td>${escapeHtml(scoreText)}</td>
          <td class="text-nowrap">${escapeHtml(p.status === "submitted" ? timeText : "—")}</td>
          <td class="cell-actions">
            <a class="link-btn" href="#/results/${encodeURIComponent(p.id)}" data-close-dialog="participantsDialog">Rincian</a>
          </td>
        </tr>`;
    })
    .join("");

  return `
    <div class="table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>Peserta</th>
            <th>Percobaan</th>
            <th>Status</th>
            <th>Mulai</th>
            <th>Kumpul</th>
            <th>Skor</th>
            <th>Durasi</th>
            <th>Aksi</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

async function loadParticipants({ silent = false } = {}) {
  const ctx = participantsCtx;
  if (!ctx) return;
  const token = ++ctx.token;
  if (!silent) {
    participantsBody.innerHTML = loadingHtml("Memuat data peserta...");
    participantsMeta.innerHTML = "";
  }
  try {
    const data = await api(`/api/sessions/${encodeURIComponent(ctx.sessionId)}/participants`);
    if (!participantsCtx || participantsCtx.token !== token) return;
    const session = data.session || {};
    const participants = data.participants || [];
    participantsSub.textContent = session.title
      ? `${session.quiz_title ? `Quiz: ${session.quiz_title} • ` : ""}${session.title}`
      : "Pantau peserta yang mengerjakan sesi ini.";
    participantsMeta.innerHTML = participantsSummaryHtml(session, participants);
    participantsBody.innerHTML = participantsTableHtml(participants);
    participantsUpdated.classList.remove("text-danger");
    participantsUpdated.textContent = `Diperbarui pukul ${formatTime(new Date(), { seconds: true })} • otomatis setiap ${Math.round(
      REFRESH_INTERVAL_MS / 1000
    )} detik`;
  } catch (err) {
    if (!participantsCtx || participantsCtx.token !== token) return;
    const message = errorMessage(err);
    if (silent && participantsBody.querySelector(".table-wrap, .empty-state")) {
      // Keep the last good table on screen; just flag that the refresh failed.
      participantsUpdated.classList.add("text-danger");
      participantsUpdated.textContent = `Gagal memperbarui pukul ${formatTime(new Date(), { seconds: true })}: ${message}`;
    } else {
      participantsMeta.innerHTML = "";
      participantsBody.innerHTML = errorHtml(message);
      bindRetry(participantsBody, () => loadParticipants());
    }
  }
}

function openParticipants(sessionId, title) {
  if (!participantsDialog) return;
  if (participantsCtx?.timer) clearInterval(participantsCtx.timer);

  participantsCtx = { sessionId, token: 0, timer: null };
  participantsSub.textContent = title || "Pantau peserta yang mengerjakan sesi ini.";
  participantsMeta.innerHTML = "";
  participantsUpdated.classList.remove("text-danger");
  participantsUpdated.textContent = "";
  if (!participantsDialog.open) participantsDialog.showModal();

  loadParticipants();
  participantsCtx.timer = setInterval(() => {
    if (participantsDialog.open) loadParticipants({ silent: true });
  }, REFRESH_INTERVAL_MS);
}

participantsRefresh.addEventListener("click", async () => {
  if (!participantsCtx) return;
  setButtonLoading(participantsRefresh, true, "Memuat...");
  try {
    await loadParticipants();
  } finally {
    setButtonLoading(participantsRefresh, false);
  }
});
