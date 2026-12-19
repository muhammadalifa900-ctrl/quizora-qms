# Quizora — Quiz Management System

A full-stack Quiz Management System for running timed online quizzes: an admin dashboard for managing question banks and scheduled/manual sessions, and a participant dashboard for taking quizzes with autosave/restore and server-side grading.

- **Frontend:** static HTML, CSS, vanilla JavaScript (ES modules) — no framework, no build step.
- **Backend:** Netlify Functions (v2, Node.js ESM) exposing a single JSON API at `/api/*`.
- **Database & Auth:** Supabase (PostgreSQL, Auth, PostgREST) with Row Level Security and database functions (RPC) for all critical mutations.
- **UI language:** Indonesian. Code and comments: English.
- **Security:** strict CSP without inline scripts/styles, RBAC, RLS, server-side grading, durable DB-backed rate limiting, race-safe attempt start/submit.

## Features

**Admin**
- Dashboard summary stats (quizzes, sessions, participants, attempts).
- Quiz builder: draft → published, multiple-choice questions, options, answer keys, points, delete protection while referenced by sessions.
- Session management: create sessions (manual or scheduled with open/close times), open/close/cancel, live status display, participant list with attempt state and results.
- Results per session/participant with score, correct count, status, and timestamps.

**Participant**
- Self-registration and login.
- Dashboard with available sessions (open now, upcoming, closed) and personal attempt history.
- Timed quiz page with countdown, autosave per answer batch, autosave/reload restore from the server, submit with confirmation, and automatic expiry handling.
- Result view with score and per-question review after submission.

**Security**
- Participants can only read their own attempts/results; admin routes return `403` for participants and `401` for unauthenticated requests.
- Answer keys are never sent to participants — grading happens in PostgreSQL (`submit_attempt` RPC).
- All attempts/session transitions and mutations are validated server-side, with row locking in RPCs to prevent duplicate attempts and duplicate grading.
- RLS enabled on all application tables; direct PostgREST access with the anon key cannot read other users' data, answer keys, or mutate attempts.
- Rate limiting is stored in PostgreSQL (`public.rate_limits` + `check_rate_limit` RPC), so limits hold across serverless instances.
- Strict security headers and CSP configured in `netlify.toml`.

## Project Structure

```
public/                       Static frontend (HTML/CSS/ES modules)
  index.html                  Login / register page
  user/index.html             Participant dashboard
  quiz.html                   Quiz attempt page
  admin/index.html            Admin dashboard
  css/, js/, assets/
netlify/functions/
  api.mjs                     Netlify Function entry point
  lib/
    app.js, router.js         Route table and dispatch + RBAC
    auth.js, supabase.js      Token verification, PostgREST helpers
    rate-limit.js             DB-backed fixed-window limiter
    handlers/                 Route handlers (auth, quizzes, sessions, attempts, results, profile, dashboard, config)
supabase/
  migrations/                 SQL migrations (schema, functions, RLS, rate limits)
  seed.sql                    Demo seed (published quiz + 2 sessions)
scripts/
  db-apply.mjs                Runner for migrations / seed (uses pg + SUPABASE_DB_URL)
  bootstrap-admin.mjs         Creates/promotes the admin account
  seed-demo.mjs               Applies demo seed and publishes its quiz
  local-server.mjs            Local HTTP server for dev/tests (in-process API + static public/)
  security-test.mjs           Automated security test suite (94 checks)
  load-test.mjs               Real concurrent load + consistency + race test (20 VUs)
netlify.toml                  Publish dir, headers/CSP, function config
```

## Requirements

- Node.js >= 20 (tested with v26.15.0) and npm
- A Supabase project
- Optional for deployment: Netlify CLI (`netlify`) and a Netlify account

## Setup

1. Install dependencies (only dev dependency is `pg`, used by local scripts):

   ```bash
   npm install
   ```

2. Create `.env` from `.env.example` and fill in:

   | Variable | Purpose |
   | --- | --- |
   | `SUPABASE_URL` | Supabase project URL |
   | `SUPABASE_ANON_KEY` | Public anon/publishable key |
   | `SUPABASE_SERVICE_ROLE_KEY` | Secret service role key — **server-side only**, never expose to the browser |
   | `SUPABASE_DB_URL` | Postgres connection string for local scripts (migrations/admin bootstrap) |
   | `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME` | Initial admin account created by `bootstrap-admin` |
   | `BASE_URL` | Target for test scripts (e.g. `http://localhost:8888` or the deployed URL) |

   **Connection string note:** newer Supabase projects are IPv6-only on `db.<ref>.supabase.co`. Use the **Session pooler** connection string instead: `postgresql://postgres.<project-ref>:<url-encoded-password>@aws-0-<region>.pooler.supabase.com:5432/postgres`. Special characters in the password must be URL-encoded.

