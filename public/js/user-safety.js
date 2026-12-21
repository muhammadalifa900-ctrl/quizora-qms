/* ==========================================================================
   RecliumQuiz — Participant safety check-in & opt-in location sharing
   Consent-first: geolocation is requested only after the participant checks
   the consent statement and presses "Bagikan Lokasi Saya". Sharing stops
   immediately when the participant stops it, when it expires, or when the
   page is closed (the server clears location on stop/expiry and after 24h).
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  $,
  $$,
  escapeHtml,
  toast,
  showConfirm,
  setButtonLoading,
  formatNumber,
  formatDateTime,
  formatCountdown,
  loadingHtml,
  errorHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";

const SHARE_PING_INTERVAL_MS = 30_000;
const GROUP_STORAGE_KEY = "qms_safety_group";

let activeContainer = null;
let renderSeq = 0;
let reqSeq = 0;
let uiTickTimer = null;
let expiryRefreshArmed = false;
let cachedState = null;
let safetyServerOffset = 0;

// Tracker survives SPA hash navigation within the participant dashboard so
// location keeps updating while the participant browses other tabs.
let trackerActive = false;
let trackerExpiresAt = null;
let trackerPingTimer = null;
let pingInFlight = false;
let lastPingStartedAt = 0;
let trackerLastPingError = "";
let visibilityHandlerBound = false;

function safetyNow() {
  return Date.now() + safetyServerOffset;
}

function geoAvailable() {
  return typeof navigator !== "undefined" && Boolean(navigator.geolocation) && window.isSecureContext !== false;
}

function geoErrorMessage(code) {
  if (code === 1) {
    return "Izin lokasi ditolak. Aktifkan izin lokasi untuk situs ini di pengaturan browser, atau gunakan check-in manual tanpa lokasi.";
  }
  if (code === 2) {
    return "Lokasi tidak tersedia saat ini. Pastikan GPS/Layanan Lokasi aktif dan coba lagi di area terbuka.";
  }
  if (code === 3) {
    return "Permintaan lokasi terlalu lama. Coba lagi, atau tetap check-in manual tanpa lokasi.";
  }
  return "Browser ini tidak mendukung akses lokasi. Anda tetap bisa check-in manual tanpa lokasi.";
}

function requestPosition() {
  return new Promise((resolve, reject) => {
    if (!geoAvailable()) {
      const err = new Error("geolocation unavailable");
      err.geo = true;
      err.geoCode = 0;
      reject(err);
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        resolve({
          latitude: position.coords.latitude,
          longitude: position.coords.longitude,
          accuracy: Math.max(0, Math.round(Number(position.coords.accuracy) || 0)),
        });
      },
      (positionError) => {
        const err = new Error("geolocation failed");
        err.geo = true;
        err.geoCode = Number(positionError?.code) || 0;
        reject(err);
      },
      { enableHighAccuracy: true, timeout: 20_000, maximumAge: 10_000 }
    );
  });
}

function savedGroup() {
  try {
    return localStorage.getItem(GROUP_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveGroup(value) {
  try {
    if (value) localStorage.setItem(GROUP_STORAGE_KEY, value);
  } catch {
    /* storage may be unavailable */
  }
}

function shareStateBadge(share) {
  if (share.active) {
    return '<span class="badge badge-success"><span class="pulse-dot"></span>Berbagi aktif</span>';
  }
  if (share.last_state === "expired") {
    return `<span class="badge badge-warning">${icon("clock")}Kedaluwarsa</span>`;
  }
  if (share.last_state === "stopped") {
    return '<span class="badge badge-neutral">Dihentikan</span>';
  }
  return '<span class="badge badge-neutral">Tidak aktif</span>';
}

function safetyStatusBadge(status) {
  if (status === "safe") return `<span class="badge badge-success">${icon("check-circle")}Aman</span>`;
  if (status === "need_help") return '<span class="badge badge-danger"><span class="pulse-dot"></span>Butuh bantuan</span>';
  return '<span class="badge badge-neutral">Belum check-in</span>';
}

