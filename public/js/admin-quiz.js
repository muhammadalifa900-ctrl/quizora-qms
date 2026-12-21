/* ==========================================================================
   RecliumQuiz — Admin: quiz list view (search, filter, pagination, publish/delete)
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  debounce,
  toast,
  showConfirm,
  setButtonLoading,
  formatDate,
  formatDateTime,
  formatNumber,
  quizStatusBadge,
  loadingHtml,
  errorHtml,
  emptyHtml,
  renderPagination,
  bindRetry,
  buildQuery,
} from "./ui.js";
import { icon } from "./icons.js";

let listState = { page: 1, search: "", status: "" };

function quizCardHtml(quiz) {
  const id = encodeURIComponent(quiz.id);
  const isDraft = quiz.status === "draft";
  const desc = quiz.description?.trim() ? quiz.description : "Belum ada deskripsi untuk quiz ini.";
  const publishedText = quiz.published_at
    ? `Dipublikasikan ${formatDateTime(quiz.published_at)}`
    : "Belum dipublikasikan";

  return `
    <article class="quiz-card" data-quiz-id="${escapeHtml(quiz.id)}">
      <div class="quiz-card-body">
        <div class="quiz-card-top">
          ${quizStatusBadge(quiz.status)}
          <span class="quiz-foot-date">Diperbarui ${escapeHtml(formatDate(quiz.updated_at))}</span>
        </div>
        <h3>${escapeHtml(quiz.title)}</h3>
        <p class="quiz-desc">${escapeHtml(desc)}</p>
        <div class="quiz-meta">
          <span>${icon("list")}${formatNumber(quiz.question_count)} pertanyaan</span>
          <span>${icon("award")}${formatNumber(quiz.total_points)} poin</span>
          <span>${icon("calendar")}Dibuat ${escapeHtml(formatDate(quiz.created_at))}</span>
        </div>
      </div>
      <div class="quiz-card-foot">
        <span class="quiz-foot-date">${escapeHtml(publishedText)}</span>
        <div class="quiz-foot-actions">
          ${
            isDraft
              ? `<a class="btn btn-secondary btn-sm" href="#/quizzes/${id}/edit">${icon("edit")}Edit</a>
                 <button type="button" class="btn btn-success btn-sm" data-action="publish" data-id="${escapeHtml(quiz.id)}" data-title="${escapeHtml(quiz.title)}">${icon("send")}Publikasikan</button>`
              : `<a class="btn btn-secondary btn-sm" href="#/quizzes/${id}/edit">${icon("eye")}Lihat</a>`
          }
          <button type="button" class="btn btn-danger-soft btn-sm" data-action="delete" data-id="${escapeHtml(quiz.id)}" data-title="${escapeHtml(quiz.title)}">${icon("trash")}Hapus</button>
        </div>
      </div>
    </article>`;
}

export async function renderQuizzesView(container) {
  const root = document.createElement("div");
  container.replaceChildren(root);

  root.innerHTML = `
    <div class="view-head">
      <div>
        <h1>Kelola Quiz</h1>
        <p>Buat, sunting, dan publikasikan bank soal. Quiz yang sudah dipublikasikan terkunci dan disalin sebagai snapshot saat sesi dibuat.</p>
      </div>
      <div class="view-actions">
        <a class="btn btn-primary" href="#/quizzes/new">${icon("plus")}Buat Quiz</a>
      </div>
    </div>

    <div class="toolbar" role="search">
      <input class="input search-input" id="quizSearch" type="search" placeholder="Cari judul quiz..." aria-label="Cari judul quiz" maxlength="100" autocomplete="off" />
      <select class="select" id="quizStatusFilter" aria-label="Filter status quiz">
        <option value="">Semua Status</option>
        <option value="draft">Draft</option>
        <option value="published">Dipublikasikan</option>
        <option value="archived">Diarsipkan</option>
      </select>
      <div class="toolbar-spacer"></div>
      <button type="button" class="btn btn-secondary" id="quizRefreshBtn">${icon("refresh")}Muat Ulang</button>
    </div>

    <div id="quizListBody" aria-live="polite"></div>
    <nav class="pagination hidden" id="quizPagination" aria-label="Navigasi halaman daftar quiz"></nav>
  `;

  const searchInput = $("#quizSearch", root);
  const statusSelect = $("#quizStatusFilter", root);
  const body = $("#quizListBody", root);
  const paginationEl = $("#quizPagination", root);
  const refreshBtn = $("#quizRefreshBtn", root);

  searchInput.value = listState.search;
  statusSelect.value = listState.status;

  let reqToken = 0;

  async function load() {
    const token = ++reqToken;
    body.innerHTML = loadingHtml("Memuat daftar quiz...");
    paginationEl.classList.add("hidden");
    try {
      const qs = buildQuery({ page: listState.page, limit: 8, search: listState.search, status: listState.status });
      const data = await api(`/api/quizzes${qs}`);
      if (token !== reqToken) return;
      renderList(data.items || [], data.pagination || {});
    } catch (err) {
      if (token !== reqToken) return;
      body.innerHTML = errorHtml(errorMessage(err));
      bindRetry(body, load);
    }
  }

  function renderList(items, pagination) {
    // If the current page vanished (e.g. after deleting the last item), step back.
    if (items.length === 0 && pagination.total > 0 && listState.page > 1) {
      listState.page -= 1;
      load();
      return;
    }

    if (items.length === 0) {
      const filtered = listState.search || listState.status;
      body.innerHTML = filtered
        ? emptyHtml({
            iconName: "search",
            title: "Quiz tidak ditemukan",
            text: "Tidak ada quiz yang cocok dengan pencarian atau filter status Anda. Coba kata kunci atau filter lain.",
            actionHtml: `<button type="button" class="btn btn-secondary" data-clear-filter>${icon("rotate-ccw")}Reset Filter</button>`,
          })
        : emptyHtml({
            iconName: "book",
            title: "Belum ada quiz",
            text: "Mulai dengan membuat quiz pertama Anda: tambahkan pertanyaan, pilihan jawaban, dan kunci jawaban, lalu publikasikan.",
            actionHtml: `<a class="btn btn-primary" href="#/quizzes/new">${icon("plus")}Buat Quiz Pertama</a>`,
          });
      paginationEl.classList.add("hidden");
      paginationEl.innerHTML = "";
      const clearBtn = $("[data-clear-filter]", body);
      if (clearBtn) {
        clearBtn.addEventListener("click", () => {
          listState.search = "";
          listState.status = "";
          listState.page = 1;
          searchInput.value = "";
          statusSelect.value = "";
          load();
        });
      }
      return;
    }

    body.innerHTML = `<div class="quiz-grid">${items.map(quizCardHtml).join("")}</div>`;
    renderPagination(paginationEl, pagination, (page) => {
      listState.page = page;
      load();
      root.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  }

  /* --- Events (bound to this view root, which is replaced on every visit) --- */
  {
    const onSearch = debounce(() => {
      const value = searchInput.value.trim();
      if (value === listState.search) return;
      listState.search = value;
      listState.page = 1;
      load();
    }, 320);

    searchInput.addEventListener("input", onSearch);
    searchInput.addEventListener("search", () => {
      const value = searchInput.value.trim();
      if (value !== listState.search) {
        listState.search = value;
        listState.page = 1;
        load();
      }
    });

    statusSelect.addEventListener("change", () => {
      listState.status = statusSelect.value;
      listState.page = 1;
      load();
    });

    refreshBtn.addEventListener("click", () => {
      setButtonLoading(refreshBtn, true, "Memuat...");
      load().finally(() => setButtonLoading(refreshBtn, false));
    });

    body.addEventListener("click", async (event) => {
      const button = event.target.closest("button[data-action]");
      if (!button) return;
      const { action, id, title } = button.dataset;

      if (action === "publish") {
        const confirmed = await showConfirm({
          title: "Publikasikan quiz?",
          message: `Quiz "${title}" akan dipublikasikan. Setelah dipublikasikan, isi quiz terkunci dan tidak dapat diubah lagi.`,
          confirmText: "Ya, Publikasikan",
          cancelText: "Batal",
          iconName: "send",
        });
        if (!confirmed) return;
        setButtonLoading(button, true, "Mempublikasikan...");
        try {
          await api(`/api/quizzes/${encodeURIComponent(id)}/publish`, { method: "POST" });
          toast("Quiz berhasil dipublikasikan. Sekarang Anda dapat membuat sesi dari quiz ini.", "success");
          await load();
        } catch (err) {
          toast(errorMessage(err), "error");
          setButtonLoading(button, false);
        }
      } else if (action === "delete") {
        const confirmed = await showConfirm({
          title: "Hapus quiz?",
          message: `Quiz "${title}" beserta seluruh pertanyaan dan pilihan jawabannya akan dihapus permanen. Tindakan ini tidak dapat dibatalkan.`,
          confirmText: "Ya, Hapus",
          cancelText: "Batal",
          variant: "danger",
          iconName: "trash",
        });
        if (!confirmed) return;
        setButtonLoading(button, true, "Menghapus...");
        try {
          await api(`/api/quizzes/${encodeURIComponent(id)}`, { method: "DELETE" });
          toast("Quiz berhasil dihapus.", "success");
          await load();
        } catch (err) {
          toast(errorMessage(err), "error");
          setButtonLoading(button, false);
        }
      }
    });
  }

  await load();
}
