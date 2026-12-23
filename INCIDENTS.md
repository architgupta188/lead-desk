# Incidents Report — Lead Desk

All six reported production issues were investigated against the original Lead Desk `1.4.0` codebase, reproduced with failing regression tests before changes, fixed with minimal targeted edits preserving the existing architecture (React + Express + SQLite + Vite + `node:test`), and verified against the full test suite and production build.

---

### Incident 1: Late-night leads missing from daily summary

**Reported issue:**
Leads that come in late at night are missing from the next morning's summary.

**Investigation:**
Inspected `server/lib/digest.js` (`digestWindow` and `runDigest`), `server/app.js` (`POST /api/internal/digest`), `server/migrations/001_init.sql` (`leads.created_at` default format), `web/src/api.js` (`formatIST`), and the production notes in `README.md`.

**Root cause:**
1. In `server/lib/digest.js`, `digestWindow` constructed the start of the reporting day without a timezone offset:
   `const start = new Date(\`${ymd}T00:00:00\`);`
   while constructing the end with `+05:30`:
   `const end = new Date(\`${ymd}T23:59:59.999+05:30\`);`
   An ISO date-time string without an explicit offset is parsed in the Node.js process local timezone (`TZ`). Although `README.md` assumed AWS Lambda in `ap-south-1` runs in IST, Lambda executes in `UTC` by default. Under `TZ=UTC`, `start` evaluated to `00:00:00Z` (`05:30 IST`), silently dropping all leads received between `00:00:00 IST` and `05:29:59.999 IST` (late-night / post-midnight IST enquiries). Under timezones behind UTC (e.g., `America/New_York`), even more of the day was dropped.
2. Additionally, `runDigest` queried `created_at <= end.toISOString()` (`...T18:29:59.999Z`). In ASCII comparison, `'.'` (46) sorts before `'Z'` (90), so any timestamp without fractional milliseconds at `23:59:59 IST` (`...T18:29:59Z`) would fail `<= ...18:29:59.999Z`.

**Fix implemented:**
- In `server/lib/digest.js`:
  - Added reusable timezone-independent helpers `istDateYmd(date)` and `istDayWindow(ymd)` using a fixed `+05:30` IST offset (`IST_OFFSET_MS`).
  - Updated `digestWindow(now)` to derive both `start` (`T00:00:00.000+05:30`), `end` (`T23:59:59.999+05:30`), and `nextDayStart` (`start + 24h`) explicitly in IST regardless of server `TZ`.
  - Updated `runDigest` to use the half-open interval `created_at >= ? AND created_at < ?` with `[start.toISOString(), nextDayStart.toISOString())`.

**Testing:**
Added `test/digest.test.js`, executing `digestWindow` and `runDigest` in subprocesses under `TZ=UTC`, `TZ=America/New_York`, and `TZ=Asia/Kolkata` with leads spanning `23:59:59.999 IST` (previous day, excluded), `00:00:00.000 IST`, `00:15:00.000 IST`, `05:29:59.999 IST`, `23:59:59 IST` (without ms), `23:59:59.999 IST`, and `00:00:00.000 IST` (next day, excluded), plus leap-day rollover (`2024-03-01` -> `2024-02-29`). Failed before the fix under non-IST timezones; passes after the fix across all three timezones.

**Impact:**
Daily summaries accurately include the complete 24-hour IST reporting day regardless of server region, runtime `TZ`, or fractional-second timestamp formatting.

---

### Incident 2: Leads today counter resets to zero

**Reported issue:**
The "Leads today" counter sometimes drops back to zero on the live site, while working fine on a developer's laptop.

**Investigation:**
Inspected `server/app.js` (`leadsToday`, `counterDay`, `POST /api/leads`, `GET /api/stats`), `server/db.js`, `server/index.js`, `server/migrate.js`, `server/seed.js`, `web/src/Dashboard.jsx`, and the production notes in `README.md` (multi-instance AWS Lambda lifecycle).

**Root cause:**
`server/app.js` stored `leadsToday` and `counterDay` in process-local JavaScript memory inside `createApp()`. In production on AWS Lambda, multiple API copies run concurrently and idle copies are frozen or shut down. Every cold start reset `leadsToday` to `0`, and warm copies tracked separate partial counts. Secondary issues in the same logic:
1. `counterDay` used `clock().toDateString()` (process local timezone instead of IST).
2. Day rollover only ran during `POST /api/leads`, so `GET /api/stats` kept showing yesterday's count until a new lead arrived.
3. Pre-existing or seeded leads in SQLite were ignored after startup.
4. `server/index.js`, `server/migrate.js`, and `server/seed.js` defaulted `DB_PATH` to a relative `'data/lead-desk.db'` path dependent on the working directory, and `openDb()` did not create missing parent directories.