/* ------------------------------------------------------------------ HTML */
function activeShareHtml(share) {
  const expiresMs = new Date(share.expires_at).getTime();
  const remaining = expiresMs - safetyNow();
  return `
    <div class="safety-active-panel">
      <div class="safety-active-head">
        <span class="safety-live-dot" aria-hidden="true"></span>
        <div>
          <strong>Lokasi Anda sedang dibagikan ke panitia safety</strong>
          <p class="muted">Hanya panitia safety yang dapat melihat. Lokasi diperbarui otomatis sekitar tiap 30 detik selama halaman RecliumQuiz terbuka.</p>
        </div>
      </div>
      <div class="meta-grid safety-meta">
        <div class="meta-box">
          <div class="meta-label">Berakhir dalam</div>
          <div class="meta-value"><strong data-share-countdown="${escapeHtml(share.expires_at)}">${escapeHtml(
            formatCountdown(remaining)
          )}</strong></div>
        </div>
        <div class="meta-box">
          <div class="meta-label">Bus / Kelompok</div>
          <div class="meta-value">${escapeHtml(share.group_label || "—")}</div>
        </div>
        <div class="meta-box">
          <div class="meta-label">Terakhir diperbarui</div>
          <div class="meta-value" data-last-ping>${escapeHtml(
            share.location_updated_at ? formatDateTime(share.location_updated_at) : "Menunggu lokasi..."
          )}</div>
        </div>
        <div class="meta-box">
          <div class="meta-label">Akurasi</div>
          <div class="meta-value" data-last-accuracy>${
            share.accuracy_m !== null && share.accuracy_m !== undefined
              ? `±${escapeHtml(formatNumber(Math.round(Number(share.accuracy_m))))} m`
              : "—"
          }</div>
        </div>
      </div>
      <div id="safetyTrackerMsg" aria-live="polite"></div>
      <div class="safety-actions">
        <button class="btn btn-danger-soft" type="button" data-safety-stop>${icon("x-circle")}Hentikan Berbagi Lokasi</button>
      </div>
      <p class="hint">Menutup browser, mengunci layar, atau membuka halaman kuis terpisah dapat menghentikan pembaruan lokasi. Berbagi berakhir otomatis setelah durasi habis, dan koordinat langsung dihapus saat berhenti atau kedaluwarsa.</p>
    </div>`;
}

