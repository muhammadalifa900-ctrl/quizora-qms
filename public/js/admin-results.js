/* ==========================================================================
   RecliumQuiz — Admin: participant results list and result detail (with keys)
   ========================================================================== */
import { api, ApiError, errorMessage } from "./api.js";
import {
  $,
  escapeHtml,
  toast,
  setButtonLoading,
  formatDateTime,
  formatNumber,
  formatDuration,
  scorePercent,
  initials,
  optionLetter,
  attemptStatusBadge,
  sessionStatusBadge,
  releaseLabel,
  loadingHtml,
  errorHtml,
  emptyHtml,
  renderPagination,
  bindRetry,
  buildQuery,
} from "./ui.js";
import { icon } from "./icons.js";

/* ------------------------------------------------------------------ Shared helpers */
function participantCell(name, email, avatarSize = "") {
  return `
    <div class="participant-cell">
      <span class="avatar ${avatarSize}" aria-hidden="true">${escapeHtml(initials(name, email))}</span>
      <div>
        <div class="cell-main">${escapeHtml(name || email || "Peserta")}</div>
        <div class="cell-sub">${escapeHtml(email || "-")}</div>
      </div>
    </div>`;
}

function metaBox(label, valueHtml) {
  return `<div class="meta-box"><div class="meta-label">${escapeHtml(label)}</div><div class="meta-value">${valueHtml}</div></div>`;
}

/* ==========================================================================
   Results list
   ========================================================================== */
const resultsState = { page: 1, status: "", session_id: "" };
let resultsAppliedQuery = false;