3. Apply database migrations and seed:

   ```bash
   npm run db-migrate
   npm run db-seed
   npm run bootstrap-admin
   npm run seed-demo
   ```

   - `db-migrate` applies files in `supabase/migrations/` in order and records them in `schema_migrations`.
   - `db-seed` loads `supabase/seed.sql` (sample quiz + sessions, owned by the first admin).
   - `bootstrap-admin` creates the admin auth user (email pre-confirmed) and sets `profiles.role = 'admin'`.
   - `seed-demo` applies the seed and publishes the demo quiz.

4. Supabase Auth settings:
   - Email provider is used for sign-in.
   - Registration is handled by `POST /api/register` on the server, which creates the account with `email_confirm: true` using the service role (so sign-up works without an SMTP provider). The client then signs in with email + password.
   - If you prefer Supabase's hosted confirmation emails, adapt `public/js/api.js` (`signUp`) and the `/api/register` handler accordingly.

## Running Locally

```bash
npm run serve:local
```

Open http://localhost:8888. `scripts/local-server.mjs` serves `public/` and invokes `netlify/functions/api.mjs` in-process, loading `.env` automatically.

> **Why not `netlify dev` for testing?** The Netlify CLI local proxy retries `403`/`404` responses on `.html`/`.htm`/`/index.html` style paths, which rewrites API error responses (e.g. a `403` becomes a `404` JSON from a fallback path) and spawns a fresh worker per request. `serve:local` avoids those artifacts. Production Netlify does not perform that rewrite — the deployed site was verified directly. `npm run dev` (`netlify dev`) is still available for general local development.

## Admin Access

After `npm run bootstrap-admin`, sign in at `/` with `ADMIN_EMAIL` / `ADMIN_PASSWORD` from your `.env`. You will be redirected to `/admin/`. Change the password after first login if the account was created with a shared/initial password.

## Deployment (Netlify)

The project builds with no build command and publishes `public/`; functions live in `netlify/functions`.

1. Link or create a Netlify site for this project (`netlify.toml` at the project root). If a parent directory has a `.netlify/state.json` pointing to another site, make sure this project has its own `.netlify/state.json` (or run `netlify link` inside the project) so deploys never target the wrong site.
2. Set function environment variables on the site:
   - `SUPABASE_URL`
   - `SUPABASE_ANON_KEY`
   - `SUPABASE_SERVICE_ROLE_KEY` (mark as secret; non-development contexts)
   `SUPABASE_DB_URL` is only needed by local scripts and is not required by deployed functions.
3. Disable site access control / SSO login for the site if it is enabled by default (site must be publicly reachable).
4. Deploy:

   ```bash
   npm run deploy
   ```

## Testing

Start the local server (`npm run serve:local`) or point `BASE_URL` at the deployed site, then:

```bash
npm run security-test   # 94 checks: auth, RBAC, IDOR, RLS, answer-key secrecy, grading, session lifecycle, rate limiting
npm run load-test       # 20 concurrent virtual users, consistency checks, race-condition tests
```

Both scripts create their own fixtures (users, quiz, session) and clean them up afterwards unless `SECURITY_TEST_KEEP=1` / `LOAD_TEST_KEEP=1` is set. `load-test` writes measured results to `load-test-results.json` (gitignored).

Latest verified results (2026-12-19):

- Security test: **94/94 passed** against both `http://localhost:8888` and `https://quizora-qms.netlify.app`.
- Load test: **20/20 virtual users completed**, 0/180 failed requests, all 11 consistency checks passed, all 3 race checks passed, on both local and deployed targets.

See [LOAD_TEST_REPORT.md](LOAD_TEST_REPORT.md) for the full measured latency tables and methodology.

## Notes & Limitations

- The deployed API performs several sequential round trips to Supabase (token verification, profile lookup, rate-limit RPC, action RPC). Combined with the distance to the Supabase region (e.g. `eu-west-1`), per-request latency from Indonesia is roughly 0.8–3 seconds under 20 concurrent users. To reduce latency for a specific audience, choose a Supabase region closer to users or use a closer Netlify region/functions deployment; optionally cache short-lived profile lookups.
- The load test is a single-generator test (client and generator on one machine). Results represent 20 concurrent users, not a capacity ceiling for hundreds of users.
- Demo content comes from `supabase/seed.sql`; no mock data is used in application code.
