/* ==========================================================================
   RecliumQuiz — Quiz taking page
   One question at a time, debounced autosave, restore on refresh,
   server-authoritative countdown, and confirmation before submitting.
   ========================================================================== */
import { api, ApiError, requireAuth, errorMessage } from "./api.js";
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
  formatCountdown,
  scorePercent,
  optionLetter,
  loadingHtml,
} from "./ui.js";
import { icon } from "./icons.js";
import { mountRewardWidget } from "./secret-words-ui.js";

const AUTOSAVE_DEBOUNCE_MS = 800;
const AUTOSAVE_RETRY_MS = 4000;
const TIMER_WARNING_MS = 5 * 60 * 1000;
const TIMER_DANGER_MS = 60 * 1000;

const state = {
  attemptId: "",
  mode: "loading", // loading | active | finished
  attempt: null,
  session: null,
  questions: [],
  answers: new Map(), // question_id -> selected option_id
  current: 0,
  serverOffset: 0,
  deadlineMs: null,
  timer: null,
  submitting: false,
  timeUp: false,
  finished: false,
};

// Cached references to the active quiz shell (cleared when the view changes).
const els = {
  card: null,
  dots: null,
  bar: null,
  progress: null,
  answered: null,
  currentLabel: null,
  prev: null,
  next: null,
  submit: null,
  banner: null,
  autosave: null,
  autosaveText: null,
  retrySave: null,
};

// Pending autosave queue. `pending` holds the latest unanswered change per question.
const save = {
  pending: new Map(),
  inflight: null,
  timer: null,
  retryTimer: null,
  lastSavedAt: null,
  error: null,
  stopped: true,
};

const quizRoot = () => document.getElementById("quizRoot");

/* ------------------------------------------------------------------ Time helpers */
function serverNow() {
  return Date.now() + state.serverOffset;
}

function syncServerTime(serverNowIso) {
  const t = new Date(serverNowIso).getTime();
  if (Number.isFinite(t)) state.serverOffset = t - Date.now();
}

function effectiveDeadlineMs() {
  const candidates = [];
  const deadline = state.attempt?.deadline_at ? new Date(state.attempt.deadline_at).getTime() : NaN;
  const closes = state.session?.closes_at ? new Date(state.session.closes_at).getTime() : NaN;
  if (Number.isFinite(deadline)) candidates.push(deadline);
  if (Number.isFinite(closes)) candidates.push(closes);
  return candidates.length ? Math.min(...candidates) : null;
}

/* ------------------------------------------------------------------ Autosave */
function savedText() {
  const t = save.lastSavedAt ? new Date(save.lastSavedAt) : null;
  if (t && !Number.isNaN(t.getTime())) return `Tersimpan otomatis • ${formatTime(t, { seconds: true })}`;
  return "Semua jawaban tersimpan";
}

function setAutosaveStatus(kind, text) {
  if (!els.autosave) return;
  els.autosave.classList.remove("saving", "saved", "dirty", "error");
  if (kind) els.autosave.classList.add(kind);
  if (els.autosaveText) els.autosaveText.textContent = text;
  if (els.retrySave) els.retrySave.classList.toggle("hidden", kind !== "error");
}

function clearSaveTimers() {
  if (save.timer) {
    clearTimeout(save.timer);
    save.timer = null;
  }
  if (save.retryTimer) {
    clearTimeout(save.retryTimer);
    save.retryTimer = null;
  }
}

function scheduleFlush(delay = AUTOSAVE_DEBOUNCE_MS) {
  if (save.stopped) return;
  if (save.timer) clearTimeout(save.timer);
  save.timer = setTimeout(() => {
    save.timer = null;
    runAutoFlush();
  }, delay);
}

function queueSave(questionId, optionId) {
  if (save.stopped || state.finished || state.mode !== "active") return;
  save.pending.set(questionId, optionId);
  setAutosaveStatus("dirty", "Perubahan belum tersimpan");
  scheduleFlush();
}