export async function renderResultsView(container, query) {
  // Honour deep-link filters (e.g. #/results?session_id=...&status=submitted) once per visit.
  if (query && !resultsAppliedQuery) {
    const qStatus = query.get("status");
    const qSession = query.get("session_id");
    if (qStatus && ["in_progress", "submitted", "expired"].includes(qStatus)) resultsState.status = qStatus;
    if (qSession) resultsState.session_id = qSession;
    resultsAppliedQuery = true;
    if (qStatus || qSession) history.replaceState(null, "", "#/results");
  }

  const root = document.createElement("div");
  container.replaceChildren(root);

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1>Hasil Peserta</h1>
        <p>Pantau seluruh percobaan peserta, skor, dan rincian jawaban. Hanya administrator yang dapat melihat kunci jawaban.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" id="resultsRefreshBtn">${icon("refresh")}Muat Ulang</button>
      </div>
    </div>

    <div class="toolbar">
      <select class="select" id="resultsStatusFilter" aria-label="Filter status percobaan">
        <option value="">Semua Status</option>
        <option value="submitted">Selesai</option>
        <option value="in_progress">Sedang mengerjakan</option>
        <option value="expired">Kedaluwarsa</option>
      </select>
      <select class="select results-session-filter" id="resultsSessionFilter" aria-label="Filter sesi quiz">
        <option value="">Semua Sesi</option>
      </select>
      <div class="toolbar-spacer"></div>
    </div>

    <div id="resultsBody" aria-live="polite"></div>
    <nav class="pagination hidden" id="resultsPagination" aria-label="Navigasi halaman hasil peserta"></nav>
  `;

  const statusFilter = $("#resultsStatusFilter", root);
  const sessionFilter = $("#resultsSessionFilter", root);
  const body = $("#resultsBody", root);
  const paginationEl = $("#resultsPagination", root);
  const refreshBtn = $("#resultsRefreshBtn", root);

  statusFilter.value = resultsState.status;
  let reqToken = 0;
  let sessionsLoaded = false;

  async function loadSessionOptions() {
    try {
      const data = await api(`/api/sessions${buildQuery({ page: 1, limit: 100 })}`);
      const sessions = data.items || [];
      const options = sessions
        .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.title || s.quiz_title || "Sesi Quiz")}</option>`)
        .join("");
      sessionFilter.innerHTML = `<option value="">Semua Sesi</option>${options}`;
      if (resultsState.session_id && !sessions.some((s) => s.id === resultsState.session_id)) {
        sessionFilter.insertAdjacentHTML(
          "beforeend",
          `<option value="${escapeHtml(resultsState.session_id)}">Sesi tidak ditemukan</option>`
        );
      }
      sessionFilter.value = resultsState.session_id;
      sessionsLoaded = true;
    } catch {
      // Keep the filter usable even if the session list cannot be loaded.
      sessionFilter.innerHTML = `<option value="">Semua Sesi</option>`;
      if (resultsState.session_id) {
        sessionFilter.insertAdjacentHTML(
          "beforeend",
          `<option value="${escapeHtml(resultsState.session_id)}">Sesi terpilih</option>`
        );
        sessionFilter.value = resultsState.session_id;
      }
    }
  }

  function renderList(items, pagination) {
    if (items.length === 0) {
      const filtered = resultsState.status || resultsState.session_id;
      body.innerHTML = filtered
        ? emptyHtml({
            iconName: "search",
            title: "Tidak ada hasil yang cocok",
            text: "Tidak ada percobaan peserta yang sesuai dengan filter saat ini.",
            actionHtml: `<button type="button" class="btn btn-secondary" data-reset-result-filter>${icon("rotate-ccw")}Reset Filter</button>`,
          })
        : emptyHtml({
            iconName: "chart",
            title: "Belum ada hasil peserta",
            text: "Hasil akan muncul di sini setelah peserta bergabung dan mengerjakan sesi quiz yang Anda buka.",
          });
      paginationEl.classList.add("hidden");
      paginationEl.innerHTML = "";
      return;
    }

    const rows = items
      .map((r) => {
        const scoreHtml =
          r.status === "submitted"
            ? `<strong>${formatNumber(r.score)}</strong> / ${formatNumber(r.max_score)} <span class="muted">(${scorePercent(r.score, r.max_score)}%)</span>`
            : '<span class="muted">—</span>';
        const timeHtml = r.status === "submitted" ? escapeHtml(formatDuration(r.time_spent_seconds)) : '<span class="muted">—</span>';
        return `
          <tr>
            <td>
              <div class="cell-main">${escapeHtml(r.participant?.full_name || r.participant?.email || "Peserta")}</div>
              <div class="cell-sub">${escapeHtml(r.participant?.email || "")}</div>
            </td>
            <td>
              <div class="cell-main">${escapeHtml(r.session_title || "Sesi Quiz")}</div>
              <div class="cell-sub">${escapeHtml(r.quiz_title || "")}</div>
            </td>
            <td>Ke-${formatNumber(r.attempt_number)}</td>
            <td>${attemptStatusBadge(r.status)}</td>
            <td class="text-nowrap">${escapeHtml(formatDateTime(r.started_at))}</td>
            <td class="text-nowrap">${r.submitted_at ? escapeHtml(formatDateTime(r.submitted_at)) : '<span class="muted">—</span>'}</td>
            <td class="text-nowrap">${scoreHtml}</td>
            <td class="text-nowrap">${timeHtml}</td>
            <td class="cell-actions">
              <a class="link-btn" href="#/results/${encodeURIComponent(r.id)}">Lihat rincian</a>
            </td>
          </tr>`;
      })
      .join("");

    body.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>Peserta</th>
              <th>Sesi</th>
              <th>Percobaan</th>
              <th>Status</th>
              <th>Mulai</th>
              <th>Dikumpulkan</th>
              <th>Skor</th>
              <th>Durasi</th>
              <th>Aksi</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;

    renderPagination(paginationEl, pagination, (page) => {
      resultsState.page = page;
      load();
      root.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  async function load() {
    const token = ++reqToken;
    body.innerHTML = loadingHtml("Memuat hasil peserta...");
    paginationEl.classList.add("hidden");
    try {
      const qs = buildQuery({
        page: resultsState.page,
        limit: 15,
        status: resultsState.status,
        session_id: resultsState.session_id,
      });
      const data = await api(`/api/results${qs}`);
      if (token !== reqToken) return;
      const items = data.items || [];
      const pagination = data.pagination || {};
      if (items.length === 0 && pagination.total > 0 && resultsState.page > 1) {
        resultsState.page -= 1;
        await load();
        return;
      }
      renderList(items, pagination);
    } catch (err) {
      if (token !== reqToken) return;
      body.innerHTML = errorHtml(errorMessage(err));
      bindRetry(body, load);
    }
  }

  /* --- Events --- */
  statusFilter.addEventListener("change", () => {
    resultsState.status = statusFilter.value;
    resultsState.page = 1;
    load();
  });

  sessionFilter.addEventListener("change", () => {
    resultsState.session_id = sessionFilter.value;
    resultsState.page = 1;
    load();
  });

  refreshBtn.addEventListener("click", () => {
    setButtonLoading(refreshBtn, true, "Memuat...");
    load().finally(() => setButtonLoading(refreshBtn, false));
  });

  body.addEventListener("click", (event) => {
    if (!event.target.closest("[data-reset-result-filter]")) return;
    resultsState.status = "";
    resultsState.session_id = "";
    resultsState.page = 1;
    statusFilter.value = "";
    sessionFilter.value = "";
    load();
  });

  // Load the session filter options, then the table. If a deep-linked session
  // filter is active the option may not exist yet, so wait for the options first.
  if (!sessionsLoaded) await loadSessionOptions();
  await load();
}

/* ==========================================================================
   Result detail (admin view — includes correct answer keys)
   ========================================================================== */
function breakdownItemHtml(item, index) {
  const graded = item.is_correct !== null && item.is_correct !== undefined;
  const isCorrect = item.is_correct === true;
  const selectedId = item.selected_option_id;
  const correctId = item.correct_option_id;
  const toneClass = graded ? (isCorrect ? "correct" : "wrong") : "";

  let statusHtml;
  if (!graded) {
    statusHtml = `<span class="answer-status muted">${icon("clock")}Belum dinilai</span>`;
  } else if (isCorrect) {
    statusHtml = `<span class="answer-status text-success">${icon("check-circle")}Benar</span>`;
  } else {
    statusHtml = `<span class="answer-status text-danger">${icon("x-circle")}Salah</span>`;
  }

  const pointsHtml = graded
    ? `<span class="breakdown-points">${formatNumber(item.points_awarded)} / ${formatNumber(item.points)} poin</span>`
    : `<span class="breakdown-points">${formatNumber(item.points)} poin</span>`;

  const optionsHtml = (item.options || [])
    .map((o, oi) => {
      const isSelected = o.id === selectedId;
      const isKey = o.id === correctId;
      const classes = [];
      const marks = [];
      if (isKey) {
        classes.push("correct-answer");
        marks.push("Kunci");
      }
      if (isSelected) {
        if (graded && !isCorrect) {
          classes.push("selected-wrong");
          marks.push("Dipilih");
        } else if (isKey) {
          marks.push("Dipilih");
        } else {
          classes.push("selected");
          marks.push("Dipilih");
        }
      }
      return `
        <li class="${classes.join(" ")}">
          <span class="opt-letter" aria-hidden="true">${optionLetter(oi)}.</span>
          <span class="opt-text">${escapeHtml(o.text)}</span>
          ${marks.length ? `<span class="mark">${escapeHtml(marks.join(" • "))}</span>` : ""}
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
      ${selectedId ? "" : '<p class="options-hint unanswered-note">Pertanyaan ini tidak dijawab oleh peserta.</p>'}
    </article>`;
}

function scoreHeroHtml(detail) {
  const { attempt, session, result } = detail;
  const pct = scorePercent(result.score, result.max_score);
  return `
    <div class="score-hero">
      <div class="score-ring" data-score-ring="${pct}">
        <div class="score-ring-inner">${pct}%</div>
      </div>
      <div class="score-hero-info">
        <h3>${formatNumber(result.score)} dari ${formatNumber(result.max_score)} poin</h3>
        <p>${formatNumber(result.correct_count)} dari ${formatNumber(result.total_questions)} jawaban benar &bull; Waktu pengerjaan ${escapeHtml(
          formatDuration(result.time_spent_seconds)
        )}</p>
        <p class="muted">${escapeHtml(session.title || session.quiz_title || "Sesi Quiz")}</p>
      </div>
    </div>`;
}

function noticeHtml(attempt) {
  if (attempt.status === "in_progress") {
    return `
      <div class="result-notice">
        ${icon("info")}
        <div>Peserta <strong>masih mengerjakan</strong> sesi ini. Skor belum tersedia dan jawaban yang tampil di bawah adalah jawaban sementara yang belum dinilai.</div>
      </div>`;
  }
  return `
    <div class="result-notice result-notice-warning">
      ${icon("alert-triangle")}
      <div>Percobaan ini <strong>kedaluwarsa</strong> — waktu pengerjaan habis, atau sesi ditutup/dibatalkan sebelum peserta mengumpulkan jawaban. Percobaan kedaluwarsa tidak dinilai. Rincian di bawah menampilkan jawaban terakhir yang tersimpan.</div>
    </div>`;
}

function resultDetailHtml(detail) {
  const { attempt, participant, session, result, breakdown } = detail;
  const name = participant?.full_name || participant?.email || "Peserta";

  const scoreBox = metaBox(
    "Skor",
    attempt.status === "submitted"
      ? `${formatNumber(result.score)} / ${formatNumber(result.max_score)}`
      : '<span class="muted">Belum dinilai</span>'
  );
  const correctBox = metaBox(
    "Jawaban Benar",
    attempt.status === "submitted"
      ? `${formatNumber(result.correct_count)} / ${formatNumber(result.total_questions)}`
      : '<span class="muted">—</span>'
  );
  const items = Array.isArray(breakdown) ? breakdown.slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0)) : [];

  return `
    <a class="back-link" href="#/results">${icon("arrow-left")}Kembali ke Hasil Peserta</a>

    <div class="view-head">
      <div>
        <h1>${escapeHtml(name)}</h1>
        <p>${escapeHtml(participant?.email || "")} &bull; ${escapeHtml(session.title || "Sesi Quiz")} &bull; Percobaan ke-${formatNumber(
          attempt.attempt_number
        )}</p>
      </div>
      <div class="view-actions">
        ${attemptStatusBadge(attempt.status)}
        ${sessionStatusBadge(session.status)}
      </div>
    </div>

    <section class="card card-pad result-summary-card" aria-labelledby="resultSummaryHeading">
      <h2 id="resultSummaryHeading" class="sr-only">Ringkasan Hasil</h2>
      ${attempt.status === "submitted" ? scoreHeroHtml(detail) : noticeHtml(attempt)}
      <div class="meta-grid result-meta">
        ${scoreBox}
        ${correctBox}
        ${metaBox("Total Pertanyaan", formatNumber(session.question_count))}
        ${metaBox("Waktu Pengerjaan", attempt.status === "in_progress" ? '<span class="muted">Sedang berjalan</span>' : escapeHtml(formatDuration(attempt.time_spent_seconds)))}
        ${metaBox("Mulai Dikerjakan", escapeHtml(formatDateTime(attempt.started_at)))}
        ${metaBox("Dikumpulkan", attempt.submitted_at ? escapeHtml(formatDateTime(attempt.submitted_at)) : '<span class="muted">—</span>')}
        ${metaBox("Batas Waktu", attempt.deadline_at ? escapeHtml(formatDateTime(attempt.deadline_at)) : "Tanpa batas waktu")}
        ${metaBox("Kebijakan Hasil", `${escapeHtml(releaseLabel(session.result_release))}${session.closed_at ? ` • <span class="muted">Ditutup ${escapeHtml(formatDateTime(session.closed_at))}</span>` : ""}`)}
      </div>
    </section>

    <section class="card result-breakdown-card" aria-labelledby="breakdownHeading">
      <div class="card-header">
        <h3 id="breakdownHeading">Rincian Jawaban</h3>
        <span class="muted">${formatNumber(items.length)} pertanyaan &bull; kunci jawaban ditampilkan</span>
      </div>
      <div class="card-body">
        ${
          items.length
            ? `<div class="breakdown-list">${items.map(breakdownItemHtml).join("")}</div>`
            : emptyHtml({
                iconName: "clipboard-check",
                title: "Tidak ada rincian jawaban",
                text: "Snapshot quiz untuk sesi ini tidak memiliki pertanyaan.",
              })
        }
      </div>
    </section>`;
}

export async function renderResultDetailView(container, attemptId, _options) {
  const root = document.createElement("div");
  container.replaceChildren(root);

  const back = `<a class="back-link" href="#/results">${icon("arrow-left")}Kembali ke Hasil Peserta</a>`;
  root.innerHTML = loadingHtml("Memuat rincian hasil...");

  try {
    const detail = await api(`/api/results/${encodeURIComponent(attemptId)}`);
    root.innerHTML = resultDetailHtml(detail);
    const ring = root.querySelector("[data-score-ring]");
    if (ring) ring.style.setProperty("--pct", ring.dataset.scoreRing || "0");
  } catch (err) {
    const notFound = err instanceof ApiError && err.status === 404;
    root.innerHTML = `${back}${errorHtml(errorMessage(err), { retry: !notFound })}`;
    bindRetry(root, () => renderResultDetailView(container, attemptId));
    if (!notFound) toast(errorMessage(err), "error");
  }
}
