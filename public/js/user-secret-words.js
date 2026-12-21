/* ==========================================================================
   Quizora — Participant Secret Words view
   Shows the group's shared letter bank, revealed sentence boxes, pending
   reward choosers and the full-sentence guess form. Winning reveals the
   sentence for the whole group; wrong guesses are free.
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import {
  escapeHtml,
  toast,
  setButtonLoading,
  formatNumber,
  formatDateTime,
  loadingHtml,
  errorHtml,
  bindRetry,
} from "./ui.js";
import { icon } from "./icons.js";
import { tokensHtml, bankHtml, mountRewardWidget } from "./secret-words-ui.js";

let activeContainer = null;
let currentState = null;
let reqSeq = 0;
let renderSeq = 0;

function statusBadge(state) {
  return state.won
    ? `<span class="badge badge-success">${icon("trophy")}Selesai — dimenangkan</span>`
    : '<span class="badge badge-info">Sedang berlangsung</span>';
}

function memberListHtml(state) {
  const members = state.members || [];
  if (!members.length) return '<p class="sw-bank-empty">Belum ada anggota di grup ini.</p>';
  return `<div class="sw-member-list">${members
    .map((m) => {
      const name = m.full_name || m.username || "Peserta";
      return `<span class="sw-member-chip">${icon("user")}${escapeHtml(name)}${
        m.username ? ` <span class="muted">@${escapeHtml(m.username)}</span>` : ""
      }</span>`;
    })
    .join("")}</div>`;
}

function rulesCardHtml() {
  return `
    <section class="card sw-card" aria-labelledby="swRulesHeading">
      <div class="card-header">
        <h3 id="swRulesHeading">${icon("info")} Cara Bermain</h3>
      </div>
      <div class="card-body">
        <ol class="sw-rules">
          <li>Selesaikan quiz apa pun untuk mendapat <strong>satu hadiah</strong>. Hadiah dapat diambil di layar akhir quiz atau dari halaman ini.</li>
          <li>Setiap hadiah dapat ditukar menjadi <strong>huruf baru</strong> (huruf acak dari kalimat rahasia masuk ke bank huruf) atau <strong>satu posisi huruf</strong> yang sudah ada di bank huruf.</li>
          <li>Bank huruf dan posisi yang terbuka menjadi milik <strong>seluruh anggota grup</strong>.</li>
          <li>Tebak kalimat rahasia kapan saja. Tebakan salah <strong>tidak dikenai hukuman</strong>.</li>
          <li>Kalimat yang tepat membuat seluruh grup menang dan hadiah yang belum diambil dibatalkan.</li>
        </ol>
      </div>
    </section>`;
}

function bankCardHtml(state) {
  return `
    <section class="card sw-card" aria-labelledby="swBankHeading">
      <div class="card-header">
        <h3 id="swBankHeading">${icon("book")} Bank Huruf Bersama</h3>
        <span class="badge badge-neutral">${escapeHtml(formatNumber(state.bank.total))} huruf</span>
      </div>
      <div class="card-body">
        ${bankHtml(state.bank.letters)}
        <p class="hint">Huruf di bank berasal dari kalimat rahasia dan dapat dipakai untuk membuka posisi huruf pada hadiah berikutnya.</p>
      </div>
    </section>`;
}

function membersCardHtml(state) {
  return `
    <section class="card sw-card" aria-labelledby="swMembersHeading">
      <div class="card-header">
        <h3 id="swMembersHeading">${icon("users")} Anggota Grup</h3>
        <span class="badge badge-neutral">${escapeHtml(formatNumber(state.member_count))} peserta</span>
      </div>
      <div class="card-body">
        ${memberListHtml(state)}
        <p class="hint">Semua anggota berbagi bank huruf, posisi terbuka, dan kemenangan yang sama.</p>
      </div>
    </section>`;
}

function rewardsCardHtml(state) {
  const pending = state.pending_rewards || [];
  if (!pending.length) {
    return `
      <section class="card sw-card" aria-labelledby="swRewardsHeading">
        <div class="card-header">
          <h3 id="swRewardsHeading">${icon("award")} Hadiah Saya</h3>
        </div>
        <div class="card-body">
          <p class="sw-bank-empty">Belum ada hadiah yang menunggu diambil. Selesaikan quiz apa pun untuk mendapat satu hadiah Secret Words.</p>
        </div>
      </section>`;
  }
  return `
    <section class="card sw-card" aria-labelledby="swRewardsHeading">
      <div class="card-header">
        <h3 id="swRewardsHeading">${icon("award")} Hadiah Saya</h3>
        <span class="badge badge-warning">${escapeHtml(formatNumber(pending.length))} menunggu</span>
      </div>
      <div class="card-body">
        <div class="sw-reward-list">
          ${pending
            .map(
              (r) =>
                `<div data-sw-reward-host data-reward-id="${escapeHtml(r.id)}" data-session-title="${escapeHtml(
                  r.session_title || ""
                )}"></div>`
            )
            .join("")}
        </div>
      </div>
    </section>`;
}

function wonLayoutHtml(state, noticeHtml) {
  const group = state.group;
  const winnerName = group.winner?.full_name || group.winner?.username || "Anggota grup";
  return `
    ${viewHeadHtml()}
    ${noticeHtml}
    <div class="sw-group-head">
      <div>
        <div class="sw-group-title"><h2>Grup ${escapeHtml(group.name)}</h2>${statusBadge(state)}</div>
        <p class="sw-group-sub">${escapeHtml(formatNumber(state.member_count))} anggota &bull; ${escapeHtml(
          formatNumber(state.bank.total)
        )} huruf di bank &bull; ${escapeHtml(formatNumber(state.revealed.total))}/${escapeHtml(
          formatNumber(state.revealed.total)
        )} huruf terbuka</p>
      </div>
    </div>
    <div class="sw-layout">
      <div class="sw-col">
        <section class="sw-win-card" aria-labelledby="swWinHeading">
          <span class="sw-win-icon" aria-hidden="true">${icon("trophy")}</span>
          <h2 id="swWinHeading">Kalimat Rahasia Terpecahkan!</h2>
          <p>Grup <strong>${escapeHtml(group.name)}</strong> berhasil menebak kalimat rahasia. Kalimat kini terbuka untuk seluruh anggota.</p>
          <div class="sw-win-sentence">${escapeHtml(group.secret_sentence || "")}</div>
          <p class="hint">Dimenangkan oleh <strong>${escapeHtml(winnerName)}</strong>${
            group.won_at ? ` &bull; ${escapeHtml(formatDateTime(group.won_at))}` : ""
          }</p>
        </section>
        <section class="card sw-card" aria-labelledby="swSentenceHeading">
          <div class="card-header">
            <h3 id="swSentenceHeading">${icon("sparkles")} Kalimat Rahasia</h3>
            <span class="badge badge-success">${icon("unlock")}Terbuka</span>
          </div>
          <div class="card-body">
            ${tokensHtml(state.tokens, { won: true })}
          </div>
        </section>
        ${bankCardHtml(state)}
      </div>
      <div class="sw-col">
        ${membersCardHtml(state)}
        ${rulesCardHtml()}
      </div>
    </div>`;
}

function viewHeadHtml() {
  return `
    <div class="view-head">
      <div>
        <h1>Secret Words</h1>
        <p>Kumpulkan huruf dari quiz yang selesai, buka posisi kalimat rahasia grup, lalu tebak kalimatnya bersama.</p>
      </div>
      <div class="view-actions">
        <button type="button" class="btn btn-secondary" data-sw-refresh>${icon("refresh")}Muat Ulang</button>
      </div>
    </div>`;
}

function noticeHtml(message, tone = "info") {
  if (!message) return "";
  return `<div class="alert ${tone === "success" ? "alert-success" : "alert-info"}" role="status">${icon(
    tone === "success" ? "check-circle" : "info"
  )}<div>${escapeHtml(message)}</div></div>`;
}

function viewHtml(state, notice = "") {
  const head = viewHeadHtml();
  const alert = noticeHtml(notice, state.won ? "success" : "info");

  if (!state.in_group) {
    return `
      ${head}
      ${alert}
      <section class="card sw-card" aria-labelledby="swNoGroupHeading">
        <div class="card-header">
          <h3 id="swNoGroupHeading">${icon("lock")} Belum Tergabung dalam Grup</h3>
        </div>
        <div class="card-body">
          <p>Akun Anda belum terdaftar di grup Secret Words mana pun. Minta administrator menambahkan Anda ke salah satu grup yang tersedia.</p>
          <p class="hint">Setiap peserta hanya dapat tergabung dalam satu grup Secret Words.</p>
        </div>
      </section>`;
  }

  if (state.won) return wonLayoutHtml(state, alert);

  const group = state.group;
  const activeLayout = `
    ${head}
    ${alert}
    <div class="sw-group-head">
      <div>
        <div class="sw-group-title"><h2>Grup ${escapeHtml(group.name)}</h2>${statusBadge(state)}</div>
        <p class="sw-group-sub">${escapeHtml(formatNumber(state.member_count))} anggota &bull; ${escapeHtml(
          formatNumber(state.bank.total)
        )} huruf di bank &bull; ${escapeHtml(formatNumber(state.revealed.count))}/${escapeHtml(
          formatNumber(state.revealed.total)
        )} huruf terbuka</p>
      </div>
    </div>
    <div class="sw-layout">
      <div class="sw-col">
        <section class="card sw-card" aria-labelledby="swSentenceHeading">
          <div class="card-header">
            <h3 id="swSentenceHeading">${icon("sparkles")} Kalimat Rahasia</h3>
            <span class="badge badge-info">${escapeHtml(formatNumber(state.revealed.total))} huruf</span>
          </div>
          <div class="card-body">
            <div class="sw-progress-line">
              <span>${escapeHtml(formatNumber(state.revealed.count))} dari ${escapeHtml(
                formatNumber(state.revealed.total)
              )} huruf terbuka</span>
              <span>${escapeHtml(formatNumber(state.member_count))} anggota</span>
            </div>
            ${
              state.revealed.total > 0
                ? tokensHtml(state.tokens)
                : '<p class="sw-bank-empty">Kalimat rahasia grup ini belum memiliki huruf yang dapat dibuka.</p>'
            }
            <p class="hint">Spasi dan tanda baca selalu terlihat; huruf yang belum terbuka ditandai kotak bertitik. Huruf yang sudah terbuka berlaku untuk seluruh anggota grup.</p>
          </div>
        </section>
        ${bankCardHtml(state)}
        <section class="card sw-card" aria-labelledby="swGuessHeading">
          <div class="card-header">
            <h3 id="swGuessHeading">${icon("send")} Tebak Kalimat Rahasia</h3>
          </div>
          <div class="card-body">
            <form class="sw-guess-form" id="swGuessForm" novalidate>
              <label for="swGuessInput">Tulis tebakan kalimat lengkap</label>
              <div class="sw-guess-row">
                <input class="input" id="swGuessInput" type="text" maxlength="300" autocomplete="off" placeholder="Tulis kalimat rahasia lengkap di sini" />
                <button type="submit" class="btn btn-primary" id="swGuessBtn">${icon("send")}Tebak</button>
              </div>
              <p class="hint">Tidak peka huruf besar/kecil maupun spasi berlebih. Tebakan salah tidak dikenai hukuman, jadi Anda dapat menebak kapan saja.</p>
            </form>
            <div class="sw-guess-feedback" id="swGuessFeedback" aria-live="polite"></div>
          </div>
        </section>
      </div>
      <div class="sw-col">
        ${rewardsCardHtml(state)}
        ${membersCardHtml(state)}
        ${rulesCardHtml()}
      </div>
    </div>`;

  return activeLayout;
}

function bindEvents() {
  if (!activeContainer) return;

  activeContainer.onclick = async (event) => {
    const target = event.target;
    if (!target || !target.closest) return;
    const refreshBtn = target.closest("[data-sw-refresh]");
    if (refreshBtn) {
      setButtonLoading(refreshBtn, true, "Memuat...");
      const ok = await loadState({ silent: true });
      if (!ok) setButtonLoading(refreshBtn, false);
    }
  };

  const guessForm = activeContainer.querySelector("#swGuessForm");
  if (guessForm) guessForm.addEventListener("submit", (event) => {
    event.preventDefault();
    submitGuess();
  });
}

async function submitGuess() {
  if (!activeContainer || !currentState) return;
  const input = activeContainer.querySelector("#swGuessInput");
  const button = activeContainer.querySelector("#swGuessBtn");
  const feedback = activeContainer.querySelector("#swGuessFeedback");
  const guess = (input?.value || "").trim();
  if (!guess) {
    if (feedback) {
      feedback.innerHTML = `<div class="alert alert-warning" role="status">${icon(
        "alert-triangle"
      )}<div>Tulis tebakan kalimat terlebih dahulu.</div></div>`;
    }
    input?.focus();
    return;
  }

  setButtonLoading(button, true, "Mengecek tebakan...");
  try {
    const data = await api("/api/secret-words/guess", { method: "POST", body: { guess } });
    if (data?.correct) {
      toast(data.message || "Tebakan tepat! Kalimat rahasia terbuka untuk seluruh grup.", "success", { duration: 5500 });
      if (data.state && activeContainer) renderState(data.state, data.message || "", {});
      else await loadState({ silent: true });
      return;
    }
    const message = data?.message || "Belum tepat. Coba lagi — tebakan salah tidak dikenai hukuman.";
    if (feedback) {
      feedback.innerHTML = `<div class="alert alert-info" role="status">${icon("info")}<div>${escapeHtml(message)}</div></div>`;
    }
    toast("Belum tepat — tidak ada hukuman. Coba lagi kapan saja.", "info");
    setButtonLoading(button, false);
    input?.focus();
    input?.select?.();
  } catch (err) {
    toast(errorMessage(err), "error", { duration: 5000 });
    if (err?.status === 403 || err?.code === "SENTENCE_NOT_SET") {
      await loadState({ silent: true });
      return;
    }
    setButtonLoading(button, false);
  }
}

function mountRewardHosts() {
  if (!activeContainer || !currentState?.in_group) return;
  const bankLetters = [...new Set((currentState.bank.entries || []).map((l) => String(l).toUpperCase()))];
  activeContainer.querySelectorAll("[data-sw-reward-host]").forEach((host) => {
    const rewardId = host.dataset.rewardId;
    if (!rewardId) return;
    mountRewardWidget(host, {
      rewardId,
      groupName: currentState.group?.name || "",
      sessionTitle: host.dataset.sessionTitle || "",
      bankLetters,
      onClaimed: (data, message) => {
        if (data?.state && activeContainer) renderState(data.state, message);
        else loadState({ silent: true });
      },
    });
  });
}

function renderState(state, notice = "") {
  if (!activeContainer) return;
  currentState = state;
  activeContainer.innerHTML = viewHtml(state, notice);
  bindEvents();
  mountRewardHosts();
}

async function loadState({ silent = false, notice = "" } = {}) {
  const container = activeContainer;
  if (!container) return false;
  const myReq = ++reqSeq;
  const myRender = renderSeq;
  if (!silent && !currentState) container.innerHTML = loadingHtml("Memuat Secret Words...");
  try {
    const data = await api("/api/secret-words/me");
    if (myReq !== reqSeq || myRender !== renderSeq || activeContainer !== container) return false;
    renderState(data, notice);
    return true;
  } catch (err) {
    if (myReq !== reqSeq || myRender !== renderSeq || activeContainer !== container) return false;
    if (!silent || !currentState) {
      container.innerHTML = errorHtml(errorMessage(err));
      bindRetry(container, () => loadState({}));
    } else {
      toast(errorMessage(err), "error");
    }
    return false;
  }
}

/* ------------------------------------------------------------------ Public API */
export async function renderSecretWordsView(container) {
  renderSeq += 1;
  reqSeq += 1;
  activeContainer = container;
  currentState = null;
  container.onclick = null;
  container.onsubmit = null;
  await loadState({});
}

export function cleanupSecretWordsView() {
  renderSeq += 1;
  reqSeq += 1;
  activeContainer = null;
  currentState = null;
}
