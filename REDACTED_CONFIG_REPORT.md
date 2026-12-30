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
| `RAZORPAY_KEY_ID` | `SET` (`rzp_test_...`) — **previously returned HTTP 401 from Test API** | **BLOCKED (Razorpay Test Mode):** Regenerate Test Mode Key ID & Key Secret in Razorpay Dashboard (Test Mode) and set in Render backend env. |
| `RAZORPAY_KEY_SECRET` | `SET` (`len=24`) — **paired with 401 key above** | **BLOCKED (Razorpay Test Mode):** Set regenerated secret in Render backend env only (never in Vercel/Vite frontend). |
| `RAZORPAY_WEBHOOK_SECRET` | `MISSING` | **BLOCKED (Razorpay Test Mode):** Set webhook signing secret from Razorpay Dashboard (Test Mode Webhooks) in Render env; production fails closed HTTP `503` if unset. |
| `VITE_RAZORPAY_KEY_ID` | `SET` (`rzp_test_...`) | Public Test Key ID only; keep synchronized with regenerated `RAZORPAY_KEY_ID` in Vercel/Vite build env. |
| `META_ACCESS_TOKEN` | `MISSING` | **BLOCKED (Meta Sandbox):** Generate Meta System User / Test token and configure in Render backend env. |
| `META_PHONE_NUMBER_ID` | `MISSING` | **BLOCKED (Meta Sandbox):** Configure WhatsApp Business Sandbox Phone Number ID in Render backend env. |
| `META_WABA_ID` | `MISSING` | **BLOCKED (Meta Sandbox):** Configure WABA ID in Render backend env. |
| `META_GRAPH_API_VERSION` | `MISSING` | Configure supported Graph API version (e.g., `v22.0`) in Render backend env. |
| `META_VERIFY_TOKEN` | `MISSING` | Configure matching random verify token in Meta App Webhook and Render backend env. |
| `META_APP_SECRET` | `MISSING` | Configure Meta App Secret in Render backend env for `X-Hub-Signature-256` validation (fails closed `503` in production). |
| `META_TEMPLATE_*` | `MISSING` | Set approved `BOOKING`, `QUEUE_READY`, `DELAY_ALERT`, `REMINDER` template names alongside `WHATSAPP_SIMULATED_MODE=false`. |
| `WHATSAPP_SIMULATED_MODE` | `true` in unit/staging tests | Switch to `false` only after all 10 `META_*` settings are configured for live sandbox tests. |
| `UPSTASH_REDIS_REST_*` | `MISSING` | Configure in Render env for distributed multi-instance rate limiting. |

---

## 2. CI / Infrastructure & Secret Hygiene Notes

* **GitHub Actions CI (`Run #61`, `52714109031`):** Zero secrets exposed in workflow logs; failing step `[8]` used synthetic ephemeral test secrets (`clinic-e2e-only-secret-that-is-never-used-outside-tests`).
* **Local Environment Boundary:** Docker Desktop daemon is offline on this Windows workstation (`docker info` -> exit 1) and local PostgreSQL 17 is absent; remote CI `verify` job covers PG 17 + Docker container build upon approved push to `dev/clinical-reliability-v2`.
* **Git Repository Hygiene:** `.gitignore` excludes `.env` and `.env.*` (`!.env.example`); zero leaked credentials exist in tracked files or commits (`main..HEAD`).
