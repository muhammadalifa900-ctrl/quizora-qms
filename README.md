# RecliumQuiz — Quiz Management System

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
- Safety Peserta: participant check-ins (`Aman` / `Butuh Bantuan`), opt-in location sharing state, stale (> 5 min) indicator, last location/accuracy, Google Maps links, filters, search, and 20-second auto-refresh.
- Secret Words: create groups with a secret sentence, assign existing participant accounts (one group per participant), edit the sentence only while the group has no activity, and monitor the shared letter bank, revealed positions, rewards, winners, and members.

**Participant**
- Self-registration with email (required) plus a self-chosen unique username; sign in with either username or email.
- Dashboard with available sessions (open now, upcoming, closed) and personal attempt history.
- Timed quiz page with countdown, autosave per answer batch, autosave/reload restore from the server, submit with confirmation, and automatic expiry handling.
- Result view with score and per-question review after submission.
- Safety Check-in: explicit consent before any location is collected, 30/60/120/240/480-minute sharing windows, automatic ~30-second location updates while the page is open, one-tap stop (coordinates deleted immediately), manual `Saya Aman` / `Butuh Bantuan` check-in without location, and a WhatsApp live-location guide.
- Secret Words: every completed quiz grants one pending reward for the participant's group (claimable on the quiz end screen or the Secret Words page). Claiming a reward either adds a random letter from the secret sentence to the group's shared **Bank Huruf**, or reveals one unrevealed position of a letter already in that bank. The participant view never previews the hidden sentence or its length as letter boxes: hidden characters (both letters **and digits**, max 20) stay hidden, and the page only shows the shared bank letters and revealed position clues. Members can guess the full sentence at any time — wrong guesses have no penalty (rate-limited); a correct guess (case/space-insensitive) wins the group, reveals the full sentence to every member, and voids pending rewards.

**Security**
- Participants can only read their own attempts/results; admin routes return `403` for participants and `401` for unauthenticated requests.
- Answer keys are never sent to participants — grading happens in PostgreSQL (`submit_attempt` RPC).
- All attempts/session transitions and mutations are validated server-side, with row locking in RPCs to prevent duplicate attempts and duplicate grading.
- RLS enabled on all application tables; direct PostgREST access with the anon key cannot read other users' data, answer keys, or mutate attempts.
- Usernames are lowercase, case-insensitively unique, set once at registration, and immutable from the browser (authenticated users are only granted `UPDATE` on `full_name`). `POST /api/login` resolves usernames server-side without exposing account emails and returns generic credential errors.
- Rate limiting is stored in PostgreSQL (`public.rate_limits` + `check_rate_limit` RPC), so limits hold across serverless instances.
- Safety data is consent-first and privacy-minimal: no share without server-side `consent: true`, no location history, coordinates cleared on stop/expiry, admin-only overview, no direct table/RPC access for browsers, and automatic 24-hour retention purge.
- Secret Words tables and RPCs are RLS-enabled with all privileges revoked from `public`, `anon`, and `authenticated`; only the server-side `service_role` can use them after RBAC checks. Reward claiming is server-authoritative and race-safe (group+reward row locks, one reward per attempt, claim-once), and a DB trigger locks the secret sentence once a group has any reward, bank letter, revealed position, or win.
- Strict security headers and CSP configured in `netlify.toml`; `Permissions-Policy` allows geolocation only for self (`geolocation=(self)`).

**Branding & mobile UI**
- RecliumQuiz uses an earthy Kebun Raya Bogor outing palette, with the Reclium logo, SMKN 1 Cibinong partner logo and Hyacie mascot packaged under `public/assets/` (no external image hosts; CSP-friendly).
- Layouts are constrained for mobile (320–430 px): no horizontal page overflow, dialogs stay within the viewport, and the dashboard side navbar opens as a scrollable drawer width-limited to the screen.
- Secret Words participant UI intentionally shows no hidden-sentence preview/letter-box grid and hides both letters and digits until positions are revealed or the group wins.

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
    handlers/                 Route handlers (auth, quizzes, sessions, attempts, results, profile, dashboard, config, safety, secret-words)
supabase/
  migrations/                 SQL migrations (schema, functions, RLS, rate limits, safety, usernames, secret words)
  seed.sql                    Demo seed (published quiz + 2 sessions)
scripts/
  db-apply.mjs                Runner for migrations / seed (uses pg + SUPABASE_DB_URL)
  bootstrap-admin.mjs         Creates/promotes the admin account
  seed-demo.mjs               Applies demo seed and publishes its quiz
  local-server.mjs            Local HTTP server for dev/tests (in-process API + static public/)
  security-test.mjs           Automated security test suite (260 checks, including usernames/login, safety and Secret Words)
  load-test.mjs               Real concurrent load + consistency + race test (20 VUs, includes safety flow)
docs/
  SAFETY_GUIDE.md             Indonesian committee & participant guide (RecliumQuiz + WhatsApp live location)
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
   - Email + password is used for authentication.
   - Registration (`POST /api/register`) requires an email and a self-chosen username, creates the account with `email_confirm: true` using the service role (so sign-up works without an SMTP provider), and stores the normalized username in `profiles`.
   - Sign-in goes through `POST /api/login` with `identifier` = username or email. Usernames are resolved server-side; Supabase Auth verifies the password and returns the session tokens.
   - Existing/legacy accounts without a username (including the admin created by `bootstrap-admin`) continue to sign in with email.
   - If you prefer Supabase's hosted confirmation emails, adapt `public/js/api.js` (`signUp`) and the `/api/register` handler accordingly.

