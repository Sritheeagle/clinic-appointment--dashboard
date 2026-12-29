# Carepoint Clinic — Pilot Measurement & Handover Guide (Step 15)

## 1. Telemetry Implemented in Backend
- Every `Appointment` tracks:
  - `source`: `WEB | WHATSAPP | PHONE | WALK_IN | OFFLINE_REPLAY`
  - `createdAt`, `updatedAt`, `checkedInAt` (via `AppointmentStateEvent`), `consultationStartedAt`, `completedAt`
  - `startTime` (immutable scheduled slot) vs `estimatedStartTime` / `etaRangeMin`–`etaRangeMax`
- Endpoint: `GET /api/admin/pilot-metrics?days=7` returns channel breakdown, completion counts, skip/no-show counts, refund exceptions, and wait/consult averages without personal health details.

## 2. Baseline (3 Sessions) & 7-Day Pilot Measurement Template
> **Integrity Rule:** Record all pilot numbers strictly from live clinic sessions; never extrapolate or present synthetic test data as clinical pilot outcomes.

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
1. All P0 automated acceptance tests (`server/p0-acceptance.test.js`) pass against clean build.
2. Live PostgreSQL migration & isolated restore drill succeed on target staging DB.
3. Clinic owner & head receptionist sign off on Doctor schedule, OP fees, grace period (`lateGraceMinutes`), and paper outage fallback drill.
4. Commercial/support SLAs and legal terms are agreed separately outside application code.
