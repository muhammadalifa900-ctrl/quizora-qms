/* ==========================================================================
   RecliumQuiz — Admin safety overview
   Shows participant safety check-ins and the latest location only while a
   participant's consented share is active. Auto-refreshes every 20 seconds.
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  setButtonLoading,
  formatNumber,
  relativeTime,
  formatDateTime,
  formatTime,
  initials,
  loadingHtml,
  errorHtml,
  emptyHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";

const AUTO_REFRESH_MS = 20_000;

let rootEl = null;
let reqSeq = 0;
let autoTimer = null;
let visibilityHandler = null;
let currentData = null;
let currentFilter = "all";
let currentSearch = "";
let loadInFlight = false;

const FILTERS = [
  { key: "all", label: "Semua" },
  { key: "need_help", label: "Butuh Bantuan" },
  { key: "sharing", label: "Membagikan" },
  { key: "stale", label: "Lokasi Stale" },
  { key: "unknown", label: "Belum Check-in" },
];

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

function safetyStatusBadge(status) {
  if (status === "safe") return `<span class="badge badge-success">${icon("check-circle")}Aman</span>`;
  if (status === "need_help") return '<span class="badge badge-danger"><span class="pulse-dot"></span>Butuh bantuan</span>';
  return '<span class="badge badge-neutral">Belum check-in</span>';
}

function shareBadge(item) {
  if (item.share_active) return '<span class="badge badge-success"><span class="pulse-dot"></span>Membagikan</span>';
  if (item.share_state === "expired") return `<span class="badge badge-warning">${icon("clock")}Kedaluwarsa</span>`;
  if (item.share_state === "stopped") return '<span class="badge badge-neutral">Dihentikan</span>';
  return '<span class="badge badge-neutral">Tidak membagikan</span>';
}

function mapsUrl(lat, lng) {
  return `https://www.google.com/maps?q=${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`;
}

function checkinCellHtml(item) {
  const parts = [safetyStatusBadge(item.safety_status)];
  if (item.status_updated_at) {
    parts.push(`<div class="cell-sub">${escapeHtml(relativeTime(item.status_updated_at))}</div>`);
  }
  if (item.status_note) {
    parts.push(`<div class="safety-note">${escapeHtml(item.status_note)}</div>`);
  }
  return parts.join("");
}

function locationCellHtml(item) {
  if (!item.share_active) {
    if (item.share_state === "stopped" || item.share_state === "expired") {
      return `<span class="muted">—</span><div class="cell-sub">Koordinat sudah dihapus</div>`;
    }
    return '<span class="muted">—</span>';
  }
  if (item.last_lat === null || item.last_lng === null) {
    return `<span class="muted">Menunggu lokasi...</span>${
      item.location_stale ? '<div class="cell-sub"><span class="badge badge-warning">Stale</span></div>' : ""
    }`;
  }
  const ageText = item.location_updated_at ? relativeTime(item.location_updated_at) : "-";
  const accText = item.accuracy_m !== null && item.accuracy_m !== undefined ? `±${formatNumber(Math.round(Number(item.accuracy_m)))} m` : "—";
  return `
    <div class="safety-location">
      <div class="safety-coords">${escapeHtml(Number(item.last_lat).toFixed(6))}, ${escapeHtml(Number(item.last_lng).toFixed(6))}</div>
      <div class="cell-sub">Akurasi ${escapeHtml(accText)} &bull; ${escapeHtml(ageText)}</div>
      <div class="safety-location-actions">
        ${item.location_stale ? '<span class="badge badge-warning">Stale &gt; 5 mnt</span>' : ""}
        <a class="btn btn-secondary btn-sm" href="${escapeHtml(mapsUrl(item.last_lat, item.last_lng))}" target="_blank" rel="noopener noreferrer">${icon(
          "external-link"
        )}Buka Peta</a>
      </div>
    </div>`;
}

function shareCellHtml(item) {
  const parts = [shareBadge(item)];
  if (item.share_active && item.share_expires_at) {
    parts.push(`<div class="cell-sub">s.d. ${escapeHtml(formatDateTime(item.share_expires_at))}</div>`);
  } else if (item.share_stopped_at) {
    parts.push(`<div class="cell-sub">${escapeHtml(relativeTime(item.share_stopped_at))}</div>`);
  }
  return parts.join("");
}

function tableHtml(items) {
  const rows = items
    .map((item) => {
      const name = item.full_name || item.email || "Peserta";
      const rowClass =
        item.safety_status === "need_help" ? "safety-row-alert" : item.share_active && item.location_stale ? "safety-row-stale" : "";
      return `
        <tr class="${rowClass}">
          <td>
            <div class="safety-person">
              <span class="avatar" aria-hidden="true">${escapeHtml(initials(item.full_name, item.email))}</span>
              <div>
                <div class="cell-main">${escapeHtml(name)}</div>
                <div class="cell-sub">${escapeHtml(item.email || "")}</div>
              </div>
            </div>
          </td>
          <td>${item.group_label ? escapeHtml(item.group_label) : '<span class="muted">—</span>'}</td>
          <td>${checkinCellHtml(item)}</td>
          <td>${shareCellHtml(item)}</td>
          <td>${locationCellHtml(item)}</td>
        </tr>`;
    })
    .join("");
  return `
    <div class="table-wrap safety-table-wrap">
      <table class="data-table safety-table">
        <thead>
          <tr>
            <th>Peserta</th>
            <th>Bus / Kelompok</th>
            <th>Check-in</th>
            <th>Berbagi Lokasi</th>
            <th>Lokasi Terakhir</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function filteredItems() {
  const items = currentData?.items || [];
  const q = currentSearch.trim().toLowerCase();
  return items.filter((item) => {
    if (currentFilter === "need_help" && item.safety_status !== "need_help") return false;
    if (currentFilter === "sharing" && !item.share_active) return false;
    if (currentFilter === "stale" && !(item.share_active && item.location_stale)) return false;
    if (currentFilter === "unknown" && item.safety_status !== "unknown") return false;
    if (!q) return true;
    return [item.full_name, item.email, item.group_label].some((value) => String(value || "").toLowerCase().includes(q));
  });
}

function renderSummary() {
  const root = rootEl;
  if (!root || !currentData) return;
  const s = currentData.summary || {};
  const summaryEl = root.querySelector("#safetySummary");
  const bannerEl = root.querySelector("#safetyBanner");
  if (summaryEl) {
    const total = Number(s.total_participants) || 0;
    const sharing = Number(s.sharing_now) || 0;
    const stale = Number(s.location_stale) || 0;
    const needHelp = Number(s.need_help) || 0;
    const safe = Number(s.safe) || 0;
    const unknown = Number(s.not_checked_in) || 0;
    summaryEl.innerHTML = `
      ${statCard({
        label: "Peserta Terdaftar",
        value: formatNumber(total),
        foot: `${formatNumber(unknown)} belum check-in`,
        iconName: "users",
        tone: "blue",
      })}
      ${statCard({
        label: "Membagikan Lokasi",
        value: formatNumber(sharing),
        foot: `${formatNumber(stale)} lokasi stale (> 5 menit)`,
        iconName: "map-pin",
        tone: "green",
      })}
      ${statCard({
        label: "Butuh Bantuan",
        value: formatNumber(needHelp),
        foot: needHelp ? "Segera hubungi peserta terkait" : "Tidak ada permintaan bantuan",
        iconName: "alert-triangle",
        tone: needHelp ? "red" : "",
      })}
      ${statCard({
        label: "Check-in Aman",
        value: formatNumber(safe),
        foot: `${formatNumber(unknown)} peserta belum check-in`,
        iconName: "shield",
        tone: "amber",
      })}`;
  }
  if (bannerEl) {
    const needHelp = Number(s.need_help) || 0;
    const stale = Number(s.location_stale) || 0;
    if (needHelp > 0) {
      bannerEl.innerHTML = `<div class="alert alert-danger safety-banner" role="alert">${icon("alert-triangle")}<div><strong>${formatNumber(
        needHelp
      )} peserta meminta bantuan.</strong> Periksa baris berstatus &ldquo;Butuh bantuan&rdquo; di bawah dan hubungi peserta sesuai kondisi di lapangan.</div></div>`;
    } else if (stale > 0) {
      bannerEl.innerHTML = `<div class="alert alert-warning safety-banner" role="status">${icon("clock")}<div><strong>${formatNumber(
        stale
      )} peserta</strong> membagikan lokasi tetapi belum memperbarui lebih dari 5 menit (stale). Ingat: web berhenti memperbarui saat layar dikunci/browser ditutup.</div></div>`;
    } else {
      bannerEl.innerHTML = `<div class="alert alert-info safety-banner" role="status">${icon("shield")}<div>Tidak ada permintaan bantuan saat ini. Lokasi hanya tampil untuk peserta yang memberikan persetujuan dan sedang membagikan lokasi.</div></div>`;
    }
  }
}

function renderFilters() {
  const root = rootEl;
  if (!root) return;
  $$("[data-safety-filter]", root).forEach((btn) => {
    const active = btn.dataset.safetyFilter === currentFilter;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  });
}

function renderTable() {
  const root = rootEl;
  if (!root) return;
  const body = root.querySelector("#safetyTableBody");
  if (!body) return;
  const allItems = currentData?.items || [];
  if (!allItems.length) {
    body.innerHTML = emptyHtml({
      iconName: "shield",
      title: "Belum ada peserta",
      text: "Peserta yang mendaftar akan muncul di sini. Bagikan halaman Safety Check-in kepada peserta sebelum kegiatan dimulai.",
    });
    return;
  }
  const items = filteredItems();
  if (!items.length) {
    body.innerHTML = emptyHtml({
      iconName: "search",
      title: "Tidak ada peserta yang cocok",
      text: "Ubah filter atau kata pencarian untuk melihat peserta lain.",
    });
    return;
  }
  body.innerHTML = tableHtml(items);
}

function renderUpdated() {
  const root = rootEl;
  if (!root) return;
  const el = root.querySelector("#safetyUpdated");
  if (el) {
    el.textContent = `Terakhir dimuat ${formatTime(new Date(), { seconds: true })} • pembaruan otomatis tiap 20 detik`;
  }
}

async function load({ silent = false } = {}) {
  const root = rootEl;
  if (!root) return;
  if (loadInFlight && silent) return;
  loadInFlight = true;
  const myReq = ++reqSeq;
  const myRoot = root;
  const body = root.querySelector("#safetyTableBody");
  if (!silent && body) body.innerHTML = loadingHtml("Memuat data safety peserta...");
  try {
    const data = await api("/api/safety/overview");
    if (myReq !== reqSeq || rootEl !== myRoot) return;
    currentData = data;
    renderSummary();
    renderFilters();
    renderTable();
    renderUpdated();
  } catch (err) {
    if (myReq !== reqSeq || rootEl !== myRoot) return;
    if (!currentData) {
      if (body) {
        body.innerHTML = errorHtml(errorMessage(err));
        bindRetry(body, () => load({}));
      }
    } else if (!silent) {
      body.innerHTML = errorHtml(errorMessage(err));
      bindRetry(body, () => load({}));
    } else {
      const el = root.querySelector("#safetyUpdated");
      if (el) el.textContent = `Gagal memperbarui (${errorMessage(err)}). Mencoba lagi otomatis...`;
    }
  } finally {
    if (myReq === reqSeq) loadInFlight = false;
  }
}

function shellHtml() {
  return `
    <div class="view-head">
      <div>
        <h1>Safety Peserta</h1>
        <p>Pantau check-in dan lokasi yang dibagikan peserta secara sukarela saat kegiatan. Data lokasi hanya tampil selama berbagi aktif.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" data-safety-refresh>${icon("refresh")}Muat Ulang</button>
      </div>
    </div>
    <div id="safetyBanner" aria-live="polite"></div>
    <div id="safetySummary" class="stats-grid"></div>
    <section class="card safety-admin-card" aria-labelledby="safetyRosterHeading">
      <div class="card-header safety-admin-toolbar">
        <h2 id="safetyRosterHeading" class="sr-only">Daftar peserta safety</h2>
        <div class="safety-filter-row" role="group" aria-label="Filter peserta">
          ${FILTERS.map(
            (f) =>
              `<button type="button" class="safety-filter-btn${f.key === currentFilter ? " active" : ""}" data-safety-filter="${escapeHtml(
                f.key
              )}" aria-pressed="${f.key === currentFilter ? "true" : "false"}">${escapeHtml(f.label)}</button>`
          ).join("")}
        </div>
        <div class="safety-search">
          <label class="sr-only" for="safetySearch">Cari peserta</label>
          <input class="input input-sm" id="safetySearch" type="search" maxlength="80" autocomplete="off" placeholder="Cari nama, email, kelompok..." value="${escapeHtml(
            currentSearch
          )}" />
        </div>
      </div>
      <div id="safetyTableBody" aria-live="polite"></div>
      <div class="safety-admin-foot">
        <span id="safetyUpdated" class="hint"></span>
        <span class="hint">Koordinat dihapus otomatis saat peserta berhenti atau waktu berbagi habis. Data safety dihapus setelah 24 jam. Web tidak dapat melacak HP yang dikunci, dimatikan, atau hilang.</span>
      </div>
    </section>`;
}

function bindEvents(root) {
  root.onclick = (event) => {
    const target = event.target;
    if (!target || !target.closest) return;

    const refreshBtn = target.closest("[data-safety-refresh]");
    if (refreshBtn) {
      setButtonLoading(refreshBtn, true, "Memuat...");
      load({}).finally(() => {
        if (root.isConnected) setButtonLoading(refreshBtn, false);
      });
      return;
    }

    const filterBtn = target.closest("[data-safety-filter]");
    if (filterBtn) {
      currentFilter = filterBtn.dataset.safetyFilter || "all";
      renderFilters();
      renderTable();
    }
  };

  root.oninput = (event) => {
    if (event.target?.id === "safetySearch") {
      currentSearch = event.target.value || "";
      renderTable();
    }
  };
}

/* ------------------------------------------------------------------ Public API */
export async function renderSafetyView(container) {
  cleanupSafetyView();
  rootEl = container;
  currentData = null;
  loadInFlight = false;
  container.innerHTML = shellHtml();
  bindEvents(container);
  await load({});

  visibilityHandler = () => {
    if (document.visibilityState === "visible" && rootEl && currentData) load({ silent: true });
  };
  document.addEventListener("visibilitychange", visibilityHandler);
  autoTimer = setInterval(() => {
    if (!document.hidden && rootEl && currentData) load({ silent: true });
  }, AUTO_REFRESH_MS);
}

export function cleanupSafetyView() {
  reqSeq += 1;
  loadInFlight = false;
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (visibilityHandler) {
    document.removeEventListener("visibilitychange", visibilityHandler);
    visibilityHandler = null;
  }
  if (rootEl) {
    rootEl.onclick = null;
    rootEl.oninput = null;
  }
  rootEl = null;
  currentData = null;
}