**Fix implemented:**
- Removed in-memory `leadsToday` and `counterDay` from `server/app.js`.
- Updated `GET /api/stats` to query SQLite directly for leads within the current IST calendar day (`[start, nextDayStart)` via `istDayWindow(istDateYmd(clock()))`).
- Updated `POST /api/leads` to pass `clock().toISOString()` explicitly for `created_at`, keeping writes and reads consistent under clock injection.
- In `server/db.js`, exported `DEFAULT_DB_PATH` resolved relative to the repository root (`data/lead-desk.db`) and added `mkdirSync(dirname(path), { recursive: true })` for non-`:memory:` database paths. Updated `server/index.js`, `server/migrate.js`, and `server/seed.js` to use `DEFAULT_DB_PATH`.
- Added `idx_leads_created_at` in `server/migrations/005_leads_notes_indexes.sql` to keep the count query fast.

**Testing:**
Added `test/stats.test.js`:
1. Two separate `createApp()` instances sharing the same database: creating a lead on instance A immediately reports `leadsToday: 1` on instance B.
2. Pre-existing leads in SQLite are counted immediately on startup, and advancing `clock()` past IST midnight with no new `POST` requests rolls `leadsToday` back to `0`.
Both tests failed against the original code (`0 !== 1`) and pass after the fix.

**Impact:**
"Leads today" is now stateless across Lambda instances and cold starts, always reflects persisted database state, and rolls over accurately at IST midnight.

> **Deployment note:** Production already uses a hosted SQLite service, so this fix resolves the reset across Lambda instances. If any environment instead runs with a local file-based SQLite database, `DB_PATH` must point to a persistent mounted volume (not ephemeral `/tmp` or container storage). Documented in `README.md`.

---

### Incident 3: Leads list takes several seconds to load

**Reported issue:**
The leads list takes several seconds to load now that there are a few hundred leads.

**Investigation:**
Inspected `server/app.js` (`GET /api/leads`), `server/lib/access.js`, `server/migrations/001_init.sql`–`003_notes_content.sql`, `server/seed.js`, `web/src/LeadList.jsx`, and the production notes in `README.md` (hosted SQLite with ~10 ms network round trip per query).

**Root cause:**
`GET /api/leads` had an N+1 query loop inside `leads.map(...)`:
- 1 query for `requireUser` (`SELECT * FROM users WHERE id = ?`)
- 1 query to fetch all visible leads (`SELECT * FROM leads WHERE ... ORDER BY created_at DESC`)
- Up to 2 queries **per lead**:
  - `SELECT name FROM users WHERE id = ?` (whenever `owner_id` was non-null)
  - `SELECT COUNT(*) AS count FROM notes WHERE lead_id = ?` (for every lead)

With the seeded 400-lead dataset, an admin request executed **669 SQL queries** (and up to 802 in the worst case), taking ~6.7–8.0 seconds at 10 ms per round trip. In addition, there were no secondary indexes on `notes(lead_id)` or `leads(created_at)` / `leads(team, created_at)`.

**Fix implemented:**
- Replaced the N+1 loop in `server/app.js` (`GET /api/leads`) with a single SQL query using `LEFT JOIN users` and a derived-table aggregation `LEFT JOIN (SELECT lead_id, COUNT(*) AS count FROM notes GROUP BY lead_id) n ON n.lead_id = leads.id`, preserving `owner_name: null` for unassigned leads, `notes_count: 0` for leads without notes, `created_at DESC` ordering, and the exact JSON array contract expected by `web/src/LeadList.jsx`.
- Added `server/migrations/005_leads_notes_indexes.sql` creating:
  - `idx_notes_lead_id` on `notes(lead_id)`
  - `idx_leads_created_at` on `leads(created_at DESC)`
  - `idx_leads_team_created_at` on `leads(team, created_at DESC)`

**Testing:**
Added `test/performance.test.js`, wrapping `db.prepare` to count executed SQL statements over 400 leads.
- Before fix: failed with `Expected 2 SQL queries (auth + leads list), got 669`.
- After fix: passes with exactly **2 SQL queries** total (1 auth query + 1 lead list query) for both `admin` (400 leads) and `member`, and verifies exact ordering, `owner_name`, and `notes_count` values.
Verified `EXPLAIN QUERY PLAN` on SQLite:
- Admin query uses `SCAN notes USING COVERING INDEX idx_notes_lead_id` and `SCAN leads USING INDEX idx_leads_created_at` with no temp B-tree for `ORDER BY`.
- Member/manager query uses `SEARCH leads USING INDEX idx_leads_team_created_at (team=?)` with no temp B-tree for `ORDER BY`.

