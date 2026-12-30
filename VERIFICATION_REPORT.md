# P0 Implementation & CI Failure Remediation Report (`dev/clinical-reliability-v2`)

**Audited Failed CI Commit:** `708b6e8` (`GitHub Actions Run #61`, Run ID `52714109031`, Job `verify` `163143304860`)  
**Main Branch:** `b87b17b` (untouched; no merge, no push, no production deployment)  
**Verification Date (UTC):** 2026-12-30  

---

## 1. GitHub Actions Run #61 Failure Analysis (`52714109031`)

* **Run URL:** `https://github.com/Sritheeagle/clinic-appointment--dashboard/actions/runs/52714109031`
* **Job Outcomes on Commit `708b6e8`:**
  * `verify` (`163143304860`): Steps `[1]..[7]` = `success` (including `Install`, `Generate Prisma client`, `Run unit tests`); Step `[8] Run isolated end-to-end workflow` = `failure` (`exit 1`); Steps `[9] Lint and build` & `[10] Docker` = `skipped`.
  * `deploy` (`163143783338`): `skipped`.
* **Exact Failing Assertion (`scripts/e2e.js:513:12`):**
  ```text
  AssertionError [ERR_ASSERTION]: Queue API and appointments API must return identical server-derived ETA.
      code: 'ERR_ASSERTION'
      operator: 'strictEqual'
      actual:   1798688718442
      expected: 1798688718474
  ```