function inactiveShareHtml(share, groupValue) {
  const notice =
    share.last_state === "stopped"
      ? `<div class="alert alert-info" role="note">${icon("info")}<div>Berbagi lokasi sebelumnya telah dihentikan dan koordinat Anda sudah dihapus. Anda dapat memulai lagi kapan saja.</div></div>`
      : share.last_state === "expired"
        ? `<div class="alert alert-info" role="note">${icon("info")}<div>Berbagi lokasi sebelumnya telah kedaluwarsa dan koordinat Anda sudah dihapus. Anda dapat memulai lagi kapan saja.</div></div>`
        : "";
  const supported = geoAvailable();
  return `
    <form id="safetyShareForm" class="safety-form" novalidate>
      <div id="safetyShareError" class="alert alert-danger hidden" role="alert"></div>
      ${notice}
      <p class="safety-lead">Fitur ini <strong>mati secara default</strong>. Aktifkan hanya jika Anda bersedia dan memahami batasannya.</p>
      <div class="form-grid">
        <div class="field">
          <label for="safetyGroup">Bus / Kelompok <span class="optional">(opsional)</span></label>
          <input class="input" id="safetyGroup" name="group_label" type="text" maxlength="80" autocomplete="off" placeholder="cth: Bus 2 / Kelompok 5" value="${escapeHtml(
            groupValue
          )}" />
          <span class="hint">Membantu panitia mencocokkan Anda dengan rombongan.</span>
        </div>
        <div class="field">
          <label for="safetyDuration">Durasi Berbagi</label>
          <select class="select" id="safetyDuration" name="duration_minutes">
            <option value="30">30 menit</option>
            <option value="60" selected>1 jam</option>
            <option value="120">2 jam</option>
            <option value="240">4 jam</option>
            <option value="480">8 jam</option>
          </select>
          <span class="hint">Berakhir otomatis; maksimal 8 jam.</span>
        </div>
      </div>
      <label class="safety-consent" for="safetyConsent">
        <input type="checkbox" id="safetyConsent" name="consent" value="yes" />
        <span>
          <strong>Saya setuju</strong> lokasi saya dibagikan kepada panitia safety RecliumQuiz selama durasi yang saya pilih, hanya untuk membantu pencarian peserta yang tertinggal atau kehilangan HP.
          <span class="safety-consent-note">Saya dapat berhenti kapan saja. Saya paham berbagi berhenti saat halaman ditutup atau layar dikunci, dan tidak dapat melacak HP yang hilang atau mati.</span>
        </span>
      </label>
      ${
        supported
          ? ""
          : `<div class="alert alert-warning" role="note">${icon("alert-triangle")}<div>Akses lokasi tidak tersedia di browser/koneksi ini. Anda tetap dapat menggunakan check-in manual tanpa mengirim lokasi.</div></div>`
      }
      <div class="safety-actions">
        <button type="submit" class="btn btn-primary" id="safetyStartBtn" disabled>${icon("navigation")}Bagikan Lokasi Saya</button>
      </div>
    </form>`;
}

function checkinBodyHtml(data) {
  const status = data.safety_status || "unknown";
  const updatedAt = data.status_updated_at;
  let currentHtml = "";
  if (status === "need_help") {
    currentHtml = `
      <div class="alert alert-danger" role="status">
        ${icon("alert-triangle")}
        <div>
          <strong>Panitia melihat Anda membutuhkan bantuan.</strong>
          ${data.status_note ? ` Catatan: &ldquo;${escapeHtml(data.status_note)}&rdquo;` : ""}
          ${updatedAt ? `<br />Dikirim ${escapeHtml(formatDateTime(updatedAt))}.` : ""}
          <br />Jika dalam bahaya, hubungi panitia atau nomor darurat setempat.
        </div>
      </div>`;
  } else if (status === "safe") {
    currentHtml = `<p class="hint safety-last-checkin">${icon("check-circle")} Check-in aman terakhir: ${escapeHtml(
      formatDateTime(updatedAt)
    )}${data.status_note ? ` • Catatan: ${escapeHtml(data.status_note)}` : ""}</p>`;
  } else {
    currentHtml = `<p class="hint safety-last-checkin">${icon("info")} Anda belum check-in. Tekan salah satu tombol di bawah untuk memberi kabar.</p>`;
  }

  return `
    <div class="safety-checkin-current">
      <div class="safety-status-line">
        <span class="muted">Status Anda saat ini</span>
        ${safetyStatusBadge(status)}
      </div>
      ${currentHtml}
    </div>
    <div class="field">
      <label for="safetyNote">Catatan <span class="optional">(opsional)</span></label>
      <input class="input" id="safetyNote" type="text" maxlength="300" autocomplete="off" placeholder="cth: Di gerbang belakang, HP lowbat" />
      <span class="hint">Maksimal 300 karakter. Jangan menulis data sensitif seperti NIK atau nomor kartu.</span>
    </div>
    <div class="safety-actions safety-actions-split">
      <button type="button" class="btn btn-success" data-checkin="safe">${icon("check-circle")}Saya Aman</button>
      <button type="button" class="btn btn-danger" data-checkin="need_help">${icon("alert-triangle")}Butuh Bantuan</button>
    </div>
    <p class="hint safety-checkin-note">${icon("info")} Tombol check-in <strong>tidak mengirim lokasi baru</strong>. Panitia hanya melihat lokasi jika Anda sedang membagikan lokasi di kartu Berbagi Lokasi.</p>`;
}