**Impact:**
Reduces network round trips per `GET /api/leads` request from `O(N)` (669 for 400 leads, ~6.7 s) to `O(1)` (2 total, ~20 ms at 10 ms/query).

---

### Incident 4: Sales manager can see Accounts team leads

**Reported issue:**
A sales manager reports she can see leads belonging to the Accounts team.

**Investigation:**
Inspected `server/lib/access.js`, all routes in `server/app.js` (`GET /api/leads`, `GET /api/leads/:id`, `POST /api/leads/:id/notes`, `POST /api/leads`, `GET /api/stats`, `GET /api/users`, `POST /api/internal/digest`), and the frontend API client/components in `web/src/`.

**Root cause:**
1. In `server/lib/access.js`, `leadScope(user)` grouped managers with admins:
   `if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };`
   so managers saw leads from every team instead of only `leads.team = user.team`. Unknown roles also implicitly fell through to the `member` query instead of failing closed.
2. In `server/app.js`, neither `GET /api/leads/:id` nor `POST /api/leads/:id/notes` checked `leadScope(req.user)` at all (BOLA/IDOR): any signed-in user could read any lead's details and notes or post notes onto any lead in another team by ID.
3. `currentUser(req)` and `:id` routes parsed IDs with permissive `Number(...)` instead of strict positive-integer validation.
4. `POST /api/leads/:id/notes` validated note body text before checking whether the target lead existed/was accessible.

**Fix implemented:**
- Updated `server/lib/access.js`:
  - `admin`: `1 = 1` (all leads)
  - `manager`: `leads.team = ?` (own team only)
  - `member`: `leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`
  - Any unknown/missing role fails closed with `1 = 0`.
  - Added `findAccessibleLead(db, user, leadId)` to enforce `leadScope` in a single scoped SQL query.
- Updated `server/app.js`:
  - Added `parsePositiveInt(value)` used strictly for `x-user-id` and `:id` route parameters.
  - Enforced `findAccessibleLead` on both `GET /api/leads/:id` and `POST /api/leads/:id/notes`, returning `404 { error: 'Lead not found' }` when a lead does not exist or is outside the user's scope (avoiding existence disclosure and keeping it a single DB query).
  - Checked authorization before validating note body text in `POST /api/leads/:id/notes`.

**Testing:**
Added `test/access.test.js` covering:
- Sales manager and Accounts manager listing, detail access, and note creation (same-team allowed; cross-team denied with `404` and zero notes inserted).
- Sales member access (own + unassigned in own team allowed; other member's and other team's leads denied).
- Admin cross-team access preserved.
- Malformed `x-user-id` (`-1`, `1.5`, `abc`, missing) rejected with `401`, and malformed `:id` (`abc`, `-5`, `1.5`) rejected with `404`.
Failed against original code (sales manager received leads `[1, 2, 3, 4, 5]` instead of `[1, 2, 3]`; member received `200` on denied lead); passes after the fix.

**Impact:**
Team- and ownership-level access control is enforced consistently server-side on all authenticated lead endpoints.

> **Additional security observation:** `POST /api/internal/digest` currently has no authentication because both the scheduler (`README.md`) and `Dashboard.jsx` call it directly without credentials. We intentionally did not break that existing contract without coordinated scheduler/UI changes, and recommend protecting it with an internal shared secret header in production.

---

### Incident 5: Lead notes show up empty after migration

**Reported issue:**
After the latest database migration, notes on every lead show up empty.

**Investigation:**
Inspected `server/migrations/002_notes.sql`, `server/migrations/003_notes_content.sql`, `server/db.js`, `server/seed.js`, `server/app.js` (`GET /api/leads/:id` and `POST /api/leads/:id/notes`), and `README.md` (migrations `001`–`003` already applied in production and must not be edited).

**Root cause:**
1. `server/migrations/003_notes_content.sql` added `content TEXT` (defaulting existing rows to `NULL`) and then ran an inverted backfill condition:
   `UPDATE notes SET content = body WHERE content IS NOT NULL;`
   This matched **0** existing rows, leaving `content = NULL` on every note created before migration `003`.
2. `server/seed.js` ran `migrate(db)` first and then executed:
   `INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)`
   omitting `content`, so newly seeded notes also had `content = NULL`.
3. `GET /api/leads/:id` reads `notes.content AS text`, so every migrated and seeded note rendered empty in the UI.

**Fix implemented:**
- Left `server/migrations/003_notes_content.sql` untouched per the migration immutability rule (`schema_migrations` never re-runs applied files).
- Added a new migration `server/migrations/004_backfill_notes_content.sql`:
  `UPDATE notes SET content = body WHERE content IS NULL AND body IS NOT NULL;`
  This restores missing `content` without overwriting any note whose `content` is already populated, and runs atomically inside `migrate()`'s transaction.
