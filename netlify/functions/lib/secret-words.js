/* ==========================================================================
   RecliumQuiz — Secret Words shared helpers (server-side only)
   Normalisation, hidden-character tokenisation, and attempt-reward lookup
   used by both the Secret Words API and the attempt/submit handlers.
   ========================================================================== */
import { eq, inList } from "./supabase.js";

// Letters and digits are both hidden in the participant view; spaces,
// punctuation and symbols stay visible.
const HIDDEN_CHAR_RE = /[\p{L}\p{N}]/u;

/** Collapses whitespace to single spaces and trims, matching storage rules. */
export function normalizeSecretSentence(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, " ").trim();
}

export function isHiddenChar(ch) {
  return typeof ch === "string" && HIDDEN_CHAR_RE.test(ch);
}

export function countHiddenChars(sentence) {
  return Array.from(String(sentence || "")).filter((ch) => HIDDEN_CHAR_RE.test(ch)).length;
}

/**
 * Builds display tokens for the secret sentence.
 * Letter and digit characters become hideable boxes; spaces, punctuation and
 * symbols stay visible. Positions are 1-based codepoint indexes matching
 * PostgreSQL char_length/substr.
 */
export function buildTokens(sentence, revealedPositions = new Set(), revealAll = false) {
  const tokens = [];
  const chars = Array.from(String(sentence || ""));
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    const position = i + 1;
    if (HIDDEN_CHAR_RE.test(ch)) {
      const revealed = Boolean(revealAll || revealedPositions.has(position));
      tokens.push({
        type: "letter",
        position,
        char: revealed ? ch : null,
        revealed,
      });
    } else {
      tokens.push({ type: "other", char: ch === " " ? " " : ch });
    }
  }
  return tokens;
}

function summarizeLetters(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.letter, (counts.get(row.letter) || 0) + 1);
  return [...counts.entries()]
    .map(([letter, count]) => ({ letter, count }))
    .sort((a, b) => a.letter.localeCompare(b.letter));
}

/**
 * Full participant state for GET /api/secret-words/me.
 * Never includes the sentence or unrevealed hidden characters while the group
 * is active.
 */
export async function loadMySecretState(supabase, userId) {
  const now = new Date().toISOString();
  const membership = await supabase.selectOne("secret_group_members", {
    select: "group_id,added_at",
    user_id: eq(userId),
  });
  if (!membership) return { in_group: false, server_now: now };

  const group = await supabase.selectOne("secret_groups", { select: "*", id: eq(membership.group_id) });
  if (!group) return { in_group: false, server_now: now };

  const [memberRows, bankRows, revealedRows, rewardRows] = await Promise.all([
    supabase.select("secret_group_members", {
      select: "user_id,added_at",
      group_id: eq(group.id),
      order: "added_at.asc",
    }),
    supabase.select("secret_letter_bank", {
      select: "letter,acquired_at",
      group_id: eq(group.id),
      order: "acquired_at.asc",
    }),
    supabase.select("secret_revealed_positions", {
      select: "position,letter",
      group_id: eq(group.id),
      order: "position.asc",
    }),
    supabase.select("secret_rewards", {
      select: "id,attempt_id,created_at",
      group_id: eq(group.id),
      user_id: eq(userId),
      status: eq("pending"),
      order: "created_at.asc",
    }),
  ]);

  const memberIds = memberRows.map((m) => m.user_id);
  const profiles = memberIds.length
    ? await supabase.select("profiles", {
        select: "id,full_name,username",
        id: inList(memberIds),
      })
    : [];
  const profileMap = new Map(profiles.map((p) => [p.id, p]));

  // Winner may have been removed from the group after winning; load separately.
  let winner = null;
  if (group.won_by) {
    const wp =
      profileMap.get(group.won_by) ||
      (await supabase.selectOne("profiles", {
        select: "id,full_name,username",
        id: eq(group.won_by),
      }));
    if (wp) winner = { id: wp.id, full_name: wp.full_name || "", username: wp.username || "" };
  }

  const members = memberRows.map((m) => ({
    id: m.user_id,
    full_name: profileMap.get(m.user_id)?.full_name || "",
    username: profileMap.get(m.user_id)?.username || "",
    added_at: m.added_at,
  }));

  // Attach session titles to this participant's pending rewards.
  let pendingRewards = [];
  if (rewardRows.length) {
    const attempts = await supabase.select("quiz_attempts", {
      select: "id,session_id",
      id: inList(rewardRows.map((r) => r.attempt_id)),
    });
    const sessionIds = [...new Set(attempts.map((a) => a.session_id))];
    const sessions = sessionIds.length
      ? await supabase.select("quiz_sessions", { select: "id,title", id: inList(sessionIds) })
      : [];
    const sessionMap = new Map(sessions.map((s) => [s.id, s]));
    const attemptMap = new Map(attempts.map((a) => [a.id, a]));
    pendingRewards = rewardRows.map((r) => ({
      id: r.id,
      attempt_id: r.attempt_id,
      created_at: r.created_at,
      session_title: sessionMap.get(attemptMap.get(r.attempt_id)?.session_id)?.title || "",
    }));
  }

  const won = group.status === "won";
  const revealedSet = new Set(revealedRows.map((r) => r.position));
  const tokens = buildTokens(group.secret_sentence, revealedSet, won);
  const letters = summarizeLetters(bankRows);

  const groupOut = {
    id: group.id,
    name: group.name,
    status: group.status,
    won_at: group.won_at,
    won_by: group.won_by,
    winner,
    winning_guess: won ? group.winning_guess || "" : null,
    created_at: group.created_at,
  };
  if (won) groupOut.secret_sentence = group.secret_sentence;

  return {
    server_now: now,
    in_group: true,
    group: groupOut,
    members,
    member_count: members.length,
    bank: {
      total: bankRows.length,
      letters,
      entries: bankRows.map((b) => b.letter),
    },
    revealed: {
      count: revealedRows.length,
      total: countHiddenChars(group.secret_sentence),
      positions: revealedRows,
    },
    tokens,
    pending_rewards: pendingRewards,
    won,
  };
}

/**
 * Minimal reward context attached to an attempt response so the quiz end
 * screen can offer the immediate "new letter / find position" choice.
 * Returns null when this attempt has no claimable pending reward.
 */
export async function loadAttemptRewardInfo(supabase, attemptId, userId) {
  const reward = await supabase.selectOne("secret_rewards", {
    select: "id,group_id",
    attempt_id: eq(attemptId),
    user_id: eq(userId),
    status: eq("pending"),
  });
  if (!reward) return null;

  const group = await supabase.selectOne("secret_groups", {
    select: "id,name,status",
    id: eq(reward.group_id),
  });
  if (!group || group.status !== "active") return null;

  const bank = await supabase.select("secret_letter_bank", {
    select: "letter",
    group_id: eq(group.id),
  });
  const bankLetters = [...new Set(bank.map((b) => b.letter))].sort();

  return {
    reward_id: reward.id,
    group_id: group.id,
    group_name: group.name,
    bank_letters: bankLetters,
  };
}
