/* ==========================================================================
   RecliumQuiz — Admin: quiz editor (create / edit draft, publish, read-only view)
   ========================================================================== */
import { api, ApiError, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  toast,
  showConfirm,
  setButtonLoading,
  formatDateTime,
  optionLetter,
  quizStatusBadge,
  loadingHtml,
  errorHtml,
  emptyHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";

let seq = 0;
function uid(prefix) {
  seq += 1;
  return `${prefix}${seq}`;
}

/** Current editor state (module-level so the route guard can inspect it). */
let state = null;

window.addEventListener("beforeunload", (event) => {
  if (isEditorDirty()) {
    event.preventDefault();
    event.returnValue = "";
  }
});

export function isEditorDirty() {
  return Boolean(state && state.dirty && !state.readOnly);
}

export function clearEditorDirty() {
  if (state) state.dirty = false;
}

/* ------------------------------------------------------------------ State builders */
function blankQuestion() {
  const first = { key: uid("o"), text: "" };
  const second = { key: uid("o"), text: "" };
  return { key: uid("q"), prompt: "", points: 1, options: [first, second], correctKey: first.key };
}

function stateFromQuiz(quiz) {
  const questions = (quiz.questions || []).map((q) => {
    const rawOptions = q.options || [];
    const options = rawOptions.map((o) => ({ key: uid("o"), text: o.text || "" }));
    const correctIndex = rawOptions.findIndex((o) => o.id === q.correct_option_id);
    return {
      key: uid("q"),
      prompt: q.prompt || "",
      points: Number.isFinite(Number(q.points)) ? Number(q.points) : 1,
      options,
      correctKey: correctIndex >= 0 && options[correctIndex] ? options[correctIndex].key : null,
    };
  });
  return {
    quizId: quiz.id,
    status: quiz.status || "draft",
    readOnly: quiz.status !== "draft",
    dirty: false,
    saving: false,
    title: quiz.title || "",
    description: quiz.description || "",
    instructions: quiz.instructions || "",
    questions,
    updatedAt: quiz.updated_at || null,
  };
}

function newEditorState() {
  return {
    quizId: null,
    status: "draft",
    readOnly: false,
    dirty: false,
    saving: false,
    title: "",
    description: "",
    instructions: "",
    questions: [],
    updatedAt: null,
  };
}

/* ------------------------------------------------------------------ Markup */
function statusNote(s) {
  if (!s.readOnly) return "";
  const label = s.status === "published" ? "Dipublikasikan" : "Diarsipkan";
  return `
    <div class="alert alert-info" role="note">
      ${icon("lock")}
      <div>Quiz ini berstatus <strong>${label}</strong> sehingga kontennya terkunci dan tidak dapat diubah. Setiap sesi memakai salinan snapshot dari konten quiz saat sesi dibuat.</div>
    </div>`;
}

function editorShellHtml(s) {
  const ro = s.readOnly;
  const heading = s.quizId ? (ro ? "Detail Quiz" : "Edit Quiz") : "Buat Quiz Baru";
  const meta = s.updatedAt ? `Terakhir diperbarui ${formatDateTime(s.updatedAt)}` : "Belum pernah disimpan";

  return `
    <div class="view-head">
      <div>
        <a class="back-link" href="#/quizzes">${icon("arrow-left")}Kembali ke Daftar Quiz</a>
        <h1>${heading}</h1>
        <p>${ro ? "Lihat isi quiz yang telah dipublikasikan beserta kunci jawabannya." : "Lengkapi informasi quiz, lalu tambahkan pertanyaan beserta pilihan dan kunci jawabannya."}</p>
      </div>
      <div class="view-actions">${quizStatusBadge(s.status)}</div>
    </div>

    <div class="editor-layout">
      ${statusNote(s)}

      <div class="card editor-top">
        <div class="editor-section-title">
          <h2>Informasi Quiz</h2>
          <span class="editor-summary">${escapeHtml(meta)}</span>
          <button type="button" class="btn btn-ghost btn-sm" id="toggleMetaBtn" aria-expanded="true" aria-controls="quizMetaFields">${icon("chevron-down")}Sembunyikan</button>
        </div>
        <div id="quizMetaFields" class="editor-layout">
          <div class="field">
            <label for="quizTitle">Judul Quiz</label>
            <input class="input" id="quizTitle" type="text" maxlength="200" placeholder="Contoh: Pengetahuan Umum Dasar Komputer" value="${escapeHtml(s.title)}" autocomplete="off" ${ro ? "disabled" : ""} />
          </div>
          <div class="field">
            <label for="quizDescription">Deskripsi <span class="optional">(opsional)</span></label>
            <textarea class="textarea" id="quizDescription" rows="2" maxlength="5000" placeholder="Ringkasan singkat isi quiz..." ${ro ? "disabled" : ""}>${escapeHtml(s.description)}</textarea>
          </div>
          <div class="field">
            <label for="quizInstructions">Petunjuk Pengerjaan <span class="optional">(opsional)</span></label>
            <textarea class="textarea" id="quizInstructions" rows="3" maxlength="10000" placeholder="Contoh: Pilih satu jawaban paling tepat. Waktu mengikuti timer yang tersedia." ${ro ? "disabled" : ""}>${escapeHtml(s.instructions)}</textarea>
            <span class="hint">Petunjuk ditampilkan kepada peserta sebelum mereka memulai pengerjaan.</span>
          </div>
        </div>
      </div>

      <div class="editor-section-title">
        <h2>Daftar Pertanyaan</h2>
        <span class="editor-summary" id="editorSummary"></span>
        ${ro ? "" : `<button type="button" class="btn btn-secondary btn-sm" id="addQuestionBtn" data-qaction="add-question">${icon("plus")}Tambah Pertanyaan</button>`}
      </div>
      <div class="question-list" id="questionList"></div>
      <div id="questionEmpty"></div>

      <div class="editor-sticky">
        <span class="editor-sticky-info" id="editorInfo" aria-live="polite"></span>
        <div class="editor-sticky-actions">
          <a class="btn btn-ghost" href="#/quizzes">Kembali</a>
          ${
            ro
              ? `<a class="btn btn-primary" href="#/sessions">${icon("calendar")}Buka Sesi Quiz</a>`
              : `<button type="button" class="btn btn-secondary" id="saveDraftBtn" data-editor-action="save">${icon("save")}Simpan Draft</button>
                 <button type="button" class="btn btn-primary" id="publishBtn" data-editor-action="publish">${icon("send")}Publikasikan</button>`
          }
        </div>
      </div>
    </div>`;
}

function questionCardHtml(q, index, total, readOnly) {
  const dis = readOnly ? "disabled" : "";
  const optionsHtml = q.options
    .map((o, oi) => {
      const letter = optionLetter(oi);
      const selected = o.key === q.correctKey;
      return `
        <div class="option-row ${selected ? "selected-option" : ""}" data-oid="${o.key}">
          <input type="radio" name="correct-${q.key}" value="${o.key}" data-correct ${selected ? "checked" : ""} ${dis} aria-label="Tandai pilihan ${letter} sebagai jawaban benar pertanyaan ${index + 1}" title="Jawaban benar" />
          <span class="option-label" aria-hidden="true">${letter}</span>
          <input class="input" type="text" value="${escapeHtml(o.text)}" data-opt maxlength="2000" placeholder="Teks pilihan ${letter}" aria-label="Teks pilihan ${letter} pertanyaan ${index + 1}" autocomplete="off" ${dis} />
          ${
            readOnly
              ? ""
              : `<button type="button" class="btn-icon danger" data-qaction="remove-option" aria-label="Hapus pilihan ${letter} pertanyaan ${index + 1}" title="Hapus pilihan" ${q.options.length <= 2 ? "disabled" : ""}>${icon("x")}</button>`
          }
        </div>`;
    })
    .join("");

  const controls = readOnly
    ? ""
    : `
      <button type="button" class="btn-icon" data-qaction="up" aria-label="Naikkan pertanyaan ${index + 1}" title="Naikkan urutan" ${index === 0 ? "disabled" : ""}>${icon("arrow-up")}</button>
      <button type="button" class="btn-icon" data-qaction="down" aria-label="Turunkan pertanyaan ${index + 1}" title="Turunkan urutan" ${index === total - 1 ? "disabled" : ""}>${icon("arrow-down")}</button>
      <button type="button" class="btn-icon danger" data-qaction="remove" aria-label="Hapus pertanyaan ${index + 1}" title="Hapus pertanyaan">${icon("trash")}</button>`;

  return `
    <div class="question-editor" data-qid="${q.key}">
      <div class="question-editor-head">
        <span class="q-number" aria-hidden="true">${index + 1}</span>
        <strong>Pertanyaan ${index + 1}</strong>
        <label class="points-field">Poin
          <input class="input" type="number" min="1" max="1000" step="1" inputmode="numeric" data-qpoints value="${escapeHtml(q.points)}" aria-label="Poin pertanyaan ${index + 1}" ${dis} />
        </label>
        ${controls}
      </div>
      <div class="field">
        <label for="prompt-${q.key}">Teks Pertanyaan</label>
        <textarea class="textarea editor-textarea" id="prompt-${q.key}" data-qprompt maxlength="5000" placeholder="Tulis pertanyaan di sini..." ${dis}>${escapeHtml(q.prompt)}</textarea>
      </div>
      <div class="field">
        <span class="label" id="optionsLabel-${q.key}">Pilihan Jawaban</span>
        <div class="options-editor" role="radiogroup" aria-labelledby="optionsLabel-${q.key}">
          ${optionsHtml}
        </div>
        <div class="options-foot">
          <span class="options-hint">${readOnly ? "Jawaban benar ditandai dengan tombol radio aktif dan label hijau." : "Pilih tombol radio di kiri untuk menandai satu jawaban benar."}</span>
          ${readOnly ? "" : `<button type="button" class="btn btn-ghost btn-sm" data-qaction="add-option" ${q.options.length >= 10 ? "disabled" : ""}>${icon("plus")}Tambah Pilihan</button>`}
        </div>
      </div>
    </div>`;
}

/* ------------------------------------------------------------------ Render helpers */
function totalPoints(s) {
  return s.questions.reduce((sum, q) => {
    const n = Number(q.points);
    return sum + (Number.isFinite(n) && n > 0 ? n : 0);
  }, 0);
}

function updateSummary(root) {
  const el = $("#editorSummary", root);
  if (!el || !state) return;
  el.textContent = `${state.questions.length} pertanyaan • ${totalPoints(state)} poin`;
}

function updateStickyInfo(root) {
  const el = $("#editorInfo", root);
  if (!el || !state) return;
  el.classList.remove("dirty", "saved");
  if (state.readOnly) {
    el.textContent = "Mode baca saja — quiz yang dipublikasikan tidak dapat diubah.";
  } else if (state.saving) {
    el.textContent = "Menyimpan perubahan...";
  } else if (state.dirty) {
    el.textContent = "● Ada perubahan yang belum disimpan.";
    el.classList.add("dirty");
  } else if (state.quizId) {
    el.textContent = "Semua perubahan tersimpan.";
    el.classList.add("saved");
  } else {
    el.textContent = "Quiz baru belum disimpan.";
  }
}

function renderList(root) {
  if (!state) return;
  const list = $("#questionList", root);
  const total = state.questions.length;
  list.innerHTML = state.questions.map((q, i) => questionCardHtml(q, i, total, state.readOnly)).join("");
  const emptyEl = $("#questionEmpty", root);
  emptyEl.innerHTML = total
    ? ""
    : emptyHtml({
        iconName: "clipboard-check",
        title: "Belum ada pertanyaan",
        text: 'Klik "Tambah Pertanyaan" untuk mulai menyusun soal. Setiap pertanyaan membutuhkan minimal 2 pilihan jawaban dan tepat satu jawaban benar.',
      });
  updateSummary(root);
}

function markDirty(root) {
  if (!state || state.readOnly) return;
  state.dirty = true;
  updateStickyInfo(root);
}

function mountEditor(root) {
  root.innerHTML = editorShellHtml(state);
  renderList(root);
  updateStickyInfo(root);
}

/* ------------------------------------------------------------------ DOM <-> state */
function syncFromDom(root) {
  if (!state) return;
  const title = $("#quizTitle", root);
  if (title) state.title = title.value;
  const desc = $("#quizDescription", root);
  if (desc) state.description = desc.value;
  const instr = $("#quizInstructions", root);
  if (instr) state.instructions = instr.value;

  $$("[data-qid]", root).forEach((qEl) => {
    const q = state.questions.find((x) => x.key === qEl.dataset.qid);
    if (!q) return;
    const promptEl = $("[data-qprompt]", qEl);
    if (promptEl) q.prompt = promptEl.value;
    const pointsEl = $("[data-qpoints]", qEl);
    if (pointsEl) q.points = pointsEl.value === "" ? "" : Number(pointsEl.value);
    $$("[data-oid]", qEl).forEach((oEl) => {
      const o = q.options.find((x) => x.key === oEl.dataset.oid);
      const input = $("[data-opt]", oEl);
      if (o && input) o.text = input.value;
    });
  });
}

function buildPayload(s) {
  return {
    title: s.title.trim(),
    description: s.description.trim(),
    instructions: s.instructions.trim(),
    questions: s.questions.map((q) => ({
      prompt: q.prompt.trim(),
      points: Number(q.points),
      options: q.options.map((o) => ({ text: o.text.trim(), is_correct: o.key === q.correctKey })),
    })),
  };
}

function validate(s) {
  if (!s.title.trim()) {
    return { message: "Judul quiz wajib diisi.", target: { type: "title" } };
  }
  if (s.questions.length === 0) {
    return { message: "Tambahkan minimal 1 pertanyaan sebelum menyimpan quiz.", target: { type: "add" } };
  }
  for (let i = 0; i < s.questions.length; i += 1) {
    const q = s.questions[i];
    const n = i + 1;
    if (!q.prompt.trim()) {
      return { message: `Pertanyaan ${n} belum memiliki teks.`, target: { type: "prompt", qKey: q.key } };
    }
    const pts = Number(q.points);
    if (q.points === "" || q.points === null || !Number.isInteger(pts) || pts < 1 || pts > 1000) {
      return {
        message: `Poin pertanyaan ${n} harus berupa angka bulat antara 1 dan 1000.`,
        target: { type: "points", qKey: q.key },
      };
    }
    if (q.options.length < 2) {
      return { message: `Pertanyaan ${n} harus memiliki minimal 2 pilihan jawaban.`, target: { type: "add-option", qKey: q.key } };
    }
    for (let j = 0; j < q.options.length; j += 1) {
      if (!q.options[j].text.trim()) {
        return {
          message: `Pilihan ${optionLetter(j)} pada pertanyaan ${n} masih kosong.`,
          target: { type: "option", qKey: q.key, oKey: q.options[j].key },
        };
      }
    }
    if (!q.correctKey || !q.options.some((o) => o.key === q.correctKey)) {
      return { message: `Tandai jawaban benar untuk pertanyaan ${n}.`, target: { type: "correct", qKey: q.key } };
    }
  }
  return null;
}

function focusTarget(root, target) {
  const qEsc = target.qKey ? CSS.escape(target.qKey) : "";
  let el = null;
  if (target.type === "title") el = $("#quizTitle", root);
  else if (target.type === "add") el = $("#addQuestionBtn", root);
  else if (target.type === "prompt") el = root.querySelector(`[data-qid="${qEsc}"] [data-qprompt]`);
  else if (target.type === "points") el = root.querySelector(`[data-qid="${qEsc}"] [data-qpoints]`);
  else if (target.type === "option") {
    el = root.querySelector(`[data-oid="${CSS.escape(target.oKey)}"] [data-opt]`);
  } else if (target.type === "correct") {
    el = root.querySelector(`[data-qid="${qEsc}"] input[data-correct]`);
  } else if (target.type === "add-option") {
    el = root.querySelector(`[data-qid="${qEsc}"] [data-qaction="add-option"]`);
  }
  if (!el) return;
  if (el.matches("input, textarea")) el.classList.add("input-error");
  el.focus({ preventScroll: true });
  el.scrollIntoView({ behavior: "smooth", block: "center" });
}

/* ------------------------------------------------------------------ Actions */
async function persist(publish, button, root) {
  if (!state || state.readOnly || state.saving) return;
  syncFromDom(root);
  const problem = validate(state);
  if (problem) {
    toast(problem.message, "error");
    focusTarget(root, problem.target);
    return;
  }

  state.saving = true;
  updateStickyInfo(root);
  const otherButtons = $$("[data-editor-action]", root).filter((b) => b !== button);
  otherButtons.forEach((b) => {
    b.dataset.wasDisabled = b.disabled ? "1" : "0";
    b.disabled = true;
  });
  setButtonLoading(button, true, publish ? "Mempublikasikan..." : "Menyimpan...");

  const payload = buildPayload(state);
  try {
    const data = state.quizId
      ? await api(`/api/quizzes/${encodeURIComponent(state.quizId)}`, { method: "PUT", body: payload })
      : await api("/api/quizzes", { method: "POST", body: payload });

    const saved = data.quiz;
    state.saving = false;
    state = stateFromQuiz(saved);
    const editHash = `#/quizzes/${encodeURIComponent(saved.id)}/edit`;

    if (!publish) {
      toast("Draft quiz berhasil disimpan.", "success");
      if (location.hash !== editHash) {
        location.hash = editHash; // router re-renders the saved draft
      } else {
        mountEditor(root);
      }
      return;
    }

    try {
      const pub = await api(`/api/quizzes/${encodeURIComponent(saved.id)}/publish`, { method: "POST" });
      state = stateFromQuiz(pub.quiz);
      state.dirty = false;
      toast("Quiz berhasil dipublikasikan. Sekarang Anda dapat membuat sesi dari quiz ini di menu Sesi Quiz.", "success");
      location.hash = "#/quizzes";
    } catch (pubErr) {
      toast(`Draft tersimpan, tetapi publikasi gagal: ${errorMessage(pubErr)}`, "error");
      if (location.hash !== editHash) {
        location.hash = editHash;
      } else {
        mountEditor(root);
      }
    }
  } catch (err) {
    state.saving = false;
    otherButtons.forEach((b) => {
      if (document.contains(b)) b.disabled = b.dataset.wasDisabled === "1";
      delete b.dataset.wasDisabled;
    });
    setButtonLoading(button, false);
    updateStickyInfo(root);
    toast(errorMessage(err), "error");
    if (err instanceof ApiError && err.code === "QUIZ_LOCKED") {
      // The quiz was published/changed elsewhere: re-fetch to show its real state.
      root.innerHTML = loadingHtml("Memuat ulang data quiz...");
      try {
        const fresh = await api(`/api/quizzes/${encodeURIComponent(state.quizId)}`);
        state = stateFromQuiz(fresh.quiz);
        mountEditor(root);
      } catch (reloadErr) {
        root.innerHTML = errorHtml(errorMessage(reloadErr));
      }
    }
  }
}

async function handleQuestionAction(action, button, root) {
  if (!state || state.readOnly) return;

  if (action === "add-question") {
    syncFromDom(root);
    const q = blankQuestion();
    state.questions.push(q);
    markDirty(root);
    renderList(root);
    const promptEl = root.querySelector(`[data-qid="${q.key}"] [data-qprompt]`);
    if (promptEl) {
      promptEl.focus({ preventScroll: true });
      promptEl.scrollIntoView({ behavior: "smooth", block: "center" });
    }
    return;
  }

  const qEl = button.closest("[data-qid]");
  if (!qEl) return;
  const qKey = qEl.dataset.qid;
  const index = state.questions.findIndex((q) => q.key === qKey);
  if (index < 0) return;
  const q = state.questions[index];
  syncFromDom(root);

  if (action === "up" || action === "down") {
    const swapWith = action === "up" ? index - 1 : index + 1;
    if (swapWith < 0 || swapWith >= state.questions.length) return;
    [state.questions[index], state.questions[swapWith]] = [state.questions[swapWith], state.questions[index]];
    markDirty(root);
    renderList(root);
    const moved = root.querySelector(`[data-qid="${q.key}"] [data-qaction="${action}"]`);
    if (moved) {
      moved.focus({ preventScroll: true });
      moved.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    return;
  }

  if (action === "remove") {
    const confirmed = await showConfirm({
      title: `Hapus pertanyaan ${index + 1}?`,
      message: `Pertanyaan ini beserta ${q.options.length} pilihan jawabannya akan dihapus dari quiz. Perubahan baru tersimpan setelah Anda menekan Simpan Draft atau Publikasikan.`,
      confirmText: "Ya, Hapus",
      cancelText: "Batal",
      variant: "danger",
      iconName: "trash",
    });
    if (!confirmed || !state || state.readOnly) return;
    syncFromDom(root);
    const currentIndex = state.questions.findIndex((x) => x.key === qKey);
    if (currentIndex < 0) return;
    state.questions.splice(currentIndex, 1);
    markDirty(root);
    renderList(root);
    return;
  }

  if (action === "add-option") {
    if (q.options.length >= 10) {
      toast("Setiap pertanyaan maksimal memiliki 10 pilihan jawaban.", "warning");
      return;
    }
    const opt = { key: uid("o"), text: "" };
    q.options.push(opt);
    if (!q.correctKey) q.correctKey = opt.key;
    markDirty(root);
    renderList(root);
    const optEl = root.querySelector(`[data-oid="${opt.key}"] [data-opt]`);
    if (optEl) {
      optEl.focus({ preventScroll: true });
      optEl.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    return;
  }

  if (action === "remove-option") {
    if (q.options.length <= 2) {
      toast("Setiap pertanyaan minimal memiliki 2 pilihan jawaban.", "warning");
      return;
    }
    const row = button.closest("[data-oid]");
    const oKey = row?.dataset.oid;
    const oi = q.options.findIndex((o) => o.key === oKey);
    if (oi < 0) return;
    q.options.splice(oi, 1);
    if (q.correctKey === oKey) {
      const replacement = q.options[Math.min(oi, q.options.length - 1)];
      q.correctKey = replacement ? replacement.key : null;
    }
    markDirty(root);
    renderList(root);
  }
}

/* ------------------------------------------------------------------ Events */
function bindEditorEvents(root) {
  root.addEventListener("input", (event) => {
    if (!state || state.readOnly) return;
    const t = event.target;
    if (!t || !t.matches) return;

    if (t.id === "quizTitle") {
      state.title = t.value;
      t.classList.remove("input-error");
      markDirty(root);
      return;
    }
    if (t.id === "quizDescription") {
      state.description = t.value;
      markDirty(root);
      return;
    }
    if (t.id === "quizInstructions") {
      state.instructions = t.value;
      markDirty(root);
      return;
    }

    const qEl = t.closest("[data-qid]");
    if (!qEl) return;
    const q = state.questions.find((x) => x.key === qEl.dataset.qid);
    if (!q) return;

    if (t.matches("[data-qprompt]")) {
      q.prompt = t.value;
      t.classList.remove("input-error");
      markDirty(root);
    } else if (t.matches("[data-qpoints]")) {
      q.points = t.value === "" ? "" : Number(t.value);
      t.classList.remove("input-error");
      updateSummary(root);
      markDirty(root);
    } else if (t.matches("[data-opt]")) {
      const row = t.closest("[data-oid]");
      const o = q.options.find((x) => x.key === row?.dataset.oid);
      if (o) {
        o.text = t.value;
        t.classList.remove("input-error");
        markDirty(root);
      }
    }
  });

  root.addEventListener("change", (event) => {
    const t = event.target;
    if (!state || state.readOnly || !t || !t.matches) return;
    if (!t.matches('input[type="radio"][data-correct]')) return;
    const qEl = t.closest("[data-qid]");
    if (!qEl) return;
    const q = state.questions.find((x) => x.key === qEl.dataset.qid);
    if (!q) return;
    q.correctKey = t.value;
    $$(".option-row", qEl).forEach((row) => row.classList.toggle("selected-option", row.dataset.oid === q.correctKey));
    markDirty(root);
  });

  root.addEventListener("click", (event) => {
    if (!state) return;
    const t = event.target;
    if (!t || !t.closest) return;

    const editorBtn = t.closest("[data-editor-action]");
    if (editorBtn) {
      if (editorBtn.disabled) return;
      persist(editorBtn.dataset.editorAction === "publish", editorBtn, root);
      return;
    }

    const toggleBtn = t.closest("#toggleMetaBtn");
    if (toggleBtn) {
      const panel = $("#quizMetaFields", root);
      if (!panel) return;
      const expanded = toggleBtn.getAttribute("aria-expanded") === "true";
      panel.classList.toggle("hidden", expanded);
      toggleBtn.setAttribute("aria-expanded", String(!expanded));
      toggleBtn.innerHTML = expanded
        ? `${icon("chevron-down")}Tampilkan`
        : `${icon("chevron-down")}Sembunyikan`;
      return;
    }

    const btn = t.closest("[data-qaction]");
    if (btn) {
      if (btn.disabled) return;
      handleQuestionAction(btn.dataset.qaction, btn, root);
    }
  });
}

/* ------------------------------------------------------------------ Entry point */
export async function renderQuizEditor(container, quizId) {
  const root = document.createElement("div");
  container.replaceChildren(root);
  bindEditorEvents(root);

  if (!quizId) {
    state = newEditorState();
    mountEditor(root);
    return;
  }

  root.innerHTML = loadingHtml("Memuat quiz...");
  try {
    const data = await api(`/api/quizzes/${encodeURIComponent(quizId)}`);
    state = stateFromQuiz(data.quiz);
    if (!container.contains(root)) return; // navigated away while loading
    mountEditor(root);
  } catch (err) {
    state = null;
    const notFound = err instanceof ApiError && err.status === 404;
    root.innerHTML = `
      <a class="back-link" href="#/quizzes">${icon("arrow-left")}Kembali ke Daftar Quiz</a>
      ${errorHtml(errorMessage(err), { retry: !notFound })}`;
    bindRetry(root, () => renderQuizEditor(container, quizId));
  }
}
