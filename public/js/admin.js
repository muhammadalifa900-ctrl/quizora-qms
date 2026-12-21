/* ==========================================================================
   RecliumQuiz — Admin dashboard shell, router and overview
   ========================================================================== */
import { api, requireAuth, signOut, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  toast,
  showConfirm,
  formatNumber,
  relativeTime,
  initials,
  loadingHtml,
  errorHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";
import { renderQuizzesView } from "./admin-quiz.js";
import { renderQuizEditor, isEditorDirty, clearEditorDirty } from "./admin-editor.js";
import { renderSessionsView, closeSessionDialogs } from "./admin-sessions.js";
import { renderResultsView, renderResultDetailView } from "./admin-results.js";
import { renderSafetyView, cleanupSafetyView } from "./admin-safety.js";
import { renderSecretWordsAdminView, cleanupSecretWordsAdminView } from "./admin-secret-words.js";

/* ------------------------------------------------------------------ State */
let profile = null;
let lastRoute = null;
let handlingRoute = false;
let pendingRoute = false;
let dashboardReqToken = 0;

const VIEW_META = {
  dashboard: { title: "Dasbor", sub: "Ringkasan aktivitas quiz dan peserta", view: "view-dashboard" },
  quizzes: { title: "Kelola Quiz", sub: "Buat, atur, dan publikasikan bank soal", view: "view-quizzes" },
  editor: { title: "Editor Quiz", sub: "Susun pertanyaan, pilihan, dan kunci jawaban", view: "view-editor" },
  sessions: { title: "Sesi Quiz", sub: "Kelola sesi manual dan terjadwal", view: "view-sessions" },
  results: { title: "Hasil Peserta", sub: "Pantau hasil dan rincian jawaban peserta", view: "view-results" },
  resultDetail: { title: "Rincian Hasil", sub: "Rincian jawaban dan skor peserta", view: "view-result-detail" },
  safety: { title: "Safety Peserta", sub: "Check-in dan lokasi sukarela peserta saat kegiatan", view: "view-safety" },
  "secret-words": {
    title: "Secret Words",
    sub: "Grup, kalimat rahasia, anggota, bank huruf, dan hadiah peserta",
    view: "view-secret-words",
  },
};

/* ------------------------------------------------------------------ Router helpers */
function parseHash() {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart, queryPart] = raw.split("?");
  const segments = pathPart.split("/").filter(Boolean).map((s) => decodeURIComponent(s));
  const query = new URLSearchParams(queryPart || "");

  if (!segments.length || segments[0] === "dashboard") {
    return { name: "dashboard", key: "dashboard", query };
  }
  if (segments[0] === "quizzes") {
    if (segments[1] === "new") return { name: "editor", id: null, key: "quizzes/new", query };
    if (segments[1] && segments[2] === "edit") {
      return { name: "editor", id: segments[1], key: `quizzes/${segments[1]}/edit`, query };
    }
    return { name: "quizzes", key: "quizzes", query };
  }
  if (segments[0] === "sessions") return { name: "sessions", key: "sessions", query };
  if (segments[0] === "safety") return { name: "safety", key: "safety", query };
  if (segments[0] === "secret-words") return { name: "secret-words", key: "secret-words", query };
  if (segments[0] === "results") {
    if (segments[1]) return { name: "resultDetail", id: segments[1], key: `results/${segments[1]}`, query };
    return { name: "results", key: "results", query };
  }
  return null;
}

