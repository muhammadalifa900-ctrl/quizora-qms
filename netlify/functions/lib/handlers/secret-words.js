/* ==========================================================================
   RecliumQuiz — Secret Words API handlers
   Admin: manage groups, secret sentences and admin-assigned members.
   Participant: view shared bank and revealed positions, claim pending quiz
   rewards (new letter or reveal one position of an owned letter), guess the
   sentence.
   ========================================================================== */
import { eq, inList, DbError } from "../supabase.js";
import { HttpError } from "../http.js";
import {
  invalid,
  isUuid,
  oneOf,
  requiredString,
  requiredUuid,
} from "../validation.js";
import { rateLimit, rateLimitKey } from "../rate-limit.js";
import {
  normalizeSecretSentence,
  countHiddenChars,
  loadMySecretState,
} from "../secret-words.js";

const CLAIM_RPC_STATUS = {
  REWARD_NOT_FOUND: 404,
  REWARD_ALREADY_CLAIMED: 409,
  GROUP_ALREADY_WON: 409,
  INVALID_CHOICE: 422,
  INVALID_LETTER: 422,
  LETTER_NOT_IN_BANK: 422,
  NO_UNREVEALED_POSITION: 409,
  LETTER_NOT_IN_SENTENCE: 409,
  SENTENCE_NOT_SET: 409,
  SENTENCE_INVALID: 500,
};

const GUESS_RPC_STATUS = {
  NOT_IN_GROUP: 403,
  INVALID_GUESS: 422,
  SENTENCE_NOT_SET: 409,
};

function throwRpcError(result, statusMap, fallbackMessage) {
  if (result && typeof result === "object" && result.error) {
    throw new HttpError(
      statusMap[result.error] || 400,
      result.error,
      result.message || fallbackMessage
    );
  }
}

function parseGroupName(value) {
  return requiredString(value, "Nama grup", { min: 1, max: 120 });
}

function parseSentence(value) {
  if (typeof value !== "string") throw invalid("Kalimat rahasia wajib diisi.");
  const normalized = normalizeSecretSentence(value);
  if (!normalized) throw invalid("Kalimat rahasia wajib diisi.");
  if (Array.from(normalized).length > 300) throw invalid("Kalimat rahasia maksimal 300 karakter.");
  if (countHiddenChars(normalized) > 20) throw invalid("Kalimat rahasia maksimal 20 huruf/angka.");
  if (countHiddenChars(normalized) < 3) throw invalid("Kalimat rahasia harus memiliki minimal 3 huruf.");
  return normalized;
}

function normalizeLetterGuess(value) {
  if (typeof value !== "string") throw invalid("Pilih satu huruf dari bank huruf.");
  const trimmed = value.trim();
  const chars = Array.from(trimmed);
  if (chars.length !== 1 || !/\p{L}/u.test(chars[0])) {
    throw invalid("Pilih satu huruf yang valid dari bank huruf.");
  }
  return trimmed.toUpperCase();
}

function summarizeLetters(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.letter, (counts.get(row.letter) || 0) + 1);
  return [...counts.entries()]
    .map(([letter, count]) => ({ letter, count }))
    .sort((a, b) => a.letter.localeCompare(b.letter));
}

async function loadGroupOr404(ctx, groupId) {
  if (!isUuid(groupId)) throw new HttpError(404, "GROUP_NOT_FOUND", "Grup Secret Words tidak ditemukan.");
  const group = await ctx.supabase.selectOne("secret_groups", { select: "*", id: eq(groupId) });
  if (!group) throw new HttpError(404, "GROUP_NOT_FOUND", "Grup Secret Words tidak ditemukan.");
  return group;
}

// ===========================================================================
// Participant endpoints
// ===========================================================================

// ---------------------------------------------------------------------------
// GET /api/secret-words/me
// ---------------------------------------------------------------------------
export async function getMyState(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-me", ctx.profile.id), {
    limit: 120,
    windowMs: 60_000,
  });
  return { body: await loadMySecretState(ctx.supabase, ctx.profile.id) };
}

