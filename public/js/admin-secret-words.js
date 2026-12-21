/* ==========================================================================
   RecliumQuiz — Admin Secret Words view
   Create/delete groups, edit names and secret sentences (locked once the
   group has activity), assign participants to groups and monitor the
   shared letter bank, revealed positions and rewards.
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  escapeHtml,
  toast,
  showConfirm,
  setButtonLoading,
  formatNumber,
  formatDateTime,
  loadingHtml,
  errorHtml,
  emptyHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";
import { bankHtml } from "./secret-words-ui.js";

let rootEl = null;
let currentData = null;
let reqSeq = 0;
let renderSeq = 0;

const SECRET_HIDDEN_RE = /[\p{L}\p{N}]/u;

function countHiddenChars(value) {
  return Array.from(String(value || "")).filter((ch) => SECRET_HIDDEN_RE.test(ch)).length;
}

function sentenceError(sentence) {
  const normalized = String(sentence || "").replace(/\s+/g, " ").trim();
  if (!normalized) return "Kalimat rahasia wajib diisi.";
  const count = countHiddenChars(normalized);
  if (count < 3) return "Kalimat rahasia harus memiliki minimal 3 huruf.";
  if (count > 20) return "Kalimat rahasia maksimal 20 huruf/angka.";
  return "";
}

function findGroup(groupId) {
  return (currentData?.groups || []).find((g) => g.id === groupId) || null;
}

function groupStatusBadge(group) {
  if (group.status === "won") {
    return `<span class="badge badge-success">${icon("trophy")}Selesai — dimenangkan</span>`;
  }
  return '<span class="badge badge-info">Aktif</span>';
}

function sentenceLockReason(group) {
  if (group.status === "won") return "Grup sudah dimenangkan.";
  if ((group.rewards?.total || 0) > 0 || (group.bank?.total || 0) > 0 || (group.revealed_count || 0) > 0) {
    return "Grup sudah memiliki hadiah, bank huruf, atau posisi terbuka.";
  }
  return "";
}

function winnerHtml(group) {
  if (group.status !== "won") return "";
  const winner = group.winner;
  const winnerName = winner?.full_name || winner?.username || winner?.email || "Peserta";
  return `
    <div class="alert alert-success" role="status">
      ${icon("trophy")}
      <div>
        <strong>Dimenangkan oleh ${escapeHtml(winnerName)}</strong>${group.won_at ? ` &bull; ${escapeHtml(formatDateTime(group.won_at))}` : ""}
        ${winner?.username ? ` <span class="muted">(@${escapeHtml(winner.username)})</span>` : ""}
        ${group.winning_guess ? `<br />Tebakan: &ldquo;${escapeHtml(group.winning_guess)}&rdquo;` : ""}
      </div>
    </div>`;
}

function membersSectionHtml(group, participants) {
  const members = group.members || [];
  const available = participants.filter((p) => !p.group_id);
  const memberChips = members.length
    ? `<div class="sw-member-list">${members
        .map((m) => {
          const name = m.full_name || m.username || m.email || "Peserta";
          return `<span class="sw-member-chip">${escapeHtml(name)}${
            m.username ? ` <span class="muted">@${escapeHtml(m.username)}</span>` : ""
          }<button type="button" class="btn-icon danger" data-sw-remove-member="${group.id}" data-user-id="${escapeHtml(
            m.id
          )}" data-member-name="${escapeHtml(name)}" aria-label="Keluarkan ${escapeHtml(name)} dari grup">${icon(
            "x"
          )}</button></span>`;
        })
        .join("")}</div>`
    : '<p class="sw-admin-empty">Belum ada anggota di grup ini.</p>';

  const addForm = available.length
    ? `<form class="sw-add-member-row" data-sw-add-member-form data-group-id="${group.id}" novalidate>
        <select class="select" data-sw-member-select aria-label="Pilih peserta untuk ditambahkan ke ${escapeHtml(group.name)}">
          <option value="">Pilih peserta...</option>
          ${available
            .map((p) => {
              const label = `${p.full_name || p.email || "Peserta"}${p.username ? ` (@${p.username})` : ""}`;
              return `<option value="${escapeHtml(p.id)}">${escapeHtml(label)}</option>`;
            })
            .join("")}
        </select>
        <button type="submit" class="btn btn-secondary btn-sm">${icon("plus")}Tambah Anggota</button>
      </form>`
    : `<p class="sw-admin-empty">${
        participants.length
          ? "Semua peserta terdaftar sudah tergabung dalam grup Secret Words."
          : "Belum ada akun peserta yang dapat ditambahkan."
      }</p>`;

  return `
    <div class="sw-admin-section">
      <div class="sw-admin-section-title">
        <span>Anggota Grup</span>
        <span>${escapeHtml(formatNumber(members.length))} peserta &bull; satu peserta hanya boleh di satu grup</span>
      </div>
      ${memberChips}
      ${addForm}
    </div>`;
}

function editFormHtml(group, locked) {
  const reason = sentenceLockReason(group);
  const nameId = `swEditName-${group.id}`;
  const sentenceId = `swEditSentence-${group.id}`;
  return `
    <form class="sw-admin-edit-form hidden" data-sw-edit-form data-group-id="${group.id}" novalidate>
      <div class="form-grid">
        <div class="field">
          <label for="${nameId}">Nama Grup</label>
          <input class="input" id="${nameId}" name="name" type="text" maxlength="120" autocomplete="off" value="${escapeHtml(
            group.name
          )}" />
        </div>
        <div class="field">
          <label for="${sentenceId}">Kalimat Rahasia</label>
          <input class="input" id="${sentenceId}" name="secret_sentence" type="text" maxlength="300" autocomplete="off" value="${escapeHtml(
            group.secret_sentence
          )}" ${locked ? "disabled" : ""} />
          <span class="hint">${
            locked
              ? `Terkunci: ${escapeHtml(reason)}`
              : "Dapat diubah selama grup belum memiliki hadiah, bank huruf, atau posisi terbuka. Minimal 3, maksimal 20 huruf/angka tersembunyi."
          }</span>
        </div>
      </div>
      <div class="sw-form-actions">
        <button type="submit" class="btn btn-primary btn-sm">${icon("save")}Simpan Perubahan</button>
        <button type="button" class="btn btn-secondary btn-sm" data-sw-cancel-edit>Batal</button>
      </div>
    </form>`;
}

function groupCardHtml(group, participants) {
  const locked = Boolean(sentenceLockReason(group));
  const bank = group.bank || { total: 0, letters: [] };
  const rewards = group.rewards || { total: 0, pending: 0, claimed: 0, letter_claims: 0, position_claims: 0 };
  const revealed = group.revealed || [];
  return `
    <article class="sw-admin-group" data-sw-group="${group.id}">
      <header class="sw-admin-group-head">
        <div>
          <h3>${escapeHtml(group.name)} ${groupStatusBadge(group)}</h3>
          <p class="sw-group-sub">Dibuat ${escapeHtml(formatDateTime(group.created_at))}${
            group.created_by_name ? ` oleh ${escapeHtml(group.created_by_name)}` : ""
          } &bull; ${escapeHtml(formatNumber(group.member_count || 0))} anggota</p>
        </div>
        <div class="sw-admin-group-actions">
          <button type="button" class="btn btn-secondary btn-sm" data-sw-toggle-edit="${group.id}" aria-expanded="false">${icon(
            "edit"
          )}Ubah</button>
          <button type="button" class="btn btn-danger-soft btn-sm" data-sw-delete-group="${group.id}" data-group-name="${escapeHtml(
            group.name
          )}">${icon("trash")}Hapus</button>
        </div>
      </header>
      <div class="sw-admin-group-body">
        ${editFormHtml(group, locked)}
        <div class="sw-admin-section">
          <div class="sw-admin-section-title">
            <span>Kalimat Rahasia</span>
            ${locked ? `<span class="badge badge-neutral">${icon("lock")}Terkunci</span>` : '<span class="badge badge-info">Dapat diubah</span>'}
          </div>
          <div class="sw-sentence-preview">${escapeHtml(group.secret_sentence)}</div>
          <span class="hint">${
            locked
              ? `${escapeHtml(sentenceLockReason(group))} Kalimat tidak dapat diubah lagi; nama grup masih dapat diubah.`
              : "Kalimat dapat diubah sampai grup memiliki hadiah, bank huruf, atau posisi terbuka."
          }</span>
        </div>
        ${winnerHtml(group)}
        <div class="sw-stat-row">
          <div class="sw-mini-stat">
            <span class="label">Bank Huruf</span>
            <span class="value">${escapeHtml(formatNumber(bank.total))}</span>
          </div>
          <div class="sw-mini-stat">
            <span class="label">Posisi Terbuka</span>
            <span class="value">${escapeHtml(formatNumber(group.revealed_count || 0))}/${escapeHtml(
              formatNumber(group.total_letters || 0)
            )}</span>
          </div>
          <div class="sw-mini-stat">
            <span class="label">Hadiah</span>
            <span class="value">${escapeHtml(formatNumber(rewards.pending))} menunggu</span>
          </div>
        </div>
        <div class="sw-admin-section">
          <div class="sw-admin-section-title">
            <span>Bank Huruf Bersama</span>
            <span>${escapeHtml(formatNumber(rewards.total))} hadiah &bull; ${escapeHtml(
              formatNumber(rewards.claimed)
            )} diambil (${escapeHtml(formatNumber(rewards.letter_claims))} huruf, ${escapeHtml(
              formatNumber(rewards.position_claims)
            )} posisi)</span>
          </div>
          ${bankHtml(bank.letters)}
        </div>
        <div class="sw-admin-section">
          <div class="sw-admin-section-title">
            <span>Posisi Terbuka</span>
            <span>${escapeHtml(formatNumber(group.revealed_count || 0))} posisi</span>
          </div>
          ${
            revealed.length
              ? `<div class="sw-bank">${revealed
                  .map(
                    (r) =>
                      `<span class="sw-letter-chip">Posisi ${escapeHtml(formatNumber(r.position))} <small>${escapeHtml(
                        r.letter
                      )}</small></span>`
                  )
                  .join("")}</div>`
              : '<p class="sw-admin-empty">Belum ada posisi huruf yang terbuka.</p>'
          }
        </div>
        ${membersSectionHtml(group, participants)}
      </div>
    </article>`;
}

function viewHtml(data) {
  const groups = data.groups || [];
  const participants = data.participants || [];
  return `
    <div class="view-head">
      <div>
        <h1>Secret Words</h1>
        <p>Buat grup dengan kalimat rahasia, tetapkan peserta anggota, dan pantau bank huruf serta hadiah. Setiap quiz yang selesai memberi satu hadiah untuk grup peserta.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" data-sw-refresh>${icon("refresh")}Muat Ulang</button>
      </div>
    </div>

    <section class="sw-admin-create" aria-labelledby="swCreateHeading">
      <h3 id="swCreateHeading">${icon("plus")}Buat Grup Secret Words</h3>
      <p>Setiap peserta hanya dapat tergabung dalam satu grup. Kalimat rahasia terkunci setelah grup memiliki hadiah, bank huruf, posisi terbuka, atau sudah dimenangkan.</p>
      <form id="swCreateForm" novalidate>
        <div class="form-grid">
          <div class="field">
            <label for="swNewName">Nama Grup</label>
            <input class="input" id="swNewName" type="text" maxlength="120" autocomplete="off" placeholder="cth: Kelompok Mawar" required />
          </div>
          <div class="field">
            <label for="swNewSentence">Kalimat Rahasia</label>
            <input class="input" id="swNewSentence" type="text" maxlength="300" autocomplete="off" placeholder="cth: Reclium3000 juara" required />
            <span class="hint">Minimal 3, maksimal 20 huruf/angka tersembunyi. Spasi dan tanda baca tetap terlihat; spasi berlebih akan dirapikan.</span>
          </div>
        </div>
        <button type="submit" class="btn btn-primary" id="swCreateBtn">${icon("plus")}Buat Grup</button>
      </form>
    </section>

    <div class="sw-admin-toolbar">
      <span class="hint">${escapeHtml(formatNumber(groups.length))} grup &bull; ${escapeHtml(
        formatNumber(participants.length)
      )} akun peserta terdaftar</span>
    </div>

    ${
      groups.length
        ? `<div class="sw-admin-groups">${groups.map((g) => groupCardHtml(g, participants)).join("")}</div>`
        : emptyHtml({
            iconName: "sparkles",
            title: "Belum ada grup Secret Words",
            text: "Buat grup pertama dengan nama dan kalimat rahasia di formulir atas, lalu tambahkan peserta sebagai anggota.",
          })
    }`;
}

function render(data) {
  if (!rootEl) return;
  currentData = data;
  rootEl.innerHTML = viewHtml(data);
}

async function loadGroups({ silent = false } = {}) {
  const container = rootEl;
  if (!container) return false;
  const myReq = ++reqSeq;
  const myRender = renderSeq;
  if (!silent && !currentData) container.innerHTML = loadingHtml("Memuat grup Secret Words...");
  try {
    const data = await api("/api/secret-words/groups");
    if (myReq !== reqSeq || myRender !== renderSeq || rootEl !== container) return false;
    render(data);
    return true;
  } catch (err) {
    if (myReq !== reqSeq || myRender !== renderSeq || rootEl !== container) return false;
    if (!silent || !currentData) {
      container.innerHTML = errorHtml(errorMessage(err));
      bindRetry(container, () => loadGroups({}));
    } else {
      toast(errorMessage(err), "error");
    }
    return false;
  }
}

/* ------------------------------------------------------------------ Actions */
async function handleCreate(form) {
  const nameEl = form.querySelector("#swNewName");
  const sentenceEl = form.querySelector("#swNewSentence");
  const button = form.querySelector("#swCreateBtn");
  const name = (nameEl?.value || "").trim();
  const sentence = (sentenceEl?.value || "").trim();
  if (!name) {
    toast("Nama grup wajib diisi.", "error");
    nameEl?.focus();
    return;
  }
  if (!sentence) {
    toast("Kalimat rahasia wajib diisi.", "error");
    sentenceEl?.focus();
    return;
  }
  const createSentenceError = sentenceError(sentence);
  if (createSentenceError) {
    toast(createSentenceError, "error");
    sentenceEl?.focus();
    return;
  }
  setButtonLoading(button, true, "Membuat grup...");
  try {
    await api("/api/secret-words/groups", {
      method: "POST",
      body: { name, secret_sentence: sentence },
    });
    toast("Grup Secret Words berhasil dibuat.", "success");
    await loadGroups({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5000 });
    setButtonLoading(button, false);
  }
}