function safetyGuideHtml() {
  return `
    <section class="card safety-guide-card" aria-labelledby="safetyGuideHeading">
      <div class="card-header">
        <h3 id="safetyGuideHeading">${icon("message-circle")} Alternatif andalan: Live Location WhatsApp</h3>
      </div>
      <div class="card-body">
        <p>Web tidak dapat melacak HP saat layar dikunci, browser ditutup, atau HP hilang. Untuk perlindungan selama perjalanan, bagikan live location di grup panitia:</p>
        <ol class="safety-steps">
          <li>Buka chat/grup panitia di WhatsApp, ketuk ikon lampiran, lalu pilih <strong>Location</strong> &rarr; <strong>Share live location</strong>.</li>
          <li>Pilih durasi (mis. 1 jam atau 8 jam) lalu kirim. Anda dapat memperbarui atau menghentikannya kapan saja dari chat.</li>
          <li>Jika HP hilang, segera hubungi panitia dan gunakan Google <strong>Find My Device</strong> (Android) atau Apple <strong>Find My</strong> (iPhone) dari perangkat lain.</li>
        </ol>
        <p class="hint">Lokasi yang dibagikan lewat WhatsApp diatur oleh WhatsApp, bukan RecliumQuiz. Fitur ini tidak dipakai untuk menilai atau menghukum peserta.</p>
      </div>
    </section>`;
}

function safetyViewHtml(data, notice = "") {
  const share = data.share || { active: false, last_state: "none", group_label: "" };
  const groupValue = share.group_label || data.group_label || savedGroup();
  return `
    <div class="view-head">
      <div>
        <h1>Safety Check-in</h1>
        <p>Bagikan lokasi secara sukarela dan beri kabar ke panitia saat kegiatan outing. Default mati, hanya aktif dengan persetujuan Anda.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" data-safety-refresh>${icon("refresh")}Muat Ulang</button>
      </div>
    </div>

    ${
      notice
        ? `<div class="alert alert-info safety-notice" role="status">${icon("info")}<div>${escapeHtml(notice)}</div></div>`
        : ""
    }

    <div class="safety-grid">
      <section class="card safety-card" aria-labelledby="safetyShareHeading">
        <div class="card-header">
          <h3 id="safetyShareHeading">${icon("map-pin")} Berbagi Lokasi <span class="optional">(opsional)</span></h3>
          ${shareStateBadge(share)}
        </div>
        <div class="card-body">
          ${share.active ? activeShareHtml(share) : inactiveShareHtml(share, groupValue)}
        </div>
      </section>

      <section class="card safety-card" aria-labelledby="safetyCheckinHeading">
        <div class="card-header">
          <h3 id="safetyCheckinHeading">${icon("shield")} Check-in &amp; Minta Bantuan</h3>
          ${safetyStatusBadge(data.safety_status || "unknown")}
        </div>
        <div class="card-body">
          ${checkinBodyHtml(data)}
        </div>
      </section>
    </div>

    ${safetyGuideHtml()}`;
}

/* ------------------------------------------------------------------ Tracker */
function clearPingTimer() {
  if (trackerPingTimer) {
    clearInterval(trackerPingTimer);
    trackerPingTimer = null;
  }
}

function stopTracker() {
  clearPingTimer();
  trackerActive = false;
  trackerExpiresAt = null;
  trackerLastPingError = "";
  pingInFlight = false;
}

function updateTrackerMessage() {
  if (!activeContainer) return;
  const el = activeContainer.querySelector("#safetyTrackerMsg");
  if (!el) return;
  if (trackerLastPingError) {
    el.innerHTML = `<div class="alert alert-warning" role="status">${icon("alert-triangle")}<div>${escapeHtml(
      trackerLastPingError
    )}</div></div>`;
  } else {
    el.innerHTML = "";
  }
}