/** Sends the current pending batch. Returns "ok" | "empty" | "error" | "handled" | "stopped". */
async function sendPending({ keepalive = false } = {}) {
  if (save.stopped) return "stopped";
  if (save.pending.size === 0) return "empty";

  const batchEntries = Array.from(save.pending.entries());
  const batch = batchEntries.map(([question_id, option_id]) => ({ question_id, option_id }));
  save.pending.clear();

  if (!keepalive) {
    if (save.retryTimer) {
      clearTimeout(save.retryTimer);
      save.retryTimer = null;
    }
    setAutosaveStatus("saving", "Menyimpan jawaban...");
  }

  let data;
  try {
    data = await api(`/api/attempts/${encodeURIComponent(state.attemptId)}/answers`, {
      method: "PUT",
      body: { answers: batch },
      keepalive,
    });
  } catch (err) {
    // Put unsaved choices back unless a newer choice replaced them while saving.
    for (const [questionId, optionId] of batchEntries) {
      if (!save.pending.has(questionId) && state.answers.get(questionId) === optionId) {
        save.pending.set(questionId, optionId);
      }
    }
    if (save.stopped) return "stopped";
    if (!keepalive && (await handleAttemptError(err))) return "handled";

    save.error = errorMessage(err);
    if (!keepalive) {
      setAutosaveStatus("error", "Gagal menyimpan jawaban");
      if (!save.retryTimer) {
        save.retryTimer = setTimeout(() => {
          save.retryTimer = null;
          if (!save.stopped && save.pending.size > 0 && !save.inflight) runAutoFlush();
        }, AUTOSAVE_RETRY_MS);
      }
    }
    return "error";
  }

  if (save.stopped) return "stopped";
  if (save.retryTimer) {
    clearTimeout(save.retryTimer);
    save.retryTimer = null;
  }
  save.error = null;
  save.lastSavedAt = data?.saved_at || new Date().toISOString();
  if (data?.server_now) syncServerTime(data.server_now);
  if (save.pending.size === 0) setAutosaveStatus("saved", savedText());
  return "ok";
}

/** Drains the whole pending queue (used before submit, on focus return and on retry). */
async function flushAnswers({ keepalive = false } = {}) {
  if (save.stopped) return true;
  if (keepalive) {
    const res = await sendPending({ keepalive: true });
    return res === "ok" || res === "empty" || res === "stopped";
  }
  clearSaveTimers();
  if (save.inflight) {
    try {
      await save.inflight;
    } catch {
      /* failures are handled inside the inflight flush */
    }
  }
  while (!save.stopped && save.pending.size > 0) {
    const res = await sendPending();
    if (res === "error" || res === "handled" || res === "stopped") break;
  }
  if (save.stopped) return true;
  if (save.pending.size === 0 && !save.error) {
    setAutosaveStatus("saved", savedText());
    return true;
  }
  return false;
}

/** Debounced autosave entry point; prevents concurrent auto-flush runs. */
async function runAutoFlush() {
  if (save.stopped || save.inflight || save.pending.size === 0) return;
  const p = flushAnswers();
  save.inflight = p;
  try {
    await p;
  } finally {
    if (save.inflight === p) save.inflight = null;
    if (!save.stopped && save.pending.size > 0 && !save.timer && !save.retryTimer && !save.error) {
      scheduleFlush(150);
    }
  }
}

/* ------------------------------------------------------------------ Terminal errors */
function isTerminalAttemptError(err) {
  const code = err?.code;
  return (
    code === "ALREADY_SUBMITTED" ||
    code === "ATTEMPT_EXPIRED" ||
    code === "SESSION_CLOSED" ||
    code === "SESSION_CANCELLED" ||
    code === "SESSION_EXPIRED" ||
    code === "ATTEMPT_NOT_FOUND" ||
    code === "FORBIDDEN" ||
    err?.status === 404
  );
}

/**
 * Some errors mean the attempt is no longer editable (expired, session closed,
 * already submitted). Reload authoritative state from the server so the user
 * sees the correct end screen instead of stale controls.
 */
async function handleAttemptError(err) {
  if (!isTerminalAttemptError(err)) return false;
  save.stopped = true;
  clearSaveTimers();
  save.pending.clear();
  save.error = null;
  await loadAttempt({ showLoading: false });
  return true;
}

/* ------------------------------------------------------------------ Timer */
function stopTimer() {
  if (state.timer) {
    clearInterval(state.timer);
    state.timer = null;
  }
}

function updateTimerDisplay() {
  const pill = document.getElementById("timerPill");
  const val = document.getElementById("timerValue");
  if (!pill || !val) return;

  if (!state.deadlineMs) {
    pill.classList.add("hidden");
    return;
  }
  pill.classList.remove("hidden");
  const remaining = state.deadlineMs - serverNow();

  if (remaining <= 0) {
    val.textContent = "00:00";
    pill.classList.remove("warning");
    pill.classList.add("danger");
    if (!state.timeUp && !state.finished && !state.submitting) onTimeUp();
    return;
  }

  val.textContent = formatCountdown(remaining);
  pill.classList.toggle("danger", remaining <= TIMER_DANGER_MS);
  pill.classList.toggle("warning", remaining > TIMER_DANGER_MS && remaining <= TIMER_WARNING_MS);
}