async function handleEdit(form) {
  const groupId = form.dataset.groupId;
  const group = findGroup(groupId);
  if (!group) {
    toast("Grup tidak ditemukan. Memuat ulang data...", "error");
    await loadGroups({ silent: true });
    return;
  }
  const nameEl = form.querySelector('input[name="name"]');
  const sentenceEl = form.querySelector('input[name="secret_sentence"]');
  const name = (nameEl?.value || "").trim();
  const sentence = (sentenceEl?.value || "").trim();
  const patch = {};
  if (name !== group.name) patch.name = name;
  if (sentenceEl && !sentenceEl.disabled && sentence !== group.secret_sentence) {
    const editSentenceError = sentenceError(sentence);
    if (editSentenceError) {
      toast(editSentenceError, "error");
      sentenceEl.focus();
      return;
    }
    patch.secret_sentence = sentence;
  }
  if (!Object.keys(patch).length) {
    toast("Tidak ada perubahan untuk disimpan.", "info");
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  setButtonLoading(button, true, "Menyimpan...");
  try {
    await api(`/api/secret-words/groups/${encodeURIComponent(group.id)}`, {
      method: "PUT",
      body: patch,
    });
    toast("Perubahan grup berhasil disimpan.", "success");
    await loadGroups({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5500 });
    setButtonLoading(button, false);
    if (err?.code === "SECRET_SENTENCE_LOCKED") await loadGroups({ silent: true });
  }
}

async function handleAddMember(form) {
  const groupId = form.dataset.groupId;
  const selectEl = form.querySelector("[data-sw-member-select]");
  const userId = selectEl?.value || "";
  if (!userId) {
    toast("Pilih peserta yang akan ditambahkan.", "warning");
    selectEl?.focus();
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  setButtonLoading(button, true, "Menambahkan...");
  try {
    await api(`/api/secret-words/groups/${encodeURIComponent(groupId)}/members`, {
      method: "POST",
      body: { user_id: userId },
    });
    toast("Peserta berhasil ditambahkan ke grup.", "success");
    await loadGroups({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5500 });
    setButtonLoading(button, false);
    if (err?.code === "ALREADY_IN_GROUP" || err?.code === "ALREADY_MEMBER") await loadGroups({ silent: true });
  }
}

async function handleRemoveMember(button) {
  const groupId = button.dataset.swRemoveMember;
  const userId = button.dataset.userId;
  const name = button.dataset.memberName || "Peserta";
  const confirmed = await showConfirm({
    title: "Keluarkan anggota dari grup?",
    message: `Keluarkan ${name} dari grup Secret Words? Hadiah milik peserta ini yang masih menunggu diambil akan dibatalkan. Huruf dan posisi yang sudah diperoleh tetap menjadi milik bank grup.`,
    confirmText: "Ya, Keluarkan",
    cancelText: "Batal",
    variant: "danger",
    iconName: "users",
  });
  if (!confirmed) return;
  button.disabled = true;
  try {
    await api(
      `/api/secret-words/groups/${encodeURIComponent(groupId)}/members/${encodeURIComponent(userId)}`,
      { method: "DELETE" }
    );
    toast(`${name} telah dikeluarkan dari grup.`, "success");
    await loadGroups({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5000 });
    button.disabled = false;
  }
}

async function handleDeleteGroup(button) {
  const groupId = button.dataset.swDeleteGroup;
  const name = button.dataset.groupName || "Grup";
  const confirmed = await showConfirm({
    title: "Hapus grup Secret Words?",
    message: `Hapus grup "${name}"? Semua keanggotaan, bank huruf, posisi terbuka, dan hadiah grup ini akan ikut terhapus permanen dan tidak dapat dikembalikan.`,
    confirmText: "Ya, Hapus Grup",
    cancelText: "Batal",
    variant: "danger",
    iconName: "trash",
  });
  if (!confirmed) return;
  setButtonLoading(button, true, "Menghapus...");
  try {
    await api(`/api/secret-words/groups/${encodeURIComponent(groupId)}`, { method: "DELETE" });
    toast(`Grup "${name}" telah dihapus.`, "success");
    await loadGroups({ silent: true });
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5000 });
    setButtonLoading(button, false);
  }
}

