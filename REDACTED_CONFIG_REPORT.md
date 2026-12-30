# Redacted Configuration & Secrets Audit Report (`dev/clinical-reliability-v2`)

Audit date: 2026-12-30  
Audited files: `.env.example`, `.gitignore`, `render.yaml`, `server/config.ts`, `server/payments.ts`, `server/security.ts`, `server/auth.ts`, `server/notifications/meta-whatsapp.ts`

---

## 1. Local `.env` Inventory (Strictly Redacted — Zero Values Printed)

| Variable | Status | Assessment / Action Required |
| --- | --- | --- |
| `DATABASE_URL` | `SET` (len=113, `127.0.0.1`) | Local Docker Postgres off; staging verified against isolated Neon PG 16 (`steep-art-77136749`). Set per-clinic DB URI in Render/host env. |
| `JWT_SECRET` | `SET` (len=64) | Valid >=32-byte signing key locally; configure unique secret per environment in Render / GitHub Secrets. |
| `PUBLIC_PAYMENT_SIGNING_SECRET` | `MISSING` | Fails closed in production unless set explicitly or derived; **must be configured explicitly** in staging/prod Render env. |
| `MFA_ENCRYPTION_KEY` | `MISSING` | Required in Render/host env if practitioner/admin TOTP MFA secrets are enabled. |
| `RAZORPAY_KEY_ID` | `SET` (len=23, `rzp_test_...`) | **Rejected by Razorpay Test API with HTTP 401 (`Authentication failed`)** — regenerate Test Key ID + Secret in Razorpay Dashboard (Test Mode). |
| `RAZORPAY_KEY_SECRET` | `SET` (len=24) | Paired with above; **BLOCKED (`401`)** until regenerated in Razorpay Test Mode & updated on backend host env (never in frontend). |
| `RAZORPAY_WEBHOOK_SECRET` | `MISSING` | **Required (BLOCKED)** — configure in Razorpay Test Mode Webhooks + Render env (server fails closed with HTTP `503` in production if unset). |
| `VITE_RAZORPAY_KEY_ID` | `SET` (len=23) | Public Key ID only (safe for Vite frontend build env); must match active `RAZORPAY_KEY_ID` and never hold secret. |
| `META_ACCESS_TOKEN` | `MISSING` | **Required (BLOCKED)** — configure Meta WhatsApp Test/System User token in Render/staging env. |
| `META_PHONE_NUMBER_ID` | `MISSING` | **Required (BLOCKED)** — Sandbox/clinic phone number ID from Meta App Dashboard. |
| `META_WABA_ID` | `MISSING` | **Required (BLOCKED)** — WhatsApp Business Account ID in Meta App Dashboard. |
| `META_GRAPH_API_VERSION` | `MISSING` | Set verified Graph API version (e.g. `v22.0`) in Render/staging env. |
| `META_VERIFY_TOKEN` | `MISSING` | Random shared secret set in both Meta Webhook config and Render/staging env for GET challenge verification. |
| `META_APP_SECRET` | `MISSING` | Meta App Secret for `X-Hub-Signature-256` verification in Render/staging env (fails closed `503` in production). |
| `META_TEMPLATE_BOOKING`, `META_TEMPLATE_QUEUE_READY`, `META_TEMPLATE_DELAY_ALERT`, `META_TEMPLATE_REMINDER` | `MISSING` | Approved Meta template names required once switching `WHATSAPP_SIMULATED_MODE=false`. |
| `WHATSAPP_SIMULATED_MODE` | Local `true` in tests | Set `false` for live Meta sandbox/production verification after adding `META_*` variables above. |
| `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` | `MISSING` | Recommended for distributed multi-instance rate limiting in Render/staging env. |

---

## 2. Where to Configure Variables & Git Hygiene

* **Where to set staging/deployment variables:**
  - **Backend runtime (`Render` Web Service Environment):** `DATABASE_URL`, `JWT_SECRET`, `PUBLIC_PAYMENT_SIGNING_SECRET`, `MFA_ENCRYPTION_KEY`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `META_ACCESS_TOKEN`, `META_PHONE_NUMBER_ID`, `META_WABA_ID`, `META_GRAPH_API_VERSION`, `META_VERIFY_TOKEN`, `META_APP_SECRET`, `META_TEMPLATE_*`, `WHATSAPP_SIMULATED_MODE`, `UPSTASH_REDIS_REST_*`.
  - **Frontend build (`Vercel` / Vite build env):** `VITE_RAZORPAY_KEY_ID` (public Key ID only; **never** `RAZORPAY_KEY_SECRET` or `RAZORPAY_WEBHOOK_SECRET`).
  - **GitHub Actions CI Secrets (for remote CI E2E/deployments if needed):** `RENDER_DEPLOY_HOOK_URL` (on `main` only).
* **Repository Secret Hygiene:** `.gitignore` ignores `.env`, `.env.*` (`!.env.example`). Commit scan (`git log -p main..HEAD` & `*staging.env*`) found zero secrets in Git.