function startTimer() {
  stopTimer();
  state.deadlineMs = effectiveDeadlineMs();
  const pill = document.getElementById("timerPill");
  if (pill) {
    if (state.deadlineMs) pill.classList.remove("hidden");
    else pill.classList.add("hidden");
  }
  updateTimerDisplay();
  if (state.deadlineMs && !state.finished) state.timer = setInterval(updateTimerDisplay, 500);
}

/* ------------------------------------------------------------------ Question rendering */
function currentQuestion() {
  return state.questions[state.current] || null;
}

function countAnswered() {
  let n = 0;
  for (const q of state.questions) if (state.answers.has(q.id)) n += 1;
  return n;
}

function questionCardHtml(q, index) {
  const selected = state.answers.get(q.id) || "";
  const locked = state.submitting || state.timeUp;
  const optionsHtml = (q.options || [])
    .map((o, oi) => {
      const checked = o.id === selected;
      return `
        <label class="option-item${checked ? " selected" : ""}${locked ? " disabled" : ""}" data-option-id="${escapeHtml(o.id)}">
          <input type="radio" name="question-${index}" value="${escapeHtml(o.id)}" ${checked ? "checked" : ""} ${locked ? "disabled" : ""} />
          <span class="option-marker" aria-hidden="true"></span>
          <span class="option-letter" aria-hidden="true">${optionLetter(oi)}.</span>
          <span class="option-text">${escapeHtml(o.text)}</span>
        </label>`;
    })
    .join("");

  return `
    <div class="question-head">
      <span class="question-counter">Soal ${index + 1} / ${state.questions.length}</span>
      <span class="question-points">${formatNumber(q.points)} poin</span>
    </div>
    <h2 class="question-prompt" id="questionPrompt">${escapeHtml(q.prompt)}</h2>
    <div class="options-list" role="radiogroup" aria-labelledby="questionPrompt">${optionsHtml}</div>`;
}

function renderQuestion() {
  const q = currentQuestion();
  if (!q || !els.card) return;
  els.card.innerHTML = questionCardHtml(q, state.current);
  if (els.currentLabel) els.currentLabel.textContent = String(state.current + 1);
  syncControls();
  updateDots();
  updateProgress();
}

function updateDots() {
  if (!els.dots) return;
  els.dots.innerHTML = state.questions
    .map((q, i) => {
      const answered = state.answers.has(q.id);
      const cls = ["qdot", answered ? "answered" : "", i === state.current ? "current" : ""].filter(Boolean).join(" ");
      const label = `Pertanyaan ${i + 1}${answered ? ", sudah dijawab" : ", belum dijawab"}`;
      return `<button type="button" class="${cls}" data-goto="${i}" aria-label="${label}"${
        i === state.current ? ' aria-current="true"' : ""
      }>${i + 1}</button>`;
    })
    .join("");
}

function updateProgress() {
  const total = state.questions.length;
  const answered = countAnswered();
  const pct = total ? Math.round((answered / total) * 100) : 0;
  if (els.bar) els.bar.style.width = `${pct}%`;
  if (els.answered) els.answered.textContent = String(answered);
  if (els.progress) {
    els.progress.setAttribute("aria-valuenow", String(answered));
    els.progress.setAttribute("aria-valuetext", `${answered} dari ${total} pertanyaan terjawab`);
  }
}

function syncControls() {
  const locked = state.submitting || state.timeUp;
  if (els.card) {
    $$(".option-item", els.card).forEach((el) => el.classList.toggle("disabled", locked));
    $$('input[type="radio"]', els.card).forEach((input) => {
      input.disabled = locked;
    });
  }
  if (els.prev) els.prev.disabled = locked || state.current === 0;
  if (els.next) els.next.disabled = locked || state.current >= state.questions.length - 1;
  if (els.submit && !state.submitting) els.submit.disabled = false;
}

function selectOption(optionId) {
  if (state.mode !== "active" || state.finished || state.submitting || state.timeUp) return;
  const q = currentQuestion();
  if (!q || !(q.options || []).some((o) => o.id === optionId)) return;
  state.answers.set(q.id, optionId);
  if (els.card) {
    $$(".option-item", els.card).forEach((el) => el.classList.toggle("selected", el.dataset.optionId === optionId));
  }
  updateDots();
  updateProgress();
  queueSave(q.id, optionId);
}

