# Redacted Configuration & Secrets Audit Report (`dev/clinical-reliability-v2`)

Audit date: 2026-12-30 (post CI Run #61 remediation)  
Audited files: `.env.example`, `.gitignore`, `render.yaml`, `server/config.ts`, `server/payments.ts`, `server/security.ts`, `server/auth.ts`, `server/notifications/meta-whatsapp.ts`

---

## 1. Environment & CI Variable Inventory (Strictly Redacted — Zero Secret Values Printed)

| Variable | Local / Staging Status | CI / Production Action Required |
| --- | --- | --- |
| `DATABASE_URL` | `SET` locally (`127.0.0.1`); staging verified against Neon PG 16 (`steep-art-77136749`) | Set isolated per-clinic DB URI in Render/host env (never shared across clinics or dev/prod). |
| `E2E_DATABASE_URL` | `SET` in `scripts/e2e.env` (`clinic_e2e_test`) | GitHub Actions `verify` uses ephemeral CI Postgres 17 service container (`clinic_e2e_test`). |
| `JWT_SECRET` | `SET` (len=64, valid >=32 bytes) | Configure unique signing key per clinic/environment in Render & GitHub Secrets. |
| `PUBLIC_PAYMENT_SIGNING_SECRET` | `MISSING` locally (auto-derived dev fallback only) | **Required in production/staging Render env** (fails closed on startup unless explicitly configured). |
| `MFA_ENCRYPTION_KEY` | `MISSING` locally | Required in Render/host env when TOTP MFA is enabled for clinical/admin roles. |
| `RAZORPAY_KEY_ID` | Local `.env` holds `rzp_test_U9av4...` (**HTTP `401`**); Dashboard Test Mode active primary key is `rzp_test_U9awjwQStWU6B5` | **BLOCKED (Approval / Credential Required):** Use matching active secret for `rzp_test_U9awjwQStWU6B5` in staging/local `.env`, or approve generating an additional Test-Mode-only secret without revoking existing keys. |
| `RAZORPAY_KEY_SECRET` | Masked on Razorpay (`carepoint-test-active`, `carepoint-render-test`); local `.env` pair rejected (`401`) | **BLOCKED (Approval / Credential Required):** Configure valid Test secret in staging backend env only (never in frontend/Git/chat). |
| `RAZORPAY_WEBHOOK_SECRET` | Test Webhook `U9cDxJ3lKooTLH` points to **production** (`carepoint-clinic-rpdg.onrender.com`); `MISSING` locally | **BLOCKED (Staging Webhook Approval):** Do NOT edit production-pointing webhook; configure a separate Test Mode webhook pointing to an isolated staging HTTPS URL + matching `RAZORPAY_WEBHOOK_SECRET` for events `payment.captured`, `payment.failed`, `order.paid`, `payment_link.paid`, `refund.processed`, `refund.failed`. |
| `VITE_RAZORPAY_KEY_ID` | `SET` (`rzp_test_...`) | Public Test Key ID only; keep synchronized with active `RAZORPAY_KEY_ID` in Vercel/Vite build env. |
| `META_ACCESS_TOKEN` | `MISSING` (`Not generated yet` in Meta API Setup) | **BLOCKED (Token Generation Required):** Click `Generate token` in Meta App `1471349838388991` -> `WhatsApp -> API Setup` (Facebook OAuth consent) or configure Sandbox System User token in Render/local `.env`. |
| `META_PHONE_NUMBER_ID` | Discovered in Meta Sandbox: `1515757541601430` (`+1-555-190-2930`) | Configure `META_PHONE_NUMBER_ID=1515757541601430` in Render/staging `.env`. Approved sandbox test recipients: `+91 91820 30946`, `+91 98664 34947`. |
| `META_WABA_ID` | Discovered in Meta Sandbox: `1855006215651968` | Configure `META_WABA_ID=1855006215651968` in Render/staging `.env`. |
| `META_GRAPH_API_VERSION` | Discovered in Meta Sandbox: `v25.0` | Configure `META_GRAPH_API_VERSION=v25.0` in Render/staging `.env`. |
| `META_VERIFY_TOKEN` | Configured (masked) in Meta Webhook (`wa-configurations-v2`); `MISSING` locally | Ensure `META_VERIFY_TOKEN` in Render/staging `.env` matches the webhook verify token set on `https://carepoint-clinic-rpdg.onrender.com/api/webhooks/whatsapp`. |
| `META_APP_SECRET` | Present (masked) in Meta App Basic Settings; `MISSING` locally | Requires Facebook password re-auth to unmask (`Show`) in Meta `App Settings -> Basic`, then configure in Render/staging `.env` for `X-Hub-Signature-256` validation. |
| `META_TEMPLATE_*` | Approved active templates found (`Active - Quality pending`): `carepoint_booking_confirmed`, `carepoint_queue_ready`, `carepoint_delay_alert` (plus `hello_world`) | Map `META_TEMPLATE_BOOKING=carepoint_booking_confirmed`, `META_TEMPLATE_QUEUE_READY=carepoint_queue_ready`, `META_TEMPLATE_DELAY_ALERT=carepoint_delay_alert` (and template for `META_TEMPLATE_REMINDER`) in Render/staging `.env`. |
| `WHATSAPP_SIMULATED_MODE` | `true` in unit/staging tests | Switch to `false` only after all 10 `META_*` settings are configured for live sandbox tests. |
| `UPSTASH_REDIS_REST_*` | `MISSING` | Configure in Render env for distributed multi-instance rate limiting. |

---

## 2. CI / Infrastructure & Secret Hygiene Notes

* **GitHub Actions CI (`Run #61`, `52714109031`):** Zero secrets exposed in workflow logs; failing step `[8]` used synthetic ephemeral test secrets (`clinic-e2e-only-secret-that-is-never-used-outside-tests`).
* **Local Environment Boundary:** Docker Desktop daemon is offline on this Windows workstation (`docker info` -> exit 1) and local PostgreSQL 17 is absent; remote CI `verify` job covers PG 17 + Docker container build upon approved push to `dev/clinical-reliability-v2`.
* **Git Repository Hygiene:** `.gitignore` excludes `.env` and `.env.*` (`!.env.example`); zero leaked credentials exist in tracked files or commits (`main..HEAD`).
