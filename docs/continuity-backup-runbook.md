# Carepoint Clinic — Continuity, Backup, Security & DPDP Runbook (Steps 11 & 14)

## 1. Network Outage & Paper-First Recovery Protocol
- **UI Detection:** `Layout.jsx` detects offline/API unreachable states, displays the offline banner with `lastSyncAt`, pauses live countdown timers, and blocks misleading online-payment confirmations.
- **Paper-First Desk Fallback:**
  1. Staff opens **Outage Roster Sheet** (`/api/reception/outage-sheet`) at clinic open and/or when degradation occurs.
  2. Reception records walk-ins with unique temporary outage reference IDs (e.g. `OUTAGE-001`) and pre-assigned token sequence range on paper.
  3. **Strict Prohibition:** Never record payment card numbers, UPI PINs, or unverified online payment claims on paper.
- **Reconnect Replay:**
  1. When connectivity resumes, authorized Staff/Admin submits the offline sheet via `POST /api/reception/outage-replay` (`batchKey` for idempotency).
  2. Server compares timestamps and active slots against current server state, resolves conflicts without duplicating tokens or bookings, and marks conflicting slots for manual resolution.

## 2. Encrypted Backups, Restore Drills & RPO/RTO Targets
- **Daily Encrypted Snapshots & WAL Archiving:** Automated daily encrypted `pg_dump` / managed cloud snapshots stored per clinic in isolated backup storage.
- **Agreed Operational Targets (to be validated via live restore drills):**
  - Target RPO (Recovery Point Objective): <= 15 minutes (with WAL PITR) or <= 24 hours (daily snapshots).
  - Target RTO (Recovery Time Objective): <= 60 minutes.
  - **Important:** Do not claim or guarantee specific RPO/RTO SLAs to a clinic until timed restore drills are completed in their isolated environment.
- **Restore Drill Cadence:** Monthly restore into an **isolated scratch database** (never directly over production), verifying row counts, recent booking hashes, and `/api/ready`.

## 3. Security & Privacy Review Checklist (India Healthcare / DPDP Alignment)
- [ ] All patient health history reads require server-side role/tenant/patient/authorized-caregiver check (`canViewHistory`).
- [ ] Shared phone numbers map to multiple `PatientProfile` rows; adult family members default to private history (`canViewHistory = false`).
- [ ] Public token displays, outage sheets, and `ClinicAuditLog` omit clinical diagnosis/symptoms (Zero-PHI in operational audit logs and aggregate metrics).
- [ ] No patient PII/PHI uploaded to unapproved third-party AI APIs.
- [ ] Production secrets validated fail-closed at startup (`validateProductionSecrets()`); `RAZORPAY_WEBHOOK_SECRET` separated from `RAZORPAY_KEY_SECRET`.
- [ ] Staff/Admin accounts support TOTP MFA (`/api/auth/mfa/setup`, `/api/auth/mfa/verify`).
- [ ] Consent withdrawal (`/api/auth/consent/withdraw`) & patient data export (`/api/auth/export-data`) tested.
- [ ] Formal legal review by qualified Indian healthcare/privacy counsel completed prior to live patient onboarding (this checklist is technical preparation, not legal compliance certification).