// ---------------------------------------------------------------------------
// POST /api/secret-words/rewards/:id/claim
//   body: { choice: "letter" } | { choice: "position", letter: "A" }
// ---------------------------------------------------------------------------
export async function claimReward(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-claim", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });

  const rewardId = requiredUuid(ctx.params.id, "Hadiah");
  const choice = oneOf(ctx.body?.choice, "Pilihan hadiah", ["letter", "position"]);
  const letter = choice === "position" ? normalizeLetterGuess(ctx.body?.letter) : null;

  const result = await ctx.supabase.rpc("secret_claim_reward", {
    p_reward_id: rewardId,
    p_user_id: ctx.profile.id,
    p_choice: choice,
    p_letter: letter,
  });
  throwRpcError(result, CLAIM_RPC_STATUS, "Hadiah tidak dapat diambil.");
  if (!result || result.ok !== true) {
    throw new HttpError(502, "SECRET_WORDS_ERROR", "Hadiah tidak dapat diambil saat ini.");
  }

  const state = await loadMySecretState(ctx.supabase, ctx.profile.id);
  return {
    body: {
      ok: true,
      claim: {
        reward_id: result.reward_id,
        choice: result.choice,
        letter: result.letter || null,
        position: result.position ?? null,
        revealed_char: result.revealed_char || null,
      },
      state,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/secret-words/guess   { guess }
// ---------------------------------------------------------------------------
export async function guessSentence(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-guess", ctx.profile.id), {
    limit: 20,
    windowMs: 60_000,
  });

  if (typeof ctx.body?.guess !== "string") throw invalid("Tebakan kalimat wajib diisi.");
  const guess = ctx.body.guess.trim();
  if (!guess) throw invalid("Tebakan kalimat wajib diisi.");
  if (Array.from(guess).length > 300) throw invalid("Tebakan kalimat maksimal 300 karakter.");

  const result = await ctx.supabase.rpc("secret_guess_sentence", {
    p_user_id: ctx.profile.id,
    p_guess: guess,
  });
  throwRpcError(result, GUESS_RPC_STATUS, "Tebakan tidak dapat diproses.");
  if (!result || result.ok !== true) {
    throw new HttpError(502, "SECRET_WORDS_ERROR", "Tebakan tidak dapat diproses saat ini.");
  }

  const state = await loadMySecretState(ctx.supabase, ctx.profile.id);
  const body = {
    ok: true,
    correct: Boolean(result.correct),
    already_won: Boolean(result.already_won),
    message: result.correct
      ? result.already_won
        ? "Kalimat rahasia grup ini sudah terpecahkan sebelumnya."
        : "Tebakan tepat! Kalimat rahasia terbuka untuk seluruh grup."
      : result.message || "Belum tepat. Coba lagi.",
    state,
  };
  if (result.correct) body.sentence = result.sentence;
  return { body };
}

// ===========================================================================
// Admin endpoints
// ===========================================================================

// ---------------------------------------------------------------------------
// GET /api/secret-words/groups
// ---------------------------------------------------------------------------
export async function listGroups(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin", ctx.profile.id), {
    limit: 120,
    windowMs: 60_000,
  });

  const [groups, profiles, memberRows, bankRows, revealedRows, rewardRows] = await Promise.all([
    ctx.supabase.select("secret_groups", { select: "*", order: "created_at.desc" }),
    ctx.supabase.select("profiles", {
      select: "id,full_name,email,username,role",
      order: "full_name.asc",
      limit: "1000",
    }),
    ctx.supabase.select("secret_group_members", {
      select: "group_id,user_id,added_at",
      order: "added_at.asc",
    }),
    ctx.supabase.select("secret_letter_bank", {
      select: "group_id,letter,acquired_at",
      order: "acquired_at.asc",
    }),
    ctx.supabase.select("secret_revealed_positions", {
      select: "group_id,position,letter",
      order: "position.asc",
    }),
    ctx.supabase.select("secret_rewards", {
      select: "group_id,user_id,status,choice,created_at,claimed_at",
      order: "created_at.asc",
    }),
  ]);

  const profileMap = new Map(profiles.map((p) => [p.id, p]));
  const membersByGroup = new Map();
  const membershipByUser = new Map();
  for (const m of memberRows) {
    const p = profileMap.get(m.user_id);
    const member = {
      id: m.user_id,
      full_name: p?.full_name || "",
      email: p?.email || "",
      username: p?.username || "",
      added_at: m.added_at,
    };
    if (!membersByGroup.has(m.group_id)) membersByGroup.set(m.group_id, []);
    membersByGroup.get(m.group_id).push(member);
    membershipByUser.set(m.user_id, m.group_id);
  }

  const bankByGroup = new Map();
  for (const b of bankRows) {
    if (!bankByGroup.has(b.group_id)) bankByGroup.set(b.group_id, []);
    bankByGroup.get(b.group_id).push(b);
  }
  const revealedByGroup = new Map();
  for (const r of revealedRows) {
    if (!revealedByGroup.has(r.group_id)) revealedByGroup.set(r.group_id, []);
    revealedByGroup.get(r.group_id).push({ position: r.position, letter: r.letter });
  }
  const rewardsByGroup = new Map();
  for (const r of rewardRows) {
    const cur = rewardsByGroup.get(r.group_id) || { total: 0, pending: 0, claimed: 0, letter_claims: 0, position_claims: 0 };
    cur.total += 1;
    if (r.status === "pending") cur.pending += 1;
    else {
      cur.claimed += 1;
      if (r.choice === "letter") cur.letter_claims += 1;
      if (r.choice === "position") cur.position_claims += 1;
    }
    rewardsByGroup.set(r.group_id, cur);
  }

  const groupItems = groups.map((g) => {
    const bank = bankByGroup.get(g.id) || [];
    const members = membersByGroup.get(g.id) || [];
    const revealed = revealedByGroup.get(g.id) || [];
    const creator = g.created_by ? profileMap.get(g.created_by) : null;
    const winner = g.won_by ? profileMap.get(g.won_by) : null;
    return {
      id: g.id,
      name: g.name,
      secret_sentence: g.secret_sentence,
      status: g.status,
      created_by: g.created_by,
      created_by_name: creator?.full_name || creator?.email || "",
      won_at: g.won_at,
      won_by: g.won_by,
      winning_guess: g.winning_guess,
      winner: winner
        ? { id: winner.id, full_name: winner.full_name || "", email: winner.email || "", username: winner.username || "" }
        : null,
      created_at: g.created_at,
      updated_at: g.updated_at,
      members,
      member_count: members.length,
      bank: {
        total: bank.length,
        letters: summarizeLetters(bank),
        entries: bank.map((b) => b.letter),
      },
      revealed,
      revealed_count: revealed.length,
      total_letters: countHiddenChars(g.secret_sentence),
      rewards: rewardsByGroup.get(g.id) || { total: 0, pending: 0, claimed: 0, letter_claims: 0, position_claims: 0 },
    };
  });

  const groupNameById = new Map(groups.map((g) => [g.id, g.name]));
  const participants = profiles
    .filter((p) => p.role === "user")
    .map((p) => {
      const gid = membershipByUser.get(p.id) || null;
      return {
        id: p.id,
        full_name: p.full_name || "",
        email: p.email || "",
        username: p.username || "",
        group_id: gid,
        group_name: gid ? groupNameById.get(gid) || "" : "",
      };
    });

  return {
    body: {
      server_now: new Date().toISOString(),
      groups: groupItems,
      participants,
    },
  };
}