function goTo(index) {
  if (state.mode !== "active" || state.finished || state.submitting || state.timeUp) return;
  const total = state.questions.length;
  const next = Math.max(0, Math.min(total - 1, index));
  if (next === state.current) return;
  // Persist the previous answer right away when moving between questions.
  if (save.pending.size > 0) {
    clearSaveTimers();
    if (!save.inflight) runAutoFlush();
  }
  state.current = next;
  renderQuestion();
  if (els.card) {
    const rect = els.card.getBoundingClientRect();
    if (rect.top < 76 || rect.top > window.innerHeight - 140) {
      const top = rect.top + window.scrollY - 84;
      window.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
    }
  }
}

function showBanner(text) {
  if (!els.banner) return;
  els.banner.className = "expired-banner";
  els.banner.innerHTML = `${icon("alert-triangle")}<div>${escapeHtml(text)}</div>`;
}

/* ------------------------------------------------------------------ Active shell */
function renderLoading() {
  state.mode = "loading";
  quizRoot().innerHTML = `<div class="quiz-loading">${loadingHtml("Menyiapkan quiz Anda...")}</div>`;
}

function updateTopbar() {
  const s = state.session || {};
  const a = state.attempt || {};
  const quizName = document.getElementById("quizName");
  const sessionName = document.getElementById("sessionName");
  const badge = document.getElementById("attemptBadge");

  if (quizName) quizName.textContent = s.quiz_title || s.title || "Quiz";
  if (sessionName) {
    const parts = [];
    if (s.title && s.title !== (s.quiz_title || "")) parts.push(s.title);
    if (a.attempt_number) parts.push(`Percobaan ke-${formatNumber(a.attempt_number)}`);
    if (a.started_at) parts.push(`Mulai ${formatTime(a.started_at)}`);
    sessionName.textContent = parts.join(" • ") || "Sesi Quiz";
  }
  if (badge) {
    const hasNumber = Boolean(a.attempt_number);
    badge.textContent = hasNumber ? `Percobaan ${formatNumber(a.attempt_number)}` : "";
    badge.classList.toggle("hidden", !hasNumber);
  }
  document.title = `${s.quiz_title || s.title || "Quiz"} — RecliumQuiz`;
}

function renderActiveQuiz() {
  state.mode = "active";
  state.finished = false;
  state.submitting = false;
  state.timeUp = false;

  const s = state.session || {};
  const total = state.questions.length;
  const instructions = (s.instructions || "").trim();
  const deadlineText = state.attempt?.deadline_at
    ? `Batas waktu ${formatDateTime(state.attempt.deadline_at)}`
    : s.closes_at
      ? `Sesi berakhir ${formatDateTime(s.closes_at)}`
      : "Tanpa batas waktu";

  const r = quizRoot();
  r.innerHTML = `
    <div id="quizBanner"></div>
    <details class="quiz-intro">
      <summary><span>Petunjuk &amp; Informasi Quiz</span>${icon("chevron-down")}</summary>
      <div class="quiz-intro-body">
        <div class="quiz-intro-meta">
          <span>${icon("list")}${formatNumber(total)} pertanyaan</span>
          <span>${icon("award")}${formatNumber(s.total_points)} poin</span>
          <span>${icon("timer")}${escapeHtml(deadlineText)}</span>
          <span>${icon("clipboard-check")}Satu jawaban per pertanyaan</span>
        </div>
        <div class="quiz-instructions">${
          instructions
            ? escapeHtml(instructions)
            : "Pilih satu jawaban yang paling tepat untuk setiap pertanyaan. Jawaban tersimpan otomatis, tetapi hanya jawaban yang dikumpulkan sebelum waktu berakhir yang dinilai."
        }</div>
      </div>
    </details>

    <div class="quiz-progress-row">
      <span>Pertanyaan <strong id="progressCurrent">1</strong> dari <strong>${formatNumber(total)}</strong></span>
      <span><strong id="progressAnswered">0</strong> dari ${formatNumber(total)} terjawab</span>
    </div>
    <div class="progress quiz-progress" id="quizProgress" role="progressbar" aria-label="Kemajuan menjawab soal" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="0"><span id="progressBar"></span></div>

    <section class="question-card" id="questionCard" aria-live="polite"></section>

    <div class="question-dots" id="questionDots" role="group" aria-label="Navigasi nomor soal"></div>

    <div class="quiz-nav">
      <button type="button" class="btn btn-secondary" id="prevBtn">${icon("chevron-left")}Sebelumnya</button>
      <button type="button" class="btn btn-primary" id="nextBtn">Berikutnya${icon("chevron-right")}</button>
    </div>

    <div class="quiz-footer">
      <div class="autosave-wrap">
        <span class="autosave" id="autosaveStatus" role="status"><span class="dot" aria-hidden="true"></span><span id="autosaveText">Jawaban tersimpan otomatis</span></span>
        <button type="button" class="link-btn hidden" id="retrySaveBtn">Coba simpan lagi</button>
      </div>
      <div class="quiz-footer-actions">
        <button type="button" class="btn btn-primary" id="submitBtn">${icon("clipboard-check")}Kumpulkan Jawaban</button>
      </div>
    </div>`;

  els.banner = $("#quizBanner", r);
  els.card = $("#questionCard", r);
  els.dots = $("#questionDots", r);
  els.bar = $("#progressBar", r);
  els.progress = $("#quizProgress", r);
  els.answered = $("#progressAnswered", r);
  els.currentLabel = $("#progressCurrent", r);
  els.prev = $("#prevBtn", r);
  els.next = $("#nextBtn", r);
  els.submit = $("#submitBtn", r);
  els.autosave = $("#autosaveStatus", r);
  els.autosaveText = $("#autosaveText", r);
  els.retrySave = $("#retrySaveBtn", r);

  save.pending.clear();
  save.error = null;
  save.lastSavedAt = null;
  save.stopped = false;

  els.prev.addEventListener("click", () => goTo(state.current - 1));
  els.next.addEventListener("click", () => goTo(state.current + 1));
  els.submit.addEventListener("click", requestSubmit);
  els.retrySave.addEventListener("click", () => {
    flushAnswers();
  });
  els.dots.addEventListener("click", (event) => {
    const btn = event.target.closest("[data-goto]");
    if (btn) goTo(Number(btn.dataset.goto));
  });
  els.card.addEventListener("change", (event) => {
    const input = event.target.closest('input[type="radio"]');
    if (input) selectOption(input.value);
  });

  setAutosaveStatus("saved", state.answers.size > 0 ? `Jawaban dipulihkan • ${state.answers.size} terjawab` : "Jawaban tersimpan otomatis");
  renderQuestion();
  startTimer();
  window.scrollTo(0, 0);
}