function updateLiveLocationUi(data) {
  if (!activeContainer) return;
  const lastPing = activeContainer.querySelector("[data-last-ping]");
  if (lastPing && data?.location_updated_at) lastPing.textContent = formatDateTime(data.location_updated_at);
  const accuracy = activeContainer.querySelector("[data-last-accuracy]");
  if (accuracy && data?.accuracy_m !== undefined && data?.accuracy_m !== null) {
    accuracy.textContent = `±${formatNumber(Math.round(Number(data.accuracy_m)))} m`;
  }
}

async function pingLocationNow() {
  if (!trackerActive || pingInFlight) return;
  if (trackerExpiresAt && new Date(trackerExpiresAt).getTime() <= safetyNow()) {
    stopTracker();
    if (activeContainer) loadStatus({ silent: true, notice: "Waktu berbagi lokasi telah berakhir dan koordinat Anda sudah dihapus." });
    return;
  }
  if (document.hidden) return;

  pingInFlight = true;
  lastPingStartedAt = Date.now();
  try {
    const location = await requestPosition();
    if (!trackerActive) return;
    const data = await api("/api/safety/share/location", { method: "POST", body: location, keepalive: true });
    trackerLastPingError = "";
    updateTrackerMessage();
    if (data?.location_updated_at) {
      updateLiveLocationUi({
        location_updated_at: data.location_updated_at,
        accuracy_m: location.accuracy,
      });
    }
  } catch (err) {
    if (err?.code === "SHARE_NOT_ACTIVE" || err?.status === 409) {
      stopTracker();
      if (activeContainer) {
        loadStatus({ silent: true, notice: "Berbagi lokasi telah berakhir dan koordinat Anda sudah dihapus." });
      }
      return;
    }
    trackerLastPingError = err?.geo ? geoErrorMessage(err.geoCode) : errorMessage(err);
    updateTrackerMessage();
  } finally {
    pingInFlight = false;
  }
}

function bindVisibilityHandler() {
  if (visibilityHandlerBound) return;
  visibilityHandlerBound = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && trackerActive) {
      const sinceLast = Date.now() - lastPingStartedAt;
      if (sinceLast >= SHARE_PING_INTERVAL_MS - 5_000) pingLocationNow();
    }
  });
}

function startTracker(expiresAt) {
  if (!expiresAt || new Date(expiresAt).getTime() <= safetyNow()) {
    stopTracker();
    return;
  }
  trackerActive = true;
  trackerExpiresAt = expiresAt;
  trackerLastPingError = "";
  clearPingTimer();
  trackerPingTimer = setInterval(() => {
    pingLocationNow();
  }, SHARE_PING_INTERVAL_MS);
  bindVisibilityHandler();
}

/* ------------------------------------------------------------------ Actions */
function showFormError(container, message) {
  const box = container.querySelector("#safetyShareError");
  if (!box) {
    toast(message, "error");
    return;
  }
  box.textContent = message;
  box.classList.remove("hidden");
}