function wireEvents() {
  if (!rootEl) return;
  rootEl.onsubmit = async (event) => {
    const form = event.target;
    if (!form || !form.matches) return;
    if (form.id === "swCreateForm") {
      event.preventDefault();
      await handleCreate(form);
    } else if (form.matches("[data-sw-edit-form]")) {
      event.preventDefault();
      await handleEdit(form);
    } else if (form.matches("[data-sw-add-member-form]")) {
      event.preventDefault();
      await handleAddMember(form);
    }
  };

  rootEl.onclick = async (event) => {
    const target = event.target;
    if (!target || !target.closest) return;

    const refreshBtn = target.closest("[data-sw-refresh]");
    if (refreshBtn) {
      setButtonLoading(refreshBtn, true, "Memuat...");
      const ok = await loadGroups({ silent: true });
      if (!ok) setButtonLoading(refreshBtn, false);
      return;
    }

    const toggleBtn = target.closest("[data-sw-toggle-edit]");
    if (toggleBtn) {
      const groupId = toggleBtn.dataset.swToggleEdit;
      const form = rootEl.querySelector(`[data-sw-edit-form][data-group-id="${groupId}"]`);
      if (!form) return;
      const willOpen = form.classList.contains("hidden");
      form.classList.toggle("hidden", !willOpen);
      toggleBtn.setAttribute("aria-expanded", String(willOpen));
      if (willOpen) form.querySelector('input[name="name"]')?.focus();
      return;
    }

    const cancelBtn = target.closest("[data-sw-cancel-edit]");
    if (cancelBtn) {
      const form = cancelBtn.closest("[data-sw-edit-form]");
      if (!form) return;
      form.classList.add("hidden");
      const toggle = rootEl.querySelector(`[data-sw-toggle-edit="${form.dataset.groupId}"]`);
      if (toggle) toggle.setAttribute("aria-expanded", "false");
      return;
    }

    const removeBtn = target.closest("[data-sw-remove-member]");
    if (removeBtn && !removeBtn.disabled) {
      await handleRemoveMember(removeBtn);
      return;
    }

    const deleteBtn = target.closest("[data-sw-delete-group]");
    if (deleteBtn && !deleteBtn.disabled) {
      await handleDeleteGroup(deleteBtn);
    }
  };
}

/* ------------------------------------------------------------------ Public API */
export async function renderSecretWordsAdminView(container) {
  renderSeq += 1;
  reqSeq += 1;
  rootEl = container;
  currentData = null;
  wireEvents();
  await loadGroups({});
}

export function cleanupSecretWordsAdminView() {
  renderSeq += 1;
  reqSeq += 1;
  rootEl = null;
  currentData = null;
}