/* ------------------------------------------------------------------ Time up / submit */
async function onTimeUp() {
  if (state.timeUp || state.finished || state.submitting || state.mode !== "active") return;
  state.timeUp = true;
  stopTimer();
  const pill = document.getElementById("timerPill");
  if (pill) {
    pill.classList.remove("warning");
    pill.classList.add("danger");
  }
  const val = document.getElementById("timerValue");
  if (val) val.textContent = "00:00";

  showBanner("Waktu pengerjaan habis. Jawaban Anda sedang dikumpulkan...");
  syncControls();
  toast("Waktu pengerjaan habis. Mengumpulkan jawaban Anda...", "warning", { duration: 5000 });

  clearSaveTimers();
  await flushAnswers();
  if (state.finished) return;
  await doSubmit();
}

async function requestSubmit() {
  if (state.mode !== "active" || state.finished || state.submitting) return;

  if (state.timeUp) {
    await flushAnswers();
    if (state.finished || state.submitting) return;
    await doSubmit();
    return;
  }

  const saved = await flushAnswers();
  if (state.finished || state.submitting) return;
  if (!saved) {
    toast("Jawaban terakhir belum tersimpan. Periksa koneksi internet Anda, lalu coba kumpulkan lagi.", "error", {
      duration: 5500,
    });
    return;
  }

  const total = state.questions.length;
  const answered = countAnswered();
  const unanswered = total - answered;
  const confirmed = await showConfirm({
    title: unanswered > 0 ? "Masih ada yang belum dijawab" : "Kumpulkan jawaban sekarang?",
    message: `Anda sudah menjawab ${answered} dari ${total} pertanyaan.${
      unanswered > 0 ? ` ${unanswered} pertanyaan yang belum dijawab akan dianggap salah.` : " Semua pertanyaan sudah terjawab."
    } Setelah dikumpulkan, jawaban tidak dapat diubah lagi.`,
    confirmText: "Ya, Kumpulkan Jawaban",
    cancelText: "Periksa Lagi",
    iconName: unanswered > 0 ? "alert-triangle" : "clipboard-check",
  });
  if (!confirmed) return;
  if (state.finished || state.submitting) return;
  await doSubmit();
}

