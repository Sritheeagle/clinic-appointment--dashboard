# Carepoint Clinic — Multi-Clinic Deployment Architecture (Step 13)

## 1. Core Principles
- **One Private Core Repository:** All clinics run off the same versioned immutable release tag/container digest from this repository (`cli-app`), never diverging per-client code branches.
- **Configuration Over Forking:** Clinic branding (`name`, `primaryColor`, `timeZone`), policies (`lateGraceMinutes`, `noShowThresholdMinutes`, `maxRequeueCount`, `holdExpiryMinutes`, `defaultConsultationFeePaise`), schedules, and feature flags live in the per-clinic `Clinic` database record and environment variables (`CLINIC_SLUG`, `CLINIC_TIME_ZONE`).
- **Complete Tenant & Blast-Radius Isolation Per Clinic:**
  - Dedicated domain/subdomain (`clinic-a.example.in`, `clinic-b.example.in`)
  - Dedicated PostgreSQL database and least-privilege DB role (`DATABASE_URL`)
  - Dedicated encrypted storage / backup bucket
  - Dedicated signing keys (`JWT_SECRET`, `PUBLIC_PAYMENT_SIGNING_SECRET`, `MFA_ENCRYPTION_KEY`)
  - Dedicated Razorpay merchant Key ID/Secret + separate webhook secret (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`)
  - Dedicated Meta WhatsApp Phone Number ID, WABA ID, and app signing secret (`META_PHONE_NUMBER_ID`, `META_WABA_ID`, `META_ACCESS_TOKEN`, `META_APP_SECRET`, `META_WEBHOOK_VERIFY_TOKEN`)
  - Dedicated Upstash Redis / rate-limit namespace (`UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`)

## 2. Release & Rollback Workflow
1. CI builds & verifies: `npm run lint`, `npm run build`, and `npm test` (including P0 acceptance checks).
2. Artifact is tagged with immutable release version (`RELEASE_VERSION`, Git SHA / Docker image digest).
3. Deploy to **Staging / Canary** clinic first; verify `/api/health`, `/api/ready`, and synthetic booking smoke test.
4. Before any production rollout: take an automated DB snapshot and apply forward-only Prisma migrations (`npx prisma migrate deploy`) in maintenance/preflight step.
5. Deploy pinned release digest to Clinic Production environment (separate GitHub Actions Deployment Environments per clinic with manual owner approval gate).
6. **Rollback Plan:**
   - Application rollback: redeploy previous pinned container digest / Git tag immediately.
   - Schema rollback: reverse additive changes only with tested down-SQL or restore isolated pre-migration backup into a verification instance first — **never** automatically restore over active production data.

## 3. Ownership, Access & Exit
- **Clinic Ownership:** The clinic owns its domain DNS, cloud accounts, payment merchant account, WhatsApp Business account, and all patient/operational data.
- **Technical Access:** Named engineers receive scoped, MFA-enforced, revocable access logged in provider audit trails; no shared administrator passwords.
- **Exit / Data Portability:** Patient data exports (`/api/auth/export-data`), practitioner CSV exports (`/api/doctor/export`), and full logical Postgres dumps (`pg_dump`) can be handed over cleanly in open formats upon contract exit.