// ---------------------------------------------------------------------------
// POST /api/secret-words/groups   { name, secret_sentence }
// ---------------------------------------------------------------------------
export async function createGroup(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin-write", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const name = parseGroupName(ctx.body?.name);
  const secretSentence = parseSentence(ctx.body?.secret_sentence);

  const inserted = await ctx.supabase.insert("secret_groups", [
    {
      name,
      secret_sentence: secretSentence,
      created_by: ctx.profile.id,
    },
  ]);
  const row = inserted[0];
  return {
    status: 201,
    body: {
      ok: true,
      group: {
        id: row.id,
        name: row.name,
        secret_sentence: row.secret_sentence,
        status: row.status,
        created_at: row.created_at,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// PUT /api/secret-words/groups/:id   { name?, secret_sentence? }
// ---------------------------------------------------------------------------
export async function updateGroup(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin-write", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const group = await loadGroupOr404(ctx, ctx.params.id);

  const body = ctx.body || {};
  const patch = {};
  let touchesSentence = false;

  if (body.name !== undefined) {
    const name = parseGroupName(body.name);
    if (name !== group.name) patch.name = name;
  }
  if (body.secret_sentence !== undefined) {
    const sentence = parseSentence(body.secret_sentence);
    if (sentence !== group.secret_sentence) {
      touchesSentence = true;
      patch.secret_sentence = sentence;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw invalid("Tidak ada perubahan yang dikirim.");
  }

  if (touchesSentence) {
    if (group.status === "won") {
      throw new HttpError(
        409,
        "SECRET_SENTENCE_LOCKED",
        "Kalimat rahasia tidak dapat diubah karena grup ini sudah selesai."
      );
    }
    const [bank, reward, revealed] = await Promise.all([
      ctx.supabase.selectOne("secret_letter_bank", { select: "id", group_id: eq(group.id) }),
      ctx.supabase.selectOne("secret_rewards", { select: "id", group_id: eq(group.id) }),
      ctx.supabase.selectOne("secret_revealed_positions", { select: "position", group_id: eq(group.id) }),
    ]);
    if (bank || reward || revealed) {
      throw new HttpError(
        409,
        "SECRET_SENTENCE_LOCKED",
        "Kalimat rahasia tidak dapat diubah karena grup sudah memiliki hadiah, bank huruf, atau posisi terbuka."
      );
    }
  }

  let rows;
  try {
    rows = await ctx.supabase.update("secret_groups", { id: group.id }, patch);
  } catch (err) {
    if (err instanceof DbError && err.code === "P0001" && String(err.message || "").includes("SECRET_SENTENCE_LOCKED")) {
      throw new HttpError(409, "SECRET_SENTENCE_LOCKED", "Kalimat rahasia tidak dapat diubah karena grup sudah memiliki aktivitas.");
    }
    throw err;
  }
  const updated = rows[0] || { ...group, ...patch };
  return {
    body: {
      ok: true,
      group: {
        id: updated.id,
        name: updated.name,
        secret_sentence: updated.secret_sentence,
        status: updated.status,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// DELETE /api/secret-words/groups/:id
// ---------------------------------------------------------------------------
export async function deleteGroup(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin-write", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const group = await loadGroupOr404(ctx, ctx.params.id);
  await ctx.supabase.remove("secret_groups", { id: group.id });
  return { body: { ok: true } };
}

// ---------------------------------------------------------------------------
// POST /api/secret-words/groups/:id/members   { user_id }
// ---------------------------------------------------------------------------
export async function addMember(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin-write", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const group = await loadGroupOr404(ctx, ctx.params.id);
  const userId = requiredUuid(ctx.body?.user_id, "Peserta");

  const profile = await ctx.supabase.selectOne("profiles", {
    select: "id,full_name,email,username,role",
    id: eq(userId),
  });
  if (!profile || profile.role !== "user") {
    throw new HttpError(404, "PARTICIPANT_NOT_FOUND", "Peserta tidak ditemukan.");
  }

  const existing = await ctx.supabase.selectOne("secret_group_members", {
    select: "group_id",
    user_id: eq(userId),
  });
  if (existing) {
    if (existing.group_id === group.id) {
      throw new HttpError(409, "ALREADY_MEMBER", "Peserta sudah menjadi anggota grup ini.");
    }
    throw new HttpError(
      409,
      "ALREADY_IN_GROUP",
      "Peserta sudah tergabung di grup Secret Words lain. Keluarkan dulu dari grup tersebut."
    );
  }

  try {
    await ctx.supabase.insert("secret_group_members", [
      { group_id: group.id, user_id: userId, added_by: ctx.profile.id },
    ]);
  } catch (err) {
    if (err instanceof DbError && err.code === "23505") {
      throw new HttpError(409, "ALREADY_IN_GROUP", "Peserta sudah tergabung di grup Secret Words lain.");
    }
    throw err;
  }

  return {
    status: 201,
    body: {
      ok: true,
      member: {
        group_id: group.id,
        user_id: profile.id,
        full_name: profile.full_name || "",
        email: profile.email || "",
        username: profile.username || "",
      },
    },
  };
}

// ---------------------------------------------------------------------------
// DELETE /api/secret-words/groups/:id/members/:userId
// ---------------------------------------------------------------------------
export async function removeMember(ctx) {
  await rateLimit(ctx.supabase, rateLimitKey(ctx.req, "secret-words-admin-write", ctx.profile.id), {
    limit: 60,
    windowMs: 60_000,
  });
  const group = await loadGroupOr404(ctx, ctx.params.id);
  const userId = requiredUuid(ctx.params.userId, "Peserta");

  const membership = await ctx.supabase.selectOne("secret_group_members", {
    select: "user_id",
    group_id: eq(group.id),
    user_id: eq(userId),
  });
  if (!membership) {
    throw new HttpError(404, "MEMBER_NOT_FOUND", "Peserta bukan anggota grup ini.");
  }

  // Cancel only this member's pending rewards; claimed letters/positions stay
  // with the shared group bank/history.
  await ctx.supabase.request("DELETE", "/rest/v1/secret_rewards", {
    query: {
      group_id: eq(group.id),
      user_id: eq(userId),
      status: eq("pending"),
    },
  });
  await ctx.supabase.remove("secret_group_members", { group_id: group.id, user_id: userId });

  return { body: { ok: true } };
}