async function doSubmit() {
  if (state.submitting || state.finished || state.mode !== "active") return;
  state.submitting = true;
  stopTimer();
  syncControls();
  setButtonLoading(els.submit, true, "Mengumpulkan jawaban...");
  try {
    const data = await api(`/api/attempts/${encodeURIComponent(state.attemptId)}/submit`, { method: "POST" });
    if (data?.already_submitted) toast("Jawaban Anda sebelumnya sudah dikumpulkan.", "info");
    showSubmitResponse(data);
  } catch (err) {
    state.submitting = false;
    if (await handleAttemptError(err)) return;
    if (state.finished) return;
    setButtonLoading(els.submit, false);
    syncControls();
    if (!state.timeUp) startTimer();
    const suffix = state.timeUp ? ' Tekan "Kumpulkan Jawaban" untuk mencoba lagi.' : "";
    toast(errorMessage(err) + suffix, "error", { duration: 6000 });
  }
}

/* ------------------------------------------------------------------ End screens */
function endScreenHtml({ tone = "", iconName = "check-circle", title, text, extraHtml = "", actionsHtml = "" }) {
  return `
    <section class="end-screen" role="status">
      <div class="end-icon ${tone}" aria-hidden="true">${icon(iconName)}</div>
      <h1>${escapeHtml(title)}</h1>
      <p>${escapeHtml(text)}</p>
      ${extraHtml}
      <div class="end-actions">${actionsHtml}</div>
    </section>`;
}

function finalize() {
  state.finished = true;
  state.submitting = false;
  state.mode = "finished";
  stopTimer();
  clearSaveTimers();
  save.stopped = true;
  save.pending.clear();
  save.error = null;
  const pill = document.getElementById("timerPill");
  if (pill) pill.classList.add("hidden");
  for (const key of Object.keys(els)) els[key] = null;
}

function showEndScreenHtml(html, afterRender) {
  finalize();
  quizRoot().innerHTML = html;
  if (typeof afterRender === "function") afterRender(quizRoot());
  window.scrollTo(0, 0);
}

function secretRewardHostHtml(secretWords) {
  return secretWords?.reward_id ? '<div data-sw-end-reward></div>' : "";
}

function mountEndReward(secretWords, sessionTitle) {
  if (!secretWords?.reward_id) return;
  const host = quizRoot().querySelector("[data-sw-end-reward]");
  if (!host) return;
  mountRewardWidget(host, {
    rewardId: secretWords.reward_id,
    groupName: secretWords.group_name || "",
    sessionTitle: sessionTitle || "",
    bankLetters: secretWords.bank_letters || [],
  });
}

function dashboardButton(primary = true) {
  return `<a class="btn ${primary ? "btn-primary" : "btn-secondary"}" href="/user/">${icon("dashboard")}Kembali ke Dasbor</a>`;
}

function resultButton(attemptId, label = "Lihat Hasil Saya") {
  return `<a class="btn btn-secondary" href="/user/#/results/${encodeURIComponent(attemptId)}">${icon("chart")}${escapeHtml(label)}</a>`;
}

function showReleasedScreen({ attempt, session, result, secretWords = null }) {
  const pct = scorePercent(result.score, result.max_score);
  const timeAttr = result.time_spent_seconds;
  const timeText = timeAttr !== null && timeAttr !== undefined ? ` • Waktu pengerjaan ${formatDuration(timeAttr)}` : "";
  const sessionTitle = session.title || session.quiz_title || "Quiz";
  const extraHtml = `
    <div class="end-score">
      <span class="end-score-value">${formatNumber(result.score)} / ${formatNumber(result.max_score)}</span>
      <span class="end-score-label">Skor Anda (${pct}%)</span>
      <span class="end-score-label">${formatNumber(result.correct_count)} dari ${formatNumber(result.total_questions)} jawaban benar${escapeHtml(timeText)}</span>
    </div>
    ${secretRewardHostHtml(secretWords)}`;
  showEndScreenHtml(
    endScreenHtml({
      tone: "success",
      iconName: "check-circle",
      title: "Jawaban Berhasil Dikumpulkan",
      text: `Terima kasih! Jawaban Anda untuk "${sessionTitle}" telah tersimpan dengan aman dan tidak dapat diubah lagi.`,
      extraHtml,
      actionsHtml: `<a class="btn btn-primary" href="/user/#/results/${encodeURIComponent(attempt.id)}">${icon("chart")}Lihat Rincian Jawaban</a>${dashboardButton(false)}`,
    }),
    () => mountEndReward(secretWords, sessionTitle)
  );
}