## Running Locally

```bash
npm run serve:local
```

Open http://localhost:8888. `scripts/local-server.mjs` serves `public/` and invokes `netlify/functions/api.mjs` in-process, loading `.env` automatically.

> **Why not `netlify dev` for testing?** The Netlify CLI local proxy retries `403`/`404` responses on `.html`/`.htm`/`/index.html` style paths, which rewrites API error responses (e.g. a `403` becomes a `404` JSON from a fallback path) and spawns a fresh worker per request. `serve:local` avoids those artifacts. Production Netlify does not perform that rewrite — the deployed site was verified directly. `npm run dev` (`netlify dev`) is still available for general local development.

## Admin Access

After `npm run bootstrap-admin`, sign in at `/` with `ADMIN_EMAIL` / `ADMIN_PASSWORD` from your `.env` (admin accounts use email login). You will be redirected to `/admin/`. Change the password after first login if the account was created with a shared/initial password.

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
npm run security-test   # 260 checks: auth/username login, RBAC, IDOR, RLS, answer-key secrecy, grading, session lifecycle, safety consent/privacy/expiry, Secret Words rewards/reveals/20-hidden-char limit/win/lock, rate limiting
npm run load-test       # 20 concurrent virtual users, quiz + safety flows, consistency checks, race-condition tests
```

Both scripts create their own fixtures (users, quiz, session) and clean them up afterwards unless `SECURITY_TEST_KEEP=1` / `LOAD_TEST_KEEP=1` is set. `load-test` writes measured results to `load-test-results.json` (gitignored).

Latest verified results (2026-12-21, deploy `6b28e571cc1438cee3ff98e0`; the live URL remains `https://quizora-qms.netlify.app`):

- Security test: **260/260 passed** against both `http://localhost:8888` and `https://quizora-qms.netlify.app` (includes the Secret Words admin/member/reward/reveal/guess/win/lock/cleanup/IDOR/RLS suite, hidden digit+letter token checks, and the 20-hidden-character limit enforced by both API and DB constraint).
- Secret Words & mobile UI smoke test (headless Edge CDP, local and deployed): **46/46 passed on both targets** for RecliumQuiz branding + event assets (Reclium logo, SMKN 1 Cibinong logo, Hyacie mascot), participant active view with no sentence/letter-box preview and hidden digits, full-sentence win reveal, admin sentence preview/20-char hint, 16px mobile form controls (no iOS focus zoom), and no horizontal overflow or sidebar cutoff at 320/360/390/430 px across auth, participant and all admin views.
- Secret Words UI smoke test (in-app browser, local, earlier letter-box build): **11/11 passed** for admin group create/edit/delete/member assignment and participant Secret Words flows, wrong guess (no penalty), normalized correct guess win/reveal, and admin winner/lock display.
- Load test (2026-12-20, deploy `6b2734efabb0f3d0266ea7da`): **20/20 virtual users completed**, 0/260 failed requests, 13/13 consistency checks passed, 3/3 race checks passed, on both local and deployed targets.
- Auth UI smoke test (headless Edge, local and deployed): **10/10 passed** for registration with username + email, duplicate-username handling, username login, email login, and wrong-password feedback.
- Safety UI smoke test (headless Edge + mocked GPS, local): **14/14 passed** for participant share/stop/check-in and admin overview/maps/cleanup flows.
- Live load phase: 17.99 s, 14.45 req/s; p50 1151 ms, p95 2031 ms, p99 2394 ms, max 2667 ms.

See [LOAD_TEST_REPORT.md](LOAD_TEST_REPORT.md) for the full measured latency tables and methodology, and [docs/SAFETY_GUIDE.md](docs/SAFETY_GUIDE.md) for the outing safety SOP and WhatsApp live-location guide.

## Notes & Limitations

- The deployed API performs several sequential round trips to Supabase (token verification, profile lookup, rate-limit RPC, action RPC). Combined with the distance to the Supabase region (e.g. `eu-west-1`), per-request latency from Indonesia is roughly 0.8–3 seconds under 20 concurrent users. To reduce latency for a specific audience, choose a Supabase region closer to users or use a closer Netlify region/functions deployment; optionally cache short-lived profile lookups.
- The load test is a single-generator test (client and generator on one machine). Results represent 20 concurrent users, not a capacity ceiling for hundreds of users.
- Browser geolocation works only over HTTPS/localhost, requires a user gesture and permission, and updates only while the RecliumQuiz page is open and visible. It cannot track a locked, offline, or lost phone. Use the WhatsApp/Google Maps live-location fallback and roll call described in `docs/SAFETY_GUIDE.md`.
- Safety location is stored as a single latest point only (no history), is never included in check-in requests, and is cleared on stop/expiry with a 24-hour retention purge.
- Demo content comes from `supabase/seed.sql`; no mock data is used in application code.