* **Root Cause (32 ms drift + stale read preference):**
  1. [server/appointment-routes.ts](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/server/appointment-routes.ts#L999) (`GET /api/appointments`) returned `entry.estimatedStartTime ?? entryProj.estimatedStartTime`, preferring the stale persisted `estimatedStartTime` written during `POST /api/doctor/records` (`recalculateQueue` at `.442 ms`) instead of the live projection, whereas `GET /api/queue/today` returned `proj?.estimatedStartTime ?? appointment.estimatedStartTime` computed at `.474 ms` (`32 ms` later).
  2. [server/queue.ts](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/server/queue.ts#L163-L355) (`getDoctorSessionSnapshot` & `computeDoctorQueueProjection`) computed `estimatedStartTime = new Date(baseClockMs + waitMinutes * 60_000)` from unquantized millisecond `now.getTime()`, leaking sub-second millisecond offsets across consecutive API calls.
  3. Additionally, [migration.sql](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/prisma/migrations/20261229183000_clinic_p0_blocker_fixes/migration.sql) lacked non-destructive duplicate-slot conflict preservation when upgrading dirty migration-15 databases that already had overlapping `(doctor_id, start_time)` active rows.

* **Root Fix Applied (No Tests Disabled or Weakened):**
  * [server/appointment-routes.ts](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/server/appointment-routes.ts#L999): Changed `GET /api/appointments` to return `entryProj.estimatedStartTime ?? entry.estimatedStartTime` symmetrically with `GET /api/queue/today`.
  * [server/queue.ts](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/server/queue.ts#L163-L355): Aligned projection clocks to exact minute boundaries (`alignedNowMs = Math.floor(now.getTime() / 60_000) * 60_000`), removing millisecond jitter between `POST /api/doctor/records`, `GET /api/queue/today`, and `GET /api/appointments`.
  * [migration.sql](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/prisma/migrations/20261229183000_clinic_p0_blocker_fixes/migration.sql): Added help-desk `clinic_id` user backfill plus non-destructive conflict preservation (`is_unreserved_walk_in = true`, `disruption_reason = 'PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT'`, `PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT` state event in `clinic_appointment_state_events`) before creating `clinic_appointments_active_slot_unique`.
  * [server/p0-acceptance.test.js](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/server/p0-acceptance.test.js): Added `P0-17` regression test asserting zero millisecond drift and strict `estimatedStartTime` parity across `/api/appointments`, `/api/queue/today`, stale DB overrides, and all 4 roles.

---

## 2. Verification Gates & Status Summary

| Gate | Status | Executed Evidence |
| --- | --- | --- |
| **Lint & Build (`oxlint`, `prisma generate`, `tsc`, `vite build`)** | **`PASS`** | `npm run lint` (`exit 0`, 0 errors / 3 warnings), `npm run build` (`exit 0`, 1.30s Vite bundle). |
| **Unit & P0 Acceptance Suite (`npm test`)** | **`PASS`** | **69 / 69 PASS**, 0 fail, 0 skipped (`exit 0`), including new `P0-17` ETA parity & `P0-13..P0-16` suites. |
| **Migration 16 — Clean Install (Empty DB -> 1..16)** | **`PASS`** | Applied all 16 migrations to empty `clinic_mig_clean` (Neon PG 16.16); `prisma migrate status` reports up to date (`exit 0`). |
| **Migration 16 — Dirty Upgrade (Seeded Migration 15 -> 16)** | **`PASS`** | Seeded overlapping active `WEB` + `WALKIN` pair + Clinic B help-desk ticket into `clinic_mig_upgrade`; `prisma migrate deploy` preserved `2/2` rows (`0` deletions), flagged conflict via `PRE_MIGRATION_DUPLICATE_SLOT_CONFLICT`, backfilled `clinic_id`, and rejected post-migration duplicate reserved inserts (`exit 0`). |
| **Real PostgreSQL P0 + Run #61 E2E Parity (`p0-pg-reverify.mjs`)** | **`PASS`** | Executed on isolated Neon PG 16.16 (`clinic_p0_e2e_qa`, `Asia/Kolkata`, Node `v24.22.1`): P0-1 concurrency `[201,409,409]`, future-session anchoring (`2026-12-31T04:00:00.000Z` exact parity `tApptAfter === tQueueAfter`), same-day completion ETA shrink (`09:21:00Z -> 09:07:00Z` with 45ms sequential parity), 4-role sync, P0-3 10-probe cross-clinic denial, P0-4 non-paid emergency guidance (`exit 0`). |
| **4-Role Synthetic UI Walkthrough (`capture-dashboards.mjs`)** | **`PASS`** | Booking ID `eaf98db6-6872-4902-b4f2-78f7f21ea478` (`Token #1`): verified synchronized Token `#1` & ETA across Patient, Reception, Doctor, and Admin dashboards with `0` browser runtime errors (`exit 0`). |
| **Local Docker / Remote CI PG 17 & Container Build** | **`PASS` *(CI Run #62)* / `BLOCKED` *(Local Host)*** | GitHub Actions Run `#62` (`52719160004` on `67cfbde`) completed **`verify`** (`1m 37s`): Unit tests (`69/69`), PG 17 isolated E2E (`exit 0`, all 16 migrations + 5 suites PASS), `Lint and build`, and `Build, test, and lint in Docker` (`51s`). `deploy` job was **skipped**. (Docker Desktop daemon remains offline on the local Windows workstation.) |

---

## 3. Separate External Integration, Staging Webhook & Migration 16 Audit Findings

1. **`BLOCKED` — Razorpay Test Mode Live Checkout, Webhook & Refund Verification:**
   * **Existing Test Webhook Targets Production (`STOPPED` before modifying):** [vercel.json](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/vercel.json#L55-L57) proxies `/api/*` for `clinic.srivoratech.in` to `https://carepoint-clinic-rpdg.onrender.com`, and `GET https://carepoint-clinic-rpdg.onrender.com/api/clinic/config` + `GET https://clinic.srivoratech.in/api/clinic/config` both return `404` (`main @ b87b17b`). Thus Razorpay Test Mode webhook `U9cDxJ3lKooTLH` (`https://carepoint-clinic-rpdg.onrender.com/api/webhooks/razorpay`, `Enabled`, missing refund events) currently targets **production**, not isolated staging. No webhook was modified.
   * **API Key Mismatch (`HTTP 401`):** Razorpay Dashboard **Test Mode** active key is `rzp_test_U9awjwQStWU6B5` (2 masked secrets: `carepoint-test-active`, `carepoint-render-test`), whereas local `.env` still holds `rzp_test_U9av4...` (`HTTP 401 Authentication failed` on `POST https://api.razorpay.com/v1/orders`) and lacks `RAZORPAY_WEBHOOK_SECRET`. Existing keys were left intact; live Test checkout/webhook/refund verification awaits explicit approval to provision an isolated staging webhook URL + Test secret.
2. **`BLOCKED` / `PARTIAL` — Meta WhatsApp Business Sandbox Verification:** Outbound messages remain in `WHATSAPP_SIMULATED_MODE=true` until separate sandbox recipient approval (`+91 91820 30946` vs `+91 98664 34947`) and `META_ACCESS_TOKEN` / `META_VERIFY_TOKEN` / `META_APP_SECRET` setup.
3. **`ACTION REQUIRED (FOR REVIEW)` — Migration 16 (`20261229183000_clinic_p0_blocker_fixes`) Checksum Drift on Persistent Neon Staging DBs:**
   * Three historical checksums exist (`65778862...` Dec 29 draft, `4c38e025...` `708b6e8`, `0d95f706...` `67cfbde`). `main` (`b87b17b`) only contains migrations `1..14`.
   * Read-only inspection on `steep-art-77136749`: **`neondb`** applied `65778862...` and is **missing** `walk_in_daily_capacity`, `is_unreserved_walk_in`, and `clinic_help_desk_tickets.clinic_id` (`SQLSTATE 42703` when querying `is_unreserved_walk_in`), while **`clinic_p0_e2e_qa`** applied `4c38e025...` (`0` appts, `2` unlinked help-desk tickets); both falsely pass `prisma migrate status` as `up to date` because migration names match. Zero `_prisma_migrations` edits or resets were performed; a forward-only Reconciliation Migration 17 proposal is documented in [TEST_RESULTS.txt](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/TEST_RESULTS.txt) for review.
4. **`PENDING` — Operational Sign-Off:** Clinic owner + head receptionist walkthrough sign-off and 3-session pilot baseline remain pending before any real-clinic pilot.

## 4. Overall Readiness Verdicts

* **CI / Synthetic / Isolated PG Staging Readiness:** **`READY FOR STAGING SANDBOX SETUP`** (GitHub Actions CI Run `#62` green across PG 17 E2E & Docker, unit suite `69/69` pass, and clean/dirty Migration 16 upgrades pass).
* **Real-Clinic Pilot Readiness:** **`NOT READY` (`BLOCKED` on Live Razorpay Test Mode Keys, Live Meta WhatsApp Sandbox Credentials, and Human Owner/Receptionist Sign-Off).**

---

## 5. Four-Role Synthetic UAT Screenshots (Post CI-Fix, Booking `eaf98db6-6872-4902-b4f2-78f7f21ea478`, Token `#1`)

* [Patient Dashboard](file:///C:/Users/rajub/.gemini/antigravity/brain/0aaa57e5-103e-4bd5-acf5-01a2cd5cf924/screenshots/ci-fix/01-patient-dashboard.png)
* [Reception Dashboard](file:///C:/Users/rajub/.gemini/antigravity/brain/0aaa57e5-103e-4bd5-acf5-01a2cd5cf924/screenshots/ci-fix/02-reception-dashboard.png)
* [Doctor Dashboard](file:///C:/Users/rajub/.gemini/antigravity/brain/0aaa57e5-103e-4bd5-acf5-01a2cd5cf924/screenshots/ci-fix/03-doctor-dashboard.png)
* [Admin Dashboard](file:///C:/Users/rajub/.gemini/antigravity/brain/0aaa57e5-103e-4bd5-acf5-01a2cd5cf924/screenshots/ci-fix/04-admin-dashboard.png)
* Detailed Logs & Exit Codes: [TEST_RESULTS.txt](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/TEST_RESULTS.txt)
* Redacted Config & Blocker Matrix: [REDACTED_CONFIG_REPORT.md](file:///c:/Users/rajub/.copilot/chats/85d6f852-20d2-4457-ab61-f95f61f75de4/clinic-app/REDACTED_CONFIG_REPORT.md)
