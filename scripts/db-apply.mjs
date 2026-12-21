#!/usr/bin/env node
/* ==========================================================================
   RecliumQuiz — apply Supabase SQL migrations (and optional demo seed)
   Uses a direct Postgres connection (SUPABASE_DB_URL). Each migration runs in
   its own transaction and is recorded in public.schema_migrations so repeated
   runs are safe. Requires the `pg` dev dependency.

   Usage:
     npm run db-migrate          # apply supabase/migrations/*.sql in order
     npm run db-seed             # also run supabase/seed.sql (idempotent)
   ========================================================================== */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import pg from "pg";
import { PROJECT_ROOT, loadEnv, requireEnv } from "./lib/common.mjs";

loadEnv();
const env = requireEnv(["SUPABASE_DB_URL"]);

const { Client } = pg;
const migrationsDir = resolve(PROJECT_ROOT, "supabase", "migrations");
const seedPath = resolve(PROJECT_ROOT, "supabase", "seed.sql");
const withSeed = process.argv.includes("--seed");

const client = new Client({
  connectionString: env.SUPABASE_DB_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 20_000,
  statement_timeout: 180_000,
  application_name: "recliumquiz-migrate",
});

client.on("notice", (notice) => {
  if (notice?.message) console.log(`[NOTICE] ${notice.message}`);
});

async function runFile(filename, sql) {
  await client.query("begin");
  try {
    await client.query(sql);
    await client.query("insert into public.schema_migrations (filename) values ($1) on conflict (filename) do nothing", [filename]);
    await client.query("commit");
    console.log(`[OK]   ${filename}`);
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  }
}

async function main() {
  console.log("[INFO] Menghubungkan ke database Supabase...");
  await client.connect();
  const who = await client.query("select current_database() as db, current_user as usr, version() as v");
  console.log(`[OK]   Terhubung: db=${who.rows[0].db}, user=${who.rows[0].usr}`);
  console.log(`[INFO] ${who.rows[0].v.split(",")[0]}`);

  await client.query(`
    create table if not exists public.schema_migrations (
      filename text primary key,
      applied_at timestamptz not null default now()
    );
  `);

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (!files.length) throw new Error("Tidak ada file migrasi di supabase/migrations.");

  const applied = new Set(
    (await client.query("select filename from public.schema_migrations")).rows.map((r) => r.filename)
  );

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`[SKIP] ${file} (sudah diterapkan)`);
      continue;
    }
    const sql = readFileSync(resolve(migrationsDir, file), "utf8");
    await runFile(file, sql);
  }

  if (withSeed) {
    console.log("[INFO] Menjalankan seed demo (idempotent)...");
    await client.query("begin");
    try {
      await client.query(readFileSync(seedPath, "utf8"));
      await client.query("commit");
      console.log("[OK]   supabase/seed.sql");
    } catch (err) {
      await client.query("rollback").catch(() => {});
      throw err;
    }
  }

  const tables = await client.query(`
    select table_name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
    order by table_name
  `);
  console.log(`[INFO] Tabel public: ${tables.rows.map((r) => r.table_name).join(", ")}`);
  console.log("[DONE] Migrasi selesai.");
}

try {
  await main();
} catch (err) {
  console.error(`[FAIL] ${err?.message || err}`);
  if (err?.detail) console.error(`       detail: ${err.detail}`);
  if (err?.hint) console.error(`       hint: ${err.hint}`);
  if (err?.position) console.error(`       position: ${err.position}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