function showSubmitResponse(data) {
  const attempt = {
    ...(state.attempt || {}),
    id: data?.attempt_id || state.attemptId,
    status: "submitted",
    submitted_at: data?.submitted_at || new Date().toISOString(),
  };
  const session = state.session || {};
  const sessionTitle = session.title || session.quiz_title || "Quiz";
  const secretWords = data?.secret_words || null;

  if (data?.released && data?.result) {
    const started = new Date(attempt.started_at).getTime();
    const ended = new Date(attempt.submitted_at).getTime();
    const timeSpent =
      Number.isFinite(started) && Number.isFinite(ended) ? Math.max(0, Math.round((ended - started) / 1000)) : null;
    showReleasedScreen({
      attempt,
      session,
      result: { ...data.result, time_spent_seconds: timeSpent },
      secretWords,
    });
    return;
  }

  // Submitted, but results are not released to participants yet.
  const message = data?.message || "Hasil belum dapat ditampilkan.";
  showEndScreenHtml(
    endScreenHtml({
      tone: "",
      iconName: "clipboard-check",
      title: "Jawaban Berhasil Dikumpulkan",
      text: `${message} Jawaban Anda telah tersimpan dengan aman dan tidak dapat diubah lagi.`,
      extraHtml: secretRewardHostHtml(secretWords),
      actionsHtml: `${dashboardButton(true)}${resultButton(attempt.id)}`,
    }),
    () => mountEndReward(secretWords, sessionTitle)
  );
}

function showExpiredScreen(attemptId) {
  showEndScreenHtml(
    endScreenHtml({
      tone: "warning",
      iconName: "alert-triangle",
      title: "Waktu Pengerjaan Habis",
      text: "Percobaan ini kedaluwarsa karena waktu pengerjaan telah habis atau sesi telah ditutup sebelum jawaban dikumpulkan. Percobaan yang kedaluwarsa tidak dinilai.",
      actionsHtml: `${dashboardButton(true)}${resultButton(attemptId)}`,
    })
  );
}

function showFinishedFromAttempt(data) {
  const { attempt, session, result } = data;
  const attemptId = attempt.id;
  const secretWords = data?.secret_words || null;
  const sessionTitle = session?.title || session?.quiz_title || "Quiz";

  if (attempt.status === "expired" || result?.expired) {
    showExpiredScreen(attemptId);
    return;
  }

  if (attempt.status === "submitted") {
    if (result?.released) {
      showReleasedScreen({ attempt, session: session || {}, result, secretWords });
      return;
    }
    const message = result?.message || "Hasil belum dapat ditampilkan.";
    showEndScreenHtml(
      endScreenHtml({
        tone: "",
        iconName: "clipboard-check",
        title: "Jawaban Berhasil Dikumpulkan",
        text: `${message} Jawaban Anda telah tersimpan dengan aman dan tidak dapat diubah lagi.`,
        extraHtml: secretRewardHostHtml(secretWords),
        actionsHtml: `${dashboardButton(true)}${resultButton(attemptId)}`,
      }),
      () => mountEndReward(secretWords, sessionTitle)
    );
    return;
  }

  showEndScreenHtml(
    endScreenHtml({
      tone: "warning",
      iconName: "alert-triangle",
      title: "Quiz Tidak Dapat Ditampilkan",
      text: "Status percobaan ini tidak dikenali. Muat ulang halaman atau kembali ke dasbor untuk melanjutkan.",
      actionsHtml: dashboardButton(true),
    })
  );
}

/* ------------------------------------------------------------------ Loading & applying attempt data */
function applyAttemptData(data) {
  const attempt = data?.attempt;
  if (!attempt) {
    finalize();
    quizRoot().innerHTML = endScreenHtml({
      tone: "danger",
      iconName: "alert-triangle",
      title: "Data Quiz Tidak Lengkap",
      text: "Server tidak mengembalikan data percobaan yang valid. Silakan kembali ke dasbor.",
      actionsHtml: dashboardButton(true),
    });
    return;
  }

  syncServerTime(attempt.server_now);
  state.attempt = attempt;
  state.session = data.session || {};
  updateTopbar();

  if (attempt.status === "in_progress" && Array.isArray(data.questions)) {
    const questions = data.questions
      .slice()
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || String(a.id).localeCompare(String(b.id)));
    const optionIds = new Map(questions.map((q) => [q.id, new Set((q.options || []).map((o) => o.id))]));
    const answers = new Map();
    for (const [questionId, optionId] of Object.entries(data.answers || {})) {
      if (optionIds.get(questionId)?.has(optionId)) answers.set(questionId, optionId);
    }
    state.questions = questions;
    state.answers = answers;
    state.current = 0;

    if (questions.length === 0) {
      showEndScreenHtml(
        endScreenHtml({
          tone: "warning",
          iconName: "alert-triangle",
          title: "Quiz Belum Memiliki Pertanyaan",
          text: "Sesi quiz ini tidak berisi pertanyaan yang dapat dikerjakan. Silakan hubungi administrator Anda.",
          actionsHtml: dashboardButton(true),
        })
      );
      return;
    }

    renderActiveQuiz();
    return;
  }

  showFinishedFromAttempt(data);
}