- Updated `server/seed.js` to insert both `body` and `content` for seeded notes.

**Testing:**
Added `test/migration.test.js`:
1. Applies migrations `001`–`003`, inserts a legacy note (`content = NULL`) and an updated note (`content = 'Updated content'`), runs `migrate(db)`, verifies the legacy note is backfilled while the updated note is preserved, and confirms re-running `migrate(db)` is a no-op (`[]`).
2. Verifies `GET /api/leads/:id` returns non-empty text for newly created notes.
3. Verifies `seed.js` populates `content`, and confirmed on a freshly seeded DB that all 399 notes have non-null `content`.
Failed against original code; passes after the fix.

**Impact:**
Recovers all existing note text left `NULL` by migration `003` in production and ensures fresh seeded databases and new notes always store non-empty `content`.

---

### Incident 6: Duplicate leads and duplicate thank-you emails

**Reported issue:**
Some people receive the thank-you message twice, and their lead appears twice in the list.

**Investigation:**
Inspected `server/app.js` (`POST /api/leads`), `server/migrations/001_init.sql` (`leads.submission_id`), `server/lib/mailer.js`, `web/src/EnquiryForm.jsx`, and `README.md` (mobile users on slow connections double-tapping Send; multi-instance Lambda).

**Root cause:**
1. Although `leads.submission_id` already existed and `web/src/EnquiryForm.jsx` sent a UUID per form submission, `server/migrations/001_init.sql` defined **no `UNIQUE` constraint or index** on `submission_id`.
2. `server/app.js` called `await mailer.send(...)` **before** inserting into `leads`. Even a pre-insert `SELECT` check would suffer a TOCTOU race condition during the async email call, allowing concurrent double-taps (or requests routed to different Lambda instances) to send multiple emails and insert multiple rows.
3. Blank/whitespace `submission_id` strings were stored literally instead of normalized to `NULL`.
4. `web/src/EnquiryForm.jsx` did not disable the submit button or guard against overlapping submissions while a request was in flight.

**Fix implemented:**
- Added `server/migrations/006_unique_submission_id.sql` (without editing `001_init.sql`):
  1. Normalizes blank/whitespace `submission_id` values to `NULL`.
  2. Clears `submission_id` on any pre-existing duplicate rows except the earliest (`MIN(id)`), preserving historical lead rows and avoiding foreign-key violations from `notes.lead_id`.
  3. Creates partial unique index `idx_leads_submission_id` on `leads (submission_id) WHERE submission_id IS NOT NULL`.
- Updated `server/app.js` (`POST /api/leads`):
  1. Validates `name`, `email`, and `message` first.
  2. Normalizes `submission_id` (trimmed non-empty string or `null`).
  3. Inserts into `leads` **first** (atomically enforced by SQLite's unique index across concurrent requests and multiple Lambda instances).
  4. Catches SQLite `UNIQUE` constraint errors (`errcode === 2067` / `UNIQUE constraint failed`) for non-null `submission_id`, looks up the existing lead `id`, and returns `200 { id, duplicate: true }` **without** sending another thank-you email.
  5. Calls `await mailer.send(...)` only after the insert succeeds. Mailer errors after commit are logged rather than returning `5xx` (preventing clients from retrying under a new `submission_id` and creating a duplicate lead; note the tradeoff that a transient email outage would require retry/outbox monitoring).
- Updated `web/src/EnquiryForm.jsx` with a `submitting` state guard and disabled button while sending as defense-in-depth, keeping `submissionId` unchanged on error retries and rotating it only on success.

**Testing:**
Added `test/dedupe.test.js`:
1. Sequential duplicate `submission_id` -> 1st returns `201`, 2nd returns `200 { id, duplicate: true }`, 1 lead row, 1 outbox row, `leadsToday === 1`.
2. 5 concurrent duplicate requests (`Promise.all`) -> exactly 1 `201` and 4 `200`s with the same `id`, 1 lead row, 1 outbox row, `leadsToday === 1`.
3. Omitted, `null`, `""`, and `"   "` `submission_id` values all succeed (`201`) as distinct leads with `NULL` stored in `submission_id`.
4. Dirty pre-existing DB migration test with duplicate `submission_id` rows (and a note referencing the duplicate row) plus blank strings -> migration `006` succeeds without `UNIQUE` or `FOREIGN KEY` errors, preserves all rows and notes, and enforces uniqueness for future inserts.
Failed against original code (`201 !== 200`, `5 !== 1` on concurrent requests); passes after the fix.

**Impact:**
Eliminates accidental duplicate leads and duplicate thank-you emails under double-taps, retries, and concurrent Lambda invocations, while allowing separate leads without a `submission_id` to be submitted normally.