function setActiveNav(routeName) {
  const primary =
    routeName === "editor" ? "quizzes" : routeName === "resultDetail" ? "results" : routeName;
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

function closeSidebar() {
  $("#sidebar").classList.remove("open");
  $("#sidebarOverlay").classList.remove("active");
  $("#menuBtn").setAttribute("aria-expanded", "false");
}

/* ------------------------------------------------------------------ Dashboard view */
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

function activityItem(activity) {
  const name = activity.full_name || activity.email || "Peserta";
  const sessionTitle = activity.session_title || "Sesi quiz";
  let scoreText = "Sedang mengerjakan";
  if (activity.status === "submitted") {
    scoreText = `${formatNumber(activity.score)} / ${formatNumber(activity.max_score)} poin`;
  } else if (activity.status === "expired") {
    scoreText = "Kedaluwarsa";
  }
  const when = activity.submitted_at || activity.started_at;
  return `
    <a class="activity-item activity-link" href="#/results/${encodeURIComponent(activity.id)}">
      <span class="avatar" aria-hidden="true">${escapeHtml(initials(activity.full_name, activity.email))}</span>
      <div class="activity-main">
        <div class="activity-name">${escapeHtml(name)}</div>
        <div class="activity-sub">${escapeHtml(sessionTitle)} &bull; Percobaan ke-${escapeHtml(activity.attempt_number)}</div>
      </div>
      <div class="activity-side">
        <div class="activity-score">${escapeHtml(scoreText)}</div>
        <div class="activity-time">${escapeHtml(relativeTime(when))}</div>
      </div>
    </a>`;
}

function dashboardHtml(stats) {
  const recent = Array.isArray(stats.recent_activity) ? stats.recent_activity : [];
  const avg = Number(stats.average_score_percent) || 0;

  const hint =
    stats.published_quizzes === 0
      ? `<div class="alert alert-info dash-alert" role="note">
           ${icon("info")}
           <div>Belum ada quiz yang dipublikasikan. Mulai dengan membuat quiz, lalu publikasikan agar dapat dijadikan sesi. <a class="link-btn" href="#/quizzes/new">Buat quiz sekarang</a></div>
         </div>`
      : "";

  return `
    <div class="view-head">
      <div>
        <h1>Dasbor</h1>
        <p>Selamat datang, ${escapeHtml(profile.full_name || profile.email)}. Berikut ringkasan aktivitas quiz Anda.</p>
      </div>
      <div class="view-actions">
        <a class="btn btn-secondary" href="#/sessions">${icon("calendar")}Kelola Sesi</a>
        <a class="btn btn-primary" href="#/quizzes/new">${icon("plus")}Buat Quiz Baru</a>
      </div>
    </div>

    ${hint}

    <div class="stats-grid">
      ${statCard({
        label: "Total Quiz",
        value: formatNumber(stats.total_quizzes),
        foot: `${formatNumber(stats.published_quizzes)} dipublikasikan`,
        iconName: "book",
      })}
      ${statCard({
        label: "Sesi Aktif",
        value: formatNumber(stats.active_sessions),
        foot: `${formatNumber(stats.scheduled_sessions)} terjadwal • ${formatNumber(stats.total_sessions)} total sesi`,
        iconName: "calendar",
        tone: "green",
      })}
      ${statCard({
        label: "Total Peserta",
        value: formatNumber(stats.total_participants),
        foot: `${formatNumber(stats.total_attempts)} percobaan tercatat`,
        iconName: "users",
        tone: "blue",
      })}
      ${statCard({
        label: "Rata-rata Skor",
        value: `${escapeHtml(avg.toLocaleString("id-ID", { maximumFractionDigits: 1 }))}%`,
        foot: `Dari ${formatNumber(stats.submitted_attempts)} percobaan selesai`,
        iconName: "trophy",
        tone: "amber",
      })}
    </div>

    <div class="dash-grid">
      <section class="card" aria-labelledby="activityHeading">
        <div class="card-header">
          <h3 id="activityHeading">Aktivitas Terbaru</h3>
          <a class="link-btn" href="#/results">Lihat semua hasil</a>
        </div>
        ${
          recent.length
            ? `<div class="activity-list">${recent.map(activityItem).join("")}</div>`
            : `<div class="empty-state">
                 <span class="empty-icon">${icon("inbox")}</span>
                 <h3>Belum ada aktivitas</h3>
                 <p>Aktivitas peserta akan muncul di sini setelah mereka mulai mengerjakan sesi quiz.</p>
               </div>`
        }
      </section>

      <section class="card" aria-labelledby="quickHeading">
        <div class="card-header">
          <h3 id="quickHeading">Aksi Cepat</h3>
        </div>
        <div class="card-body quick-actions">
          <a class="quick-action" href="#/quizzes/new">
            <span class="qa-icon" aria-hidden="true">${icon("plus")}</span>
            <div><strong>Buat Quiz Baru</strong><span>Susun pertanyaan, pilihan, dan kunci jawaban</span></div>
          </a>
          <a class="quick-action" href="#/sessions">
            <span class="qa-icon" aria-hidden="true">${icon("calendar")}</span>
            <div><strong>Kelola Sesi Quiz</strong><span>Buka sesi manual atau atur sesi terjadwal</span></div>
          </a>
          <a class="quick-action" href="#/results">
            <span class="qa-icon" aria-hidden="true">${icon("chart")}</span>
            <div><strong>Lihat Hasil Peserta</strong><span>Periksa skor dan rincian jawaban peserta</span></div>
          </a>
        </div>
      </section>
    </div>`;
}

async function renderDashboard(container) {
  const token = ++dashboardReqToken;
  container.innerHTML = loadingHtml("Memuat ringkasan dasbor...");
  try {
    const data = await api("/api/dashboard");
    if (token !== dashboardReqToken) return;
    container.innerHTML = dashboardHtml(data.stats || {});
  } catch (err) {
    if (token !== dashboardReqToken) return;
    container.innerHTML = errorHtml(errorMessage(err));
    bindRetry(container, () => renderDashboard(container));
  }
}

/* ------------------------------------------------------------------ Route handling */
async function handleRoute() {
  if (handlingRoute) {
    // A hash change arrived while the previous view was still loading.
    // Remember it and re-run once the current route finishes instead of dropping it.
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

    // Warn before leaving an editor with unsaved changes.
    if (lastRoute && lastRoute.name === "editor" && route.name !== "editor" && isEditorDirty()) {
      if (route.name !== "editor") {
        const leave = await showConfirm({
          title: "Tinggalkan editor?",
          message: "Perubahan pada quiz belum disimpan dan akan hilang jika Anda meninggalkan halaman ini.",
          confirmText: "Tinggalkan",
          cancelText: "Tetap di Editor",
          variant: "danger",
        });
        if (!leave) {
          history.replaceState(null, "", `#/${lastRoute.key}`);
          return;
        }
        clearEditorDirty();
      }
    }

    // Editor -> editor navigation (e.g. from "new" to an existing quiz) also drops unsaved state.
    if (
      lastRoute &&
      lastRoute.name === "editor" &&
      route.name === "editor" &&
      lastRoute.key !== route.key &&
      isEditorDirty()
    ) {
      const leave = await showConfirm({
        title: "Tinggalkan editor?",
        message: "Perubahan pada quiz sebelumnya belum disimpan dan akan hilang.",
        confirmText: "Tinggalkan",
        cancelText: "Tetap di Editor",
        variant: "danger",
      });
      if (!leave) {
        history.replaceState(null, "", `#/${lastRoute.key}`);
        return;
      }
      clearEditorDirty();
    }

    closeSessionDialogs();
    cleanupSafetyView();
    cleanupSecretWordsAdminView();
    const meta = VIEW_META[route.name];
    const container = document.getElementById(meta.view);
    setActiveNav(route.name);
    showView(meta.view);
    updateTopbar(meta);
    closeSidebar();
    if (lastRoute?.key !== route.key) window.scrollTo(0, 0);
    const previous = lastRoute;
    lastRoute = { ...route, hash: `#/${route.key}` };

    switch (route.name) {
      case "dashboard":
        await renderDashboard(container);
        break;
      case "quizzes":
        await renderQuizzesView(container);
        break;
      case "editor":
        await renderQuizEditor(container, route.id);
        break;
      case "sessions":
        await renderSessionsView(container);
        break;
      case "safety":
        await renderSafetyView(container);
        break;
      case "secret-words":
        await renderSecretWordsAdminView(container);
        break;
      case "results":
        await renderResultsView(container, route.query);
        break;
      case "resultDetail":
        await renderResultDetailView(container, route.id, { previous });
        break;
      default:
        break;
    }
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

/* ------------------------------------------------------------------ Shell boot */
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

  // Close the mobile sidebar whenever a navigation link inside it is used.
  sidebar.addEventListener("click", (event) => {
    if (event.target.closest("a[href^='#/']")) closeSidebar();
  });

  $("#logoutBtn").addEventListener("click", async () => {
    const confirmed = await showConfirm({
      title: "Keluar dari akun?",
      message: "Anda perlu masuk kembali untuk mengakses dashboard administrator.",
      confirmText: "Ya, Keluar",
      cancelText: "Batal",
      variant: "danger",
      iconName: "logout",
    });
    if (confirmed) signOut();
  });
}

function fillProfile() {
  const name = profile.full_name || profile.email || "Administrator";
  $("#sideName").textContent = name;
  $("#topName").textContent = name;
  $("#sideAvatar").textContent = initials(profile.full_name, profile.email);
  $("#topAvatar").textContent = initials(profile.full_name, profile.email);
}

(async function init() {
  try {
    profile = await requireAuth("admin");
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
