/* ==========================================================================
   Quizora — Secret Words shared UI bits
   Used by the participant view, the admin view and the reward chooser shown
   on quiz end screens. All values originate from the API and are escaped
   before insertion into markup (CSP-safe: no inline scripts/styles).
   ========================================================================== */
import { api, errorMessage } from "./api.js";
import { escapeHtml, setButtonLoading, toast } from "./ui.js";
import { icon } from "./icons.js";

/**
 * Renders server-built sentence tokens as hideable letter boxes.
 * Letter tokens: { type: "letter", position, char, revealed }
 * Other tokens:  { type: "other", char }
 */
export function tokensHtml(tokens, { won = false } = {}) {
  const parts = [];
  let word = "";
  const flush = () => {
    if (word) {
      parts.push(`<span class="sw-word">${word}</span>`);
      word = "";
    }
  };
  for (const token of tokens || []) {
    if (token.type === "letter") {
      if (token.revealed && token.char) {
        word += `<span class="sw-box revealed" aria-label="Huruf ke-${Number(token.position)} terbuka">${escapeHtml(token.char)}</span>`;
      } else {
        word += `<span class="sw-box" aria-label="Huruf ke-${Number(token.position)} belum terbuka" title="Posisi ${Number(
          token.position
        )}"></span>`;
      }
    } else {
      const ch = String(token.char ?? "");
      if (!ch) continue;
      if (/\s/.test(ch)) flush();
      else word += `<span class="sw-punct" aria-hidden="true">${escapeHtml(ch)}</span>`;
    }
  }
  flush();
  return `<div class="sw-boxes${won ? " is-won" : ""}" role="group" aria-label="Kalimat rahasia">${parts.join("")}</div>`;
}

/** Renders the shared letter bank chips from [{ letter, count }]. */
export function bankHtml(letters) {
  const items = Array.isArray(letters) ? letters : [];
  if (!items.length) {
    return `<p class="sw-bank-empty">Bank huruf grup masih kosong. Setiap quiz yang selesai memberi kesempatan mengambil huruf dari kalimat rahasia.</p>`;
  }
  return `<div class="sw-bank">${items
    .map(
      (item) =>
        `<span class="sw-letter-chip">${escapeHtml(item.letter)}${
          Number(item.count) > 1 ? `<small>&times;${escapeHtml(String(item.count))}</small>` : ""
        }</span>`
    )
    .join("")}</div>`;
}

/** Reward chooser markup for one pending reward (claimed via mountRewardWidget). */
export function rewardWidgetHtml({ groupName = "", sessionTitle = "", bankLetters = [] } = {}) {
  const unique = [...new Set(bankLetters)];
  const sessionLine = sessionTitle ? ` dari &ldquo;${escapeHtml(sessionTitle)}&rdquo;` : "";
  const letterOptions = unique.length
    ? unique.map((letter) => `<option value="${escapeHtml(letter)}">${escapeHtml(letter)}</option>`).join("")
    : '<option value="">Bank huruf masih kosong</option>';
  return `
    <div class="sw-reward-card" data-sw-reward-card>
      <div class="sw-reward-head">
        <span class="sw-reward-icon" aria-hidden="true">${icon("sparkles")}</span>
        <div>
          <h3>Hadiah Secret Words</h3>
          <p>Anda menyelesaikan quiz${sessionLine} dan mendapat satu hadiah untuk grup <strong>${escapeHtml(
            groupName || "Secret Words"
          )}</strong>. Pilih salah satu — hasilnya berlaku untuk seluruh anggota grup.</p>
        </div>
      </div>
      <div class="sw-reward-options" data-sw-reward-options>
        <button type="button" class="btn btn-primary" data-sw-claim-letter>${icon("plus")}Ambil Huruf Baru</button>
        <div class="sw-position-choice">
          <select class="select" data-sw-position-letter aria-label="Pilih huruf dari bank huruf" ${
            unique.length ? "" : "disabled"
          }>
            ${letterOptions}
          </select>
          <button type="button" class="btn btn-secondary" data-sw-claim-position ${
            unique.length ? "" : "disabled"
          }>${icon("eye")}Cari Posisi Huruf</button>
        </div>
      </div>
      <p class="hint" data-sw-reward-hint>${
        unique.length
          ? "&ldquo;Ambil Huruf Baru&rdquo; menambah satu huruf acak dari kalimat rahasia ke bank huruf. &ldquo;Cari Posisi Huruf&rdquo; membuka satu posisi dari huruf yang sudah ada di bank."
          : "Ambil huruf baru dulu untuk mengisi bank huruf grup, lalu hadiah berikutnya dapat membuka posisi huruf."
      }</p>
      <div class="sw-reward-result hidden" data-sw-reward-result role="status"></div>
    </div>`;
}

