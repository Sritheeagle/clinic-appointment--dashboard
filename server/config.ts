export const DEFAULT_CLINIC_ID = '00000000-0000-4000-8000-000000000099'
export const DEFAULT_CLINIC_SLUG = 'carepoint'
export const RELEASE_VERSION = process.env.RELEASE_VERSION?.trim() || 'v2.0.0-clinical-reliability'

export type EnvKeyStatus = 'PRESENT' | 'MISSING' | 'PLACEHOLDER' | 'TEST_MODE' | 'LIVE_MODE'

export type RedactedEnvInventoryItem = {
  key: string
  category: 'database' | 'security' | 'razorpay' | 'whatsapp' | 'clinic' | 'rate_limit'
  requiredInProduction: boolean
  status: EnvKeyStatus
  notes: string
}

const PLACEHOLDER_REGEX = /replace-with|dummy|your_|example\.invalid|change-me/i

function classifySecretPresence(raw: string | undefined): EnvKeyStatus {
  const value = raw?.trim() ?? ''
  if (!value) return 'MISSING'
  if (PLACEHOLDER_REGEX.test(value)) return 'PLACEHOLDER'
  return 'PRESENT'
}

export function getRedactedConfigInventory(environment = process.env): {
  mode: string
  clinicSlug: string
  clinicName: string
  releaseVersion: string
  whatsappMode: 'LIVE' | 'SIMULATED'
  razorpayMode: 'TEST' | 'LIVE' | 'UNCONFIGURED'
  items: RedactedEnvInventoryItem[]
  productionBlockers: string[]
  warnings: string[]
} {
  const isProd = environment.NODE_ENV === 'production'
  const rzpKey = environment.RAZORPAY_KEY_ID?.trim() ?? ''
  const rzpSecret = environment.RAZORPAY_KEY_SECRET?.trim() ?? ''
  const rzpWebhook = environment.RAZORPAY_WEBHOOK_SECRET?.trim() ?? ''
  const jwtSecret = environment.JWT_SECRET?.trim() ?? ''
  const pubPaySecret = environment.PUBLIC_PAYMENT_SIGNING_SECRET?.trim() ?? ''
  const metaToken = environment.META_ACCESS_TOKEN?.trim() ?? ''
  const metaPhone = environment.META_PHONE_NUMBER_ID?.trim() ?? ''
  const metaAppSecret = environment.META_APP_SECRET?.trim() ?? ''

  const razorpayMode: 'TEST' | 'LIVE' | 'UNCONFIGURED' = !rzpKey || !rzpSecret
    ? 'UNCONFIGURED'
    : rzpKey.startsWith('rzp_live_')
      ? 'LIVE'
      : 'TEST'

  const metaAllOutboundPresent = Boolean(
    metaToken
    && metaPhone
    && environment.META_GRAPH_API_VERSION?.trim()
    && environment.META_TEMPLATE_BOOKING?.trim()
    && environment.META_TEMPLATE_QUEUE_READY?.trim()
    && environment.META_TEMPLATE_DELAY_ALERT?.trim(),
  )
  const whatsappMode: 'LIVE' | 'SIMULATED' = (
    metaAllOutboundPresent && environment.WHATSAPP_SIMULATED_MODE !== 'true'
  )
    ? 'LIVE'
    : 'SIMULATED'

  const items: RedactedEnvInventoryItem[] = [
    {
      key: 'DATABASE_URL',
      category: 'database',
      requiredInProduction: true,
      status: classifySecretPresence(environment.DATABASE_URL),
      notes: 'Primary clinic PostgreSQL connection string (separated per clinic/env).',
    },
    {
      key: 'JWT_SECRET',
      category: 'security',
      requiredInProduction: true,
      status: Buffer.byteLength(jwtSecret) >= 32 && !PLACEHOLDER_REGEX.test(jwtSecret)
        ? 'PRESENT'
        : classifySecretPresence(environment.JWT_SECRET),
      notes: 'Minimum 32 bytes for HttpOnly session token signing.',
    },
    {
      key: 'PUBLIC_PAYMENT_SIGNING_SECRET',
      category: 'security',
      requiredInProduction: true,
      status: classifySecretPresence(environment.PUBLIC_PAYMENT_SIGNING_SECRET),
      notes: 'HMAC signing secret for /pay/:id links (separate from JWT_SECRET recommended).',
    },
    {
      key: 'MFA_ENCRYPTION_KEY',
      category: 'security',
      requiredInProduction: false,
      status: classifySecretPresence(environment.MFA_ENCRYPTION_KEY),
      notes: '32-byte encryption key for staff/doctor/admin TOTP secrets.',
    },
    {
      key: 'RAZORPAY_KEY_ID',
      category: 'razorpay',
      requiredInProduction: true,
      status: !rzpKey ? 'MISSING' : rzpKey.startsWith('rzp_live_') ? 'LIVE_MODE' : rzpKey.startsWith('rzp_test_') ? 'TEST_MODE' : 'PLACEHOLDER',
      notes: 'Server-side Razorpay Key ID.',
    },
    {
      key: 'RAZORPAY_KEY_SECRET',
      category: 'razorpay',
      requiredInProduction: true,
      status: classifySecretPresence(environment.RAZORPAY_KEY_SECRET),
      notes: 'Server-side Razorpay secret (never sent to frontend).',
    },
    {
      key: 'RAZORPAY_WEBHOOK_SECRET',
      category: 'razorpay',
      requiredInProduction: true,
      status: classifySecretPresence(environment.RAZORPAY_WEBHOOK_SECRET),
      notes: 'Distinct webhook signing secret from Razorpay Dashboard.',
    },
    {
      key: 'META_ACCESS_TOKEN',
      category: 'whatsapp',
      requiredInProduction: false,
      status: classifySecretPresence(environment.META_ACCESS_TOKEN),
      notes: 'WhatsApp Business Platform access token (safe simulated mode when absent).',
    },
    {
      key: 'META_PHONE_NUMBER_ID',
      category: 'whatsapp',
      requiredInProduction: false,
      status: classifySecretPresence(environment.META_PHONE_NUMBER_ID),
      notes: 'Clinic-specific authorized WhatsApp Business Phone Number ID.',
    },
    {
      key: 'META_VERIFY_TOKEN',
      category: 'whatsapp',
      requiredInProduction: false,
      status: classifySecretPresence(environment.META_VERIFY_TOKEN),
      notes: 'Meta webhook challenge verification token.',
    },
    {
      key: 'META_APP_SECRET',
      category: 'whatsapp',
      requiredInProduction: false,
      status: classifySecretPresence(environment.META_APP_SECRET),
      notes: 'Meta X-Hub-Signature-256 HMAC secret for fail-closed webhook validation.',
    },
    {
      key: 'UPSTASH_REDIS_REST_URL',
      category: 'rate_limit',
      requiredInProduction: false,
      status: classifySecretPresence(environment.UPSTASH_REDIS_REST_URL),
      notes: 'Optional distributed rate-limit store.',
    },
  ]

  const productionBlockers: string[] = []
  const warnings: string[] = []

  if (!environment.DATABASE_URL?.trim()) {
    productionBlockers.push('DATABASE_URL is missing.')
  }
  if (!jwtSecret || Buffer.byteLength(jwtSecret) < 32 || PLACEHOLDER_REGEX.test(jwtSecret)) {
    productionBlockers.push('JWT_SECRET must be at least 32 non-placeholder bytes.')
  }
  if (isProd && !pubPaySecret && (!jwtSecret || Buffer.byteLength(jwtSecret) < 32)) {
    productionBlockers.push('PUBLIC_PAYMENT_SIGNING_SECRET is required in production.')
  }
  if (rzpKey && !rzpSecret) {
    productionBlockers.push('RAZORPAY_KEY_ID is configured without RAZORPAY_KEY_SECRET.')
  }
  if (isProd && rzpKey && !rzpWebhook) {
    productionBlockers.push('RAZORPAY_WEBHOOK_SECRET must be set separately in production.')
  }
  if (rzpSecret && rzpWebhook && rzpSecret === rzpWebhook) {
    warnings.push('RAZORPAY_WEBHOOK_SECRET should differ from RAZORPAY_KEY_SECRET.')
  }
  if (isProd && metaToken && !metaAppSecret) {
    productionBlockers.push('META_APP_SECRET is required whenever META_ACCESS_TOKEN is configured in production.')
  }
  if (whatsappMode === 'SIMULATED') {
    warnings.push('WhatsApp outbound messaging is running in SAFE SIMULATED/DISABLED mode.')
  }

  return {
    mode: environment.NODE_ENV ?? 'development',
    clinicSlug: environment.CLINIC_SLUG?.trim() || DEFAULT_CLINIC_SLUG,
    clinicName: environment.CLINIC_NAME?.trim() || 'Carepoint Clinic',
    releaseVersion: RELEASE_VERSION,
    whatsappMode,
    razorpayMode,
    items,
    productionBlockers,
    warnings,
  }
}

export function validateStartupEnvironment(environment = process.env) {
  const inventory = getRedactedConfigInventory(environment)
  if (environment.NODE_ENV === 'production' && inventory.productionBlockers.length > 0) {
    throw new Error(`Startup blocked by missing production secrets/config: ${inventory.productionBlockers.join(' ')}`)
  }
  return inventory
}