async function startShare(container) {
  const consent = container.querySelector("#safetyConsent");
  const durationEl = container.querySelector("#safetyDuration");
  const groupEl = container.querySelector("#safetyGroup");
  const startBtn = container.querySelector("#safetyStartBtn");
  const errorBox = container.querySelector("#safetyShareError");

  if (!consent?.checked) {
    showFormError(container, "Centang pernyataan persetujuan terlebih dahulu sebelum membagikan lokasi.");
    consent?.focus();
    return;
  }
  if (!geoAvailable()) {
    showFormError(container, geoErrorMessage(0));
    return;
  }
  const group = (groupEl?.value || "").trim();
  if (group.length > 80) {
    showFormError(container, "Bus/kelompok maksimal 80 karakter.");
    groupEl?.focus();
    return;
  }
  const duration = Number(durationEl?.value) || 60;
  if (!Number.isFinite(duration) || duration < 15 || duration > 480) {
    showFormError(container, "Durasi berbagi tidak valid.");
    return;
  }

  if (errorBox) errorBox.classList.add("hidden");
  setButtonLoading(startBtn, true, "Mengambil lokasi...");
  try {
    const location = await requestPosition();
    setButtonLoading(startBtn, true, "Mengirim ke panitia...");
    await api("/api/safety/share/start", {
      method: "POST",
      body: {
        consent: true,
        duration_minutes: duration,
        group_label: group,
        latitude: location.latitude,
        longitude: location.longitude,
        accuracy: location.accuracy,
      },
    });
    saveGroup(group);
    toast("Lokasi mulai dibagikan ke panitia safety.", "success");
    await loadStatus({
      silent: true,
      notice: "Berbagi lokasi aktif. Biarkan halaman RecliumQuiz tetap terbuka agar lokasi terus diperbarui.",
    });
  } catch (err) {
    setButtonLoading(startBtn, false);
    if (err?.geo) {
      showFormError(container, geoErrorMessage(err.geoCode));
    } else if (err?.code === "SHARE_ACTIVE") {
      toast(err.message || "Berbagi lokasi sudah aktif.", "info");
      await loadStatus({ silent: true });
    } else {
      showFormError(container, errorMessage(err));
    }
  }
}

async function stopShare(container) {
  const confirmed = await showConfirm({
    title: "Hentikan berbagi lokasi?",
    message:
      "Panitia tidak lagi dapat melihat lokasi Anda dan koordinat Anda langsung dihapus. Status check-in aman/bantuan tetap tersimpan.",
    confirmText: "Ya, Hentikan",
    cancelText: "Batal",
    variant: "danger",
    iconName: "map-pin",
  });
  if (!confirmed) return;

  const stopBtn = container.querySelector("[data-safety-stop]");
  setButtonLoading(stopBtn, true, "Menghentikan...");
  try {
    await api("/api/safety/share/stop", { method: "POST", body: {} });
    stopTracker();
    toast("Berbagi lokasi dihentikan. Koordinat Anda telah dihapus.", "success");
    await loadStatus({
      silent: true,
      notice: "Berbagi lokasi telah dihentikan. Koordinat Anda sudah dihapus dari panel panitia.",
    });
  } catch (err) {
    toast(errorMessage(err), "error");
    setButtonLoading(stopBtn, false);
    await loadStatus({ silent: true });
  }
}