async function loadAttempt({ showLoading = true } = {}) {
  if (showLoading) renderLoading();
  try {
    const data = await api(`/api/attempts/${encodeURIComponent(state.attemptId)}`);
    applyAttemptData(data);
    return true;
  } catch (err) {
    if (err?.code === "UNAUTHENTICATED") return false;
    const notFound = err instanceof ApiError && (err.status === 404 || err.status === 403 || err.status === 422);
    finalize();
    const r = quizRoot();
    r.innerHTML = endScreenHtml({
      tone: notFound ? "danger" : "warning",
      iconName: "alert-triangle",
      title: notFound ? "Quiz Tidak Ditemukan" : "Gagal Memuat Quiz",
      text: notFound
        ? "Percobaan quiz ini tidak ditemukan atau bukan milik akun Anda. Periksa kembali tautan yang Anda buka."
        : errorMessage(err),
      actionsHtml: `${
        notFound
          ? ""
          : `<button type="button" class="btn btn-primary" id="fatalRetryBtn">${icon("refresh")}Coba Lagi</button>`
      }<a class="btn ${notFound ? "btn-primary" : "btn-secondary"}" href="/user/">${icon("dashboard")}Kembali ke Dasbor</a>`,
    });
    const retryBtn = $("#fatalRetryBtn", r);
    if (retryBtn) retryBtn.addEventListener("click", () => loadAttempt({ showLoading: true }));
    return false;
  }
}

/* ------------------------------------------------------------------ Global events & boot */
function wireGlobalEvents() {
  document.addEventListener("visibilitychange", () => {
    if (state.mode !== "active" || state.finished) return;
    if (document.visibilityState === "hidden") {
      if (save.pending.size > 0) {
        clearSaveTimers();
        flushAnswers({ keepalive: true });
      }
      return;
    }
    // Back in the foreground: refresh the countdown and retry unsaved answers.
    updateTimerDisplay();
    if (save.pending.size > 0 && !save.inflight) flushAnswers();
  });

  window.addEventListener("pagehide", () => {
    if (state.mode !== "active" || state.finished || save.pending.size === 0) return;
    clearSaveTimers();
    flushAnswers({ keepalive: true });
  });

  window.addEventListener("online", () => {
    if (state.mode === "active" && !state.finished && save.pending.size > 0 && !save.inflight) flushAnswers();
  });

  window.addEventListener("beforeunload", (event) => {
    if (state.mode !== "active" || state.finished) return;
    if (save.pending.size > 0 || save.inflight || save.error) {
      event.preventDefault();
      event.returnValue = "";
    }
  });
}

(async function init() {
  wireGlobalEvents();
  const params = new URLSearchParams(location.search);
  state.attemptId = params.get("attempt") || "";

  if (!state.attemptId) {
    renderAuthThenShowMissing();
    return;
  }

  renderLoading();
  try {
    const profile = await requireAuth("user");
    if (!profile) return; // redirected to login or the correct dashboard
  } catch (err) {
    finalize();
    quizRoot().innerHTML = endScreenHtml({
      tone: "warning",
      iconName: "alert-triangle",
      title: "Gagal Memuat Quiz",
      text: errorMessage(err),
      actionsHtml: `<button type="button" class="btn btn-primary" id="fatalReloadBtn">${icon("refresh")}Muat Ulang Halaman</button><a class="btn btn-secondary" href="/user/">${icon("dashboard")}Kembali ke Dasbor</a>`,
    });
    const btn = document.getElementById("fatalReloadBtn");
    if (btn) btn.addEventListener("click", () => location.reload());
    return;
  }
  await loadAttempt({ showLoading: true });
})();

async function renderAuthThenShowMissing() {
  try {
    const profile = await requireAuth("user");
    if (!profile) return;
  } catch {
    /* handled by requireAuth redirect when unauthenticated */
  }
  finalize();
  quizRoot().innerHTML = endScreenHtml({
    tone: "warning",
    iconName: "alert-triangle",
    title: "Quiz Tidak Ditemukan",
    text: "Tautan quiz tidak lengkap. Buka quiz melalui tombol mulai pada dasbor Anda.",
    actionsHtml: `<a class="btn btn-primary" href="/user/">${icon("dashboard")}Kembali ke Dasbor</a>`,
  });
}