/**
 * Mounts the reward chooser into a host element and wires the claim calls.
 * opts: { rewardId, groupName, sessionTitle?, bankLetters?, onClaimed? }
 * When onClaimed(data, message) is supplied the caller owns the next render;
 * otherwise the widget shows the outcome inline (used on quiz end screens).
 */
export function mountRewardWidget(host, opts) {
  const { rewardId, groupName = "", sessionTitle = "", bankLetters = [], onClaimed } = opts || {};
  if (!host || !rewardId) return;
  host.innerHTML = rewardWidgetHtml({ groupName, sessionTitle, bankLetters });

  const card = host.querySelector("[data-sw-reward-card]");
  const optionsEl = card?.querySelector("[data-sw-reward-options]");
  const hintEl = card?.querySelector("[data-sw-reward-hint]");
  const resultEl = card?.querySelector("[data-sw-reward-result]");
  const letterBtn = card?.querySelector("[data-sw-claim-letter]");
  const positionBtn = card?.querySelector("[data-sw-claim-position]");
  const selectEl = card?.querySelector("[data-sw-position-letter]");

  function resetButtons() {
    setButtonLoading(letterBtn, false);
    setButtonLoading(positionBtn, false);
    if (letterBtn) letterBtn.disabled = false;
    if (positionBtn) positionBtn.disabled = !(selectEl && selectEl.value);
  }

  async function claim(choice, button) {
    if (!button || button.disabled) return;
    const payload = { choice };
    if (choice === "position") {
      const letter = selectEl?.value || "";
      if (!letter) {
        toast("Pilih huruf dari bank huruf terlebih dahulu.", "warning");
        selectEl?.focus();
        return;
      }
      payload.letter = letter;
    } else if (choice === "letter") {
      payload.choice = "letter";
    }

    if (letterBtn) letterBtn.disabled = true;
    if (positionBtn) positionBtn.disabled = true;
    setButtonLoading(button, true, choice === "letter" ? "Mengambil huruf..." : "Mencari posisi...");
    try {
      const data = await api(`/api/secret-words/rewards/${encodeURIComponent(rewardId)}/claim`, {
        method: "POST",
        body: payload,
      });
      const claimResult = data?.claim || {};
      const scope = groupName ? ` grup "${groupName}"` : " grup";
      const message =
        claimResult.choice === "letter"
          ? `Huruf ${claimResult.letter} ditambahkan ke bank huruf${scope}.`
          : `Posisi ke-${Number(claimResult.position)} untuk huruf ${claimResult.letter} terbuka di kalimat rahasia${scope}.`;
      toast(message, "success");
      if (typeof onClaimed === "function") {
        onClaimed(data, message);
        return;
      }
      if (optionsEl) optionsEl.classList.add("hidden");
      if (hintEl) hintEl.classList.add("hidden");
      if (resultEl) {
        resultEl.classList.remove("hidden");
        resultEl.innerHTML = `${icon("check-circle")}<div><strong>Hadiah digunakan.</strong> ${escapeHtml(
          message
        )} <a href="/user/#/secret-words">Buka Secret Words</a></div>`;
      }
    } catch (err) {
      toast(errorMessage(err), "error", { duration: 5000 });
      resetButtons();
    }
  }

  letterBtn?.addEventListener("click", () => claim("letter", letterBtn));
  positionBtn?.addEventListener("click", () => claim("position", positionBtn));
  selectEl?.addEventListener("change", () => {
    // Keep the button disabled while a request is in flight; otherwise mirror selection.
    if (!positionBtn || positionBtn.getAttribute("aria-busy") === "true") return;
    positionBtn.disabled = !selectEl.value || !uniqueHasLetter(selectEl, bankLetters);
  });
}

function uniqueHasLetter(selectEl, bankLetters) {
  return [...new Set(bankLetters || [])].includes(selectEl?.value || "");
}