async function submitCheckin(container, status, button) {
  const noteEl = container.querySelector("#safetyNote");
  const note = (noteEl?.value || "").trim();
  const groupEl = container.querySelector("#safetyGroup");
  const group = (groupEl ? groupEl.value : cachedState?.group_label || "").trim();
  if (note.length > 300) {
    toast("Catatan maksimal 300 karakter.", "error");
    noteEl?.focus();
    return;
  }
  if (group.length > 80) {
    toast("Bus/kelompok maksimal 80 karakter.", "error");
    groupEl?.focus();
    return;
  }

  const isHelp = status === "need_help";
  setButtonLoading(button, true, isHelp ? "Mengirim permintaan..." : "Mengirim check-in...");
  try {
    await api("/api/safety/checkin", {
      method: "POST",
      body: { status, note, group_label: group },
    });
    saveGroup(group);
    if (isHelp) {
      toast("Permintaan bantuan terkirim ke panitia. Jika darurat, hubungi panitia atau layanan darurat setempat.", "warning", {
        duration: 6500,
      });
    } else {
      toast("Check-in aman terkirim ke panitia.", "success");
    }
    await loadStatus({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error");
    setButtonLoading(button, false);
  }
}

/* ------------------------------------------------------------------ UI binds */
function clearUiTicker() {
  if (uiTickTimer) {
    clearInterval(uiTickTimer);
    uiTickTimer = null;
  }
}

function startUiTicker(container) {
  clearUiTicker();
  expiryRefreshArmed = false;
  uiTickTimer = setInterval(() => {
    if (activeContainer !== container) {
      clearUiTicker();
      return;
    }
    const share = cachedState?.share;
    if (!share?.active || !share.expires_at) return;
    const remaining = new Date(share.expires_at).getTime() - safetyNow();
    $$("[data-share-countdown]", container).forEach((el) => {
      el.textContent = remaining <= 0 ? "berakhir" : formatCountdown(remaining);
    });
    if (remaining <= 0 && !expiryRefreshArmed) {
      expiryRefreshArmed = true;
      stopTracker();
      loadStatus({ silent: true, notice: "Waktu berbagi lokasi telah berakhir dan koordinat Anda sudah dihapus." });
    }
  }, 1000);
}

function bindEvents(container) {
  container.onclick = async (event) => {
    const target = event.target;
    if (!target || !target.closest) return;

    const refreshBtn = target.closest("[data-safety-refresh]");
    if (refreshBtn) {
      setButtonLoading(refreshBtn, true, "Memuat...");
      await loadStatus({});
      return;
    }
    const stopBtn = target.closest("[data-safety-stop]");
    if (stopBtn) {
      stopShare(container);
      return;
    }
    const checkinBtn = target.closest("[data-checkin]");
    if (checkinBtn && !checkinBtn.disabled) {
      submitCheckin(container, checkinBtn.dataset.checkin, checkinBtn);
    }
  };

  container.onchange = (event) => {
    if (event.target?.id === "safetyConsent") {
      const btn = container.querySelector("#safetyStartBtn");
      if (btn) btn.disabled = !event.target.checked || !geoAvailable();
    }
  };

  const form = container.querySelector("#safetyShareForm");
  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      startShare(container);
    });
  }
}

function renderState(container, data, notice = "") {
  cachedState = data;
  safetyServerOffset = new Date(data.server_now || Date.now()).getTime() - Date.now();
  container.innerHTML = safetyViewHtml(data, notice);
  bindEvents(container);
  startUiTicker(container);
  if (trackerActive && trackerLastPingError) updateTrackerMessage();
}

async function loadStatus({ silent = false, notice = "" } = {}) {
  const container = activeContainer;
  if (!container) return;
  const myReq = ++reqSeq;
  const myRender = renderSeq;
  if (!silent && !cachedState) container.innerHTML = loadingHtml("Memuat status safety Anda...");
  try {
    const data = await api("/api/safety/me");
    if (myReq !== reqSeq || myRender !== renderSeq || activeContainer !== container) return;
    if (data.share?.active) startTracker(data.share.expires_at);
    else stopTracker();
    renderState(container, data, notice);
  } catch (err) {
    if (myReq !== reqSeq || myRender !== renderSeq || activeContainer !== container) return;
    if (!silent) {
      container.innerHTML = errorHtml(errorMessage(err));
      bindRetry(container, () => loadStatus({}));
    } else {
      toast(errorMessage(err), "error");
    }
  }
}

/* ------------------------------------------------------------------ Public API */
export async function renderSafetyView(container) {
  renderSeq += 1;
  clearUiTicker();
  activeContainer = container;
  cachedState = null;
  container.onclick = null;
  container.onchange = null;
  await loadStatus({});
}

export function cleanupSafetyView() {
  renderSeq += 1;
  reqSeq += 1;
  clearUiTicker();
  activeContainer = null;
  cachedState = null;
  // The ping timer intentionally keeps running while an active share exists so
  // navigating between participant tabs does not silently stop updates.
}

/** Hard stop used when the participant signs out (does not call the API). */
export function stopSafetyTracker() {
  clearPingTimer();
  trackerActive = false;
  trackerExpiresAt = null;
  trackerLastPingError = "";
  pingInFlight = false;
}
