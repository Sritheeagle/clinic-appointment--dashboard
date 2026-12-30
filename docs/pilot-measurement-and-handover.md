# Carepoint Clinic — Pilot Measurement & Handover Guide (Step 15)

## 1. Telemetry Implemented in Backend
- Every `Appointment` tracks:
  - `source`: `WEB | WHATSAPP | PHONE | WALK_IN | OFFLINE_REPLAY`
  - `createdAt`, `updatedAt`, `checkedInAt` (via `AppointmentStateEvent`), `consultationStartedAt`, `completedAt`
  - `startTime` (immutable scheduled slot) vs `estimatedStartTime` / `etaRangeMin`–`etaRangeMax`
- Endpoint: `GET /api/admin/pilot-metrics?days=7` returns channel breakdown, completion counts, skip/no-show counts, refund exceptions, and wait/consult averages without personal health details.

## 2. Baseline (3 Sessions) & 7-Day Pilot Measurement Template
> **Integrity Rule:** Record all pilot numbers strictly from live clinic sessions; never extrapolate or present synthetic test data as clinical pilot outcomes.

### 2A. 3-Session Pre-Pilot Baseline Record

| Baseline Metric | Session 1 (`YYYY-MM-DD`) | Session 2 (`YYYY-MM-DD`) | Session 3 (`YYYY-MM-DD`) | 3-Session Avg |
| --- | --- | --- | --- | --- |
| Total OPs seen | | | | |
| Walk-in registration duration (median sec) | | | | |
| Phone status / token enquiry calls | | | | |
| Staff admin reconciliation minutes after session | | | | |
| Duplicate / lost token or cash mismatch count | | | | |
| No-show count / rate | | | | |

### 2B. Baseline vs. 7-Day Live Pilot Comparison

| Metric | Baseline (3 Sessions Avg) | Pilot (7-Day Daily Avg) | Denominator / Method |
| --- | --- | --- | --- |
| Total OPs per day | | | Distinct non-held OPs |
| Channel Mix (Web / WA / Walk-in / Phone) | | | `%` from `Appointment.source` |
| Phone status enquiries per day | | | Reception tally sheet |
| Avg registration time (walk-in) | | | Reception timestamp stop-check |
| Wait estimate accuracy (`ETA - actual start`) | | | Server `estimatedStartTime` vs `consultationStartedAt` |
| Duplicate / mismatched tokens or payments | | | Count of `MISMATCH_REVIEW` + audit adjustments |
| No-show rate | | | `NO_SHOW / (CONFIRMED + COMPLETED + NO_SHOW)` |
| Staff independent usage without engineer help | | | Yes/No checklist per shift |

## 3. Production Pilot Launch Gate
Do NOT begin a live clinic pilot until:
1. All P0 automated acceptance tests (`server/p0-acceptance.test.js`) pass against clean build and CI `verify` is green.
2. Live PostgreSQL migration & isolated restore drill succeed on target staging DB.
3. Live Razorpay Test Mode (order, capture, signed webhook, mismatch, duplicate capture, refund) and Meta WhatsApp Sandbox (`carepoint_booking_confirmed`, `carepoint_queue_ready`, `carepoint_delay_alert`, fallback/retry, `My OP Token`) pass on staging with approved test accounts.
4. Clinic owner & head receptionist sign off below on Doctor schedule, OP fees, grace period, emergency 108/112 non-paid notice, and paper outage fallback drill.
5. Commercial/support SLAs and legal terms are agreed separately outside application code.

## 4. Clinic Owner & Head Receptionist Sign-Off Record

| Role | Name | Walkthrough Checklist Verified | Date | Signature / Approval |
| --- | --- | --- | --- | --- |
| **Clinic Owner / Medical Lead** | | Approved OP fee (`clinicConsultationFeePaise`), `gracePeriodMinutes`, `walkInDailyCapacity`, non-paid Emergency 108/112 notice, privacy/consent controls, and incident escalation owner | | `PENDING` |
| **Head Receptionist / Front Desk** | | Completed live-style walkthrough: assisted walk-in/cash booking, receipt reprint, skip vs. requeue, late arrival handling, and paper outage sheet + idempotent replay drill | | `PENDING` |
| **Engineering / Operations Lead** | | CI `verify` green, isolated backup/restore verified within measured RTO/RPO, staging Razorpay Test + Meta Sandbox verified | | `PENDING` |
