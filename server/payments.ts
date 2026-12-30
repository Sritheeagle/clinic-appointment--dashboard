import https from 'node:https'
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import Razorpay from 'razorpay'
import {
  AppointmentStatus,
  PaymentStatus,
  RefundStatus,
  UserRole,
  type PrismaClient,
} from './generated/prisma/client.js'
import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { recordAppointmentStateEvent, recordAuditLog } from './audit.js'
import { authenticate, authorize, getOptionalAuthUser, requireAuthUser } from './auth.js'
import { DEFAULT_CLINIC_ID } from './config.js'
import { getMetaConfiguration, recordSimulatedWhatsAppMessage, sendWhatsAppTextMessage } from './notifications/meta-whatsapp.js'
import { enqueueBookingConfirmation } from './queue.js'
import { paymentCircuitBreaker, withExponentialBackoff } from './resilience.js'
import { createRateLimiters, sanitizePlainText, verifyHmacSha256Signature } from './security.js'
import { formatClinicTime, getClinicDateKey } from './time.js'
import { allocateNextTokenNumber } from './token-allocator.js'

const defaultFeePaise = 200
const defaultEmergencyFeePaise = 500
const defaultUpiVpa = ''
const defaultUpiPayeeName = 'Carepoint Clinic'
const tls13Agent = new https.Agent({ minVersion: 'TLSv1.3', keepAlive: true })

export function getClinicUpiVpa(environment = process.env) {
  return environment.CLINIC_UPI_VPA?.trim() || defaultUpiVpa
}

export function isPaymentRequiredBeforeConfirm(environment = process.env) {
  const raw = environment.CLINIC_REQUIRE_PAYMENT_BEFORE_CONFIRM?.trim().toLowerCase()
  if (raw === 'true') return true
  if (raw === 'false') return false
  return environment.NODE_ENV === 'production'
}

export function getClinicUpiPayeeName(environment = process.env) {
  const rawName = (environment.CLINIC_UPI_PAYEE_NAME?.trim() || defaultUpiPayeeName)
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return rawName || defaultUpiPayeeName
}

export function getConsultationFeePaise(isEmergency = false, environment = process.env) {
  if (isEmergency) {
    const emergencyRaw = Number(environment.CLINIC_EMERGENCY_FEE_PAISE ?? defaultEmergencyFeePaise)
    return Number.isInteger(emergencyRaw) && emergencyRaw > 0 ? emergencyRaw : defaultEmergencyFeePaise
  }
  const feeRaw = Number(environment.CLINIC_CONSULTATION_FEE_PAISE ?? defaultFeePaise)
  return Number.isInteger(feeRaw) && feeRaw > 0 ? feeRaw : defaultFeePaise
}

export function getRazorpayConfig(environment = process.env) {
  const keyId = environment.RAZORPAY_KEY_ID?.trim() ?? ''
  const keySecret = environment.RAZORPAY_KEY_SECRET?.trim() ?? ''
  const webhookSecret = environment.RAZORPAY_WEBHOOK_SECRET?.trim() ?? ''
  const feePaise = getConsultationFeePaise(false, environment)
  const emergencyFeePaise = getConsultationFeePaise(true, environment)

  return {
    configured: Boolean(keyId && keySecret),
    keyId,
    keySecret,
    webhookSecret,
    feePaise,
    emergencyFeePaise,
    upiVpa: getClinicUpiVpa(environment),
  }
}

export function formatAmountInr(amountPaise: number) {
  return (amountPaise / 100).toFixed(2)
}

export function getPublicPaymentSigningSecret(environment = process.env) {
  const explicit = environment.PUBLIC_PAYMENT_SIGNING_SECRET?.trim()
    || environment.JWT_SECRET?.trim()
    || environment.RAZORPAY_WEBHOOK_SECRET?.trim()
    || environment.WHATSAPP_WEBHOOK_SECRET?.trim()
  if (explicit) {
    return explicit
  }
  if (environment.NODE_ENV === 'production') {
    throw new Error('PUBLIC_PAYMENT_SIGNING_SECRET (or JWT_SECRET) is required in production.')
  }
  return 'carepoint-public-payment-dev-secret'
}

export function buildPublicPaymentSignature(appointmentId: string, environment = process.env) {
  return createHmac('sha256', getPublicPaymentSigningSecret(environment))
    .update(`op-pay:${appointmentId}`)
    .digest('hex')
    .slice(0, 32)
}

export function verifyPublicPaymentSignature(appointmentId: string, sig: string, environment = process.env) {
  if (!sig || sig.trim().length < 16) {
    return false
  }
  const expected = buildPublicPaymentSignature(appointmentId, environment)
  const expectedBuf = Buffer.from(expected)
  const providedBuf = Buffer.from(sig.trim())
  return expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf)
}

const fallbackWorkingCheckoutUrl = 'https://clinic-appointment-dashboard-sable.vercel.app'
const customClinicCheckoutUrl = 'https://clinic.srivoratech.in'
let verifiedCustomDomainUrl: string | null = null

export function setVerifiedCustomDomainForTest(url: string | null) {
  verifiedCustomDomainUrl = url ? url.replace(/\/+$/, '') : null
}

export async function probeCustomCheckoutDomain(
  candidateUrl = process.env.APP_PUBLIC_URL?.trim() || customClinicCheckoutUrl,
) {
  const normalized = candidateUrl.replace(/\/+$/, '')
  if (!normalized || normalized === fallbackWorkingCheckoutUrl) {
    verifiedCustomDomainUrl = null
    return false
  }
  try {
    const response = await fetch(`${normalized}/api/healthz`, {
      signal: AbortSignal.timeout(4_000),
    })
    if (!response.ok) {
      verifiedCustomDomainUrl = null
      return false
    }
    const payload = await response.json().catch(() => null) as { status?: string } | null
    if (payload?.status === 'ok') {
      verifiedCustomDomainUrl = normalized
      return true
    }
  } catch {
    // Domain DNS/TLS not ready yet; retain working fallback URL
  }
  verifiedCustomDomainUrl = null
  return false
}

export function buildPublicCheckoutUrl(appointmentId: string, environment = process.env) {
  const explicitUrl = environment.APP_PUBLIC_URL?.trim().replace(/\/+$/, '')
  let baseUrl = explicitUrl || fallbackWorkingCheckoutUrl
  if (
    environment === process.env
    && process.env.NODE_ENV === 'production'
    && (!explicitUrl || explicitUrl === customClinicCheckoutUrl)
  ) {
    baseUrl = verifiedCustomDomainUrl || fallbackWorkingCheckoutUrl
  }
  const sig = buildPublicPaymentSignature(appointmentId, environment)
  return `${baseUrl}/pay/${appointmentId}?sig=${sig}`
}

export function formatWhatsAppUpiPaymentBlock({
  amountPaise,
  tokenNumber,
  paymentLinkUrl,
  checkoutUrl,
  isEmergency = false,
}: {
  amountPaise: number
  tokenNumber: number
  paymentLinkUrl: string
  checkoutUrl?: string
  isEmergency?: boolean
}) {
  const upiVpa = getClinicUpiVpa()
  const label = isEmergency ? 'Emergency OP Fee' : 'OP Consultation Fee'
  const payUrl = checkoutUrl || paymentLinkUrl
  if (!upiVpa) {
    return `${label}: INR ${formatAmountInr(amountPaise)} (Token #${tokenNumber})\nPay via Razorpay (PhonePe / Paytm / GPay / Online Banking): ${payUrl}`
  }
  const linkLine = checkoutUrl
    ? `Scan QR & Confirm UTR (No Login): ${checkoutUrl}`
    : `Pay via UPI App: ${paymentLinkUrl}`
  return `${label}: INR ${formatAmountInr(amountPaise)} (Token #${tokenNumber})\nUPI ID: ${upiVpa}\n${linkLine}\nOr reply *UTR <12-digit reference>* here after paying INR ${formatAmountInr(amountPaise)}.`
}

export function buildUpiIntentLink({
  amountPaise,
  reference: _reference,
  patientName: _patientName,
  tokenNumber,
  includeAmount = true,
}: {
  amountPaise: number
  reference?: string
  patientName?: string
  tokenNumber?: number
  includeAmount?: boolean
}) {
  const vpa = getClinicUpiVpa()
  if (!vpa) {
    return ''
  }
  const payeeName = getClinicUpiPayeeName()

  const parts = [
    `pa=${vpa}`,
    `pn=${encodeURIComponent(payeeName)}`,
  ]
  if (includeAmount) {
    parts.push(`am=${formatAmountInr(amountPaise)}`)
    parts.push('cu=INR')
    if (tokenNumber && Number.isFinite(tokenNumber) && tokenNumber > 0) {
      parts.push(`tn=${encodeURIComponent(`OP Token ${tokenNumber}`)}`)
    }
  } else {
    parts.push('cu=INR')
  }
  return `upi://pay?${parts.join('&')}`
}

type RazorpayOrderCreator = (
  config: { keyId: string; keySecret: string },
  params: { amount: number; currency: string; receipt: string; notes?: Record<string, string> },
) => Promise<{ id: string; amount: number | string; currency: string }>

const defaultRazorpayOrderCreator: RazorpayOrderCreator = async (config, params) => {
  const client = new Razorpay({
    key_id: config.keyId,
    key_secret: config.keySecret,
  })
  return client.orders.create(params) as Promise<{ id: string; amount: number | string; currency: string }>
}

let activeRazorpayOrderCreator: RazorpayOrderCreator = defaultRazorpayOrderCreator

export function setRazorpayOrderCreatorForTest(creator?: RazorpayOrderCreator | null) {
  activeRazorpayOrderCreator = creator ?? defaultRazorpayOrderCreator
}

type RazorpayRefundCreator = (
  config: { keyId: string; keySecret: string },
  params: { providerPaymentId: string; amountPaise: number; receipt: string; notes?: Record<string, string> },
) => Promise<{ id: string; status: string; amount?: number }>

const defaultRazorpayRefundCreator: RazorpayRefundCreator = async (config, params) => {
  return razorpayTls13Request<{ id: string; status: string; amount?: number }>(
    config,
    'POST',
    `/v1/payments/${encodeURIComponent(params.providerPaymentId)}/refund`,
    {
      amount: params.amountPaise,
      speed: 'normal',
      receipt: sanitizePlainText(params.receipt, 40),
      ...(params.notes ? { notes: params.notes } : {}),
    },
  )
}

let activeRazorpayRefundCreator: RazorpayRefundCreator = defaultRazorpayRefundCreator

export function setRazorpayRefundCreatorForTest(creator?: RazorpayRefundCreator | null) {
  activeRazorpayRefundCreator = creator ?? defaultRazorpayRefundCreator
}

export async function createRazorpayRefund({
  providerPaymentId,
  amountPaise,
  receipt,
  notes,
}: {
  providerPaymentId: string
  amountPaise: number
  receipt: string
  notes?: Record<string, string>
}) {
  const config = getRazorpayConfig()
  if (!config.configured) {
    return { statusCode: 503 as const, error: 'Razorpay credentials are not configured.' }
  }
  try {
    const refund = await activeRazorpayRefundCreator(config, {
      providerPaymentId,
      amountPaise,
      receipt,
      notes,
    })
    return { statusCode: 200 as const, refund }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Razorpay refund API failed.'
    return { statusCode: 502 as const, error: message }
  }
}

export async function createRazorpayStandardOrder({
  amountPaise,
  currency = 'INR',
  receipt,
  notes,
}: {
  amountPaise: number
  currency?: string
  receipt: string
  notes?: Record<string, string>
}) {
  const config = getRazorpayConfig()
  if (!config.configured) {
    return { statusCode: 503 as const, error: 'Razorpay credentials are not configured.' }
  }
  if (!Number.isInteger(amountPaise) || amountPaise < 100) {
    return { statusCode: 400 as const, error: 'Minimum Razorpay order amount is 100 paise (INR 1.00).' }
  }

  try {
    const order = await paymentCircuitBreaker.execute(() => activeRazorpayOrderCreator(config, {
      amount: amountPaise,
      currency: currency.toUpperCase(),
      receipt: sanitizePlainText(receipt, 40) || `op_rcpt_${Date.now()}`,
      ...(notes ? { notes } : {}),
    }))
    return {
      statusCode: 200 as const,
      order: {
        order_id: order.id,
        amount: Number(order.amount ?? amountPaise),
        currency: order.currency || currency.toUpperCase(),
        key_id: config.keyId,
      },
    }
  } catch (error) {
    const statusCode = (error as { statusCode?: number; status?: number })?.statusCode
      ?? (error as { status?: number })?.status
    const message = (error as { error?: { description?: string }; message?: string })?.error?.description
      || (error instanceof Error ? error.message : 'Unable to create Razorpay order.')
    if (statusCode === 401) {
      return { statusCode: 401 as const, error: `Razorpay authentication failed: ${message}` }
    }
    return { statusCode: 500 as const, error: message }
  }
}

function resolveRazorpayStatusEndpoint(providerOrderId?: string | null) {
  if (!providerOrderId) return null
  if (providerOrderId.startsWith('order_pending_') || providerOrderId.startsWith('desk_')) {
    return null
  }
  if (providerOrderId.startsWith('order_')) {
    return { apiPath: `/v1/orders/${providerOrderId}`, isOrder: true as const }
  }
  if (providerOrderId.startsWith('plink_')) {
    return { apiPath: `/v1/payment_links/${providerOrderId}`, isOrder: false as const }
  }
  return null
}

class RazorpayClientHttpError extends Error {
  readonly statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.name = 'RazorpayClientHttpError'
    this.statusCode = statusCode
  }
}

async function razorpayTls13Request<T>(
  config: { keyId: string; keySecret: string },
  method: 'GET' | 'POST',
  path: string,
  payload?: Record<string, unknown>,
): Promise<T> {
  const sendOnce = () => new Promise<T>((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : undefined
    const auth = Buffer.from(`${config.keyId}:${config.keySecret}`).toString('base64')
    const req = https.request(
      {
        hostname: 'api.razorpay.com',
        port: 443,
        path,
        method,
        agent: tls13Agent,
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
          ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
        },
        timeout: 10_000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          const status = res.statusCode ?? 500
          if (status >= 200 && status < 300) {
            try {
              resolve(JSON.parse(text) as T)
            } catch {
              reject(new Error('Invalid JSON response from Razorpay API.'))
            }
          } else if (status >= 400 && status < 500) {
            reject(new RazorpayClientHttpError(status, `Razorpay API returned HTTP ${status}: ${text.slice(0, 240)}`))
          } else {
            reject(new Error(`Razorpay API failed with HTTP ${status}: ${text.slice(0, 240)}`))
          }
        })
      },
    )

    req.on('timeout', () => {
      req.destroy(new Error('Razorpay TLS 1.3 request timed out.'))
    })
    req.on('error', reject)

    if (body) req.write(body)
    req.end()
  })

  return paymentCircuitBreaker.execute(() => withExponentialBackoff(sendOnce, {
    maxRetries: 2,
    baseDelayMs: 200,
  })).catch((err) => {
    if (err instanceof RazorpayClientHttpError) {
      paymentCircuitBreaker.reset()
    }
    throw err
  })
}

export async function initiateAppointmentPayment(
  prisma: PrismaClient,
  {
    appointmentId,
    userId,
    idempotencyKey,
    amountPaise,
    sendWhatsAppLink = true,
  }: {
    appointmentId: string
    userId: string
    idempotencyKey?: string
    amountPaise?: number
    sendWhatsAppLink?: boolean
  },
) {
  const effectiveKey = sanitizePlainText(idempotencyKey || `oppay_${appointmentId}`, 120)

  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      id: true,
      patientId: true,
      status: true,
      isEmergency: true,
      tokenNumber: true,
      consultationFeePaise: true,
      paymentStatus: true,
      patientMobile: true,
      patient: { select: { firstName: true, lastName: true, phone: true, email: true, whatsappConsent: true } },
      dependant: { select: { fullName: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
    },
  })

  if (!appointment) {
    return { error: 'Appointment not found.' as const, statusCode: 404 as const }
  }

  if (appointment.patientId !== userId) {
    return { error: 'You cannot initiate payment for another patient appointment.' as const, statusCode: 403 as const }
  }

  if (appointment.status === AppointmentStatus.CANCELLED || appointment.status === AppointmentStatus.NO_SHOW) {
    return { error: 'Payment cannot be initiated for cancelled appointments.' as const, statusCode: 400 as const }
  }

  if (
    appointment.paymentStatus === PaymentStatus.CAPTURED
    || appointment.paymentStatus === PaymentStatus.CASH_COLLECTED
    || appointment.paymentStatus === PaymentStatus.WAIVED
  ) {
    return { error: 'Payment has already been completed for this confirmed booking.' as const, statusCode: 409 as const }
  }

  if (typeof prisma.payment?.findUnique === 'function') {
    const existingByKey = await prisma.payment.findUnique({ where: { idempotencyKey: effectiveKey } })
    if (existingByKey && existingByKey.status === PaymentStatus.PENDING) {
      return { payment: existingByKey, reused: true }
    }
  }

  if (typeof prisma.payment?.findFirst === 'function') {
    const activePayment = await prisma.payment.findFirst({
      where: {
        appointmentId,
        status: { in: [PaymentStatus.CAPTURED, PaymentStatus.CASH_COLLECTED, PaymentStatus.WAIVED, PaymentStatus.PENDING] },
      },
      orderBy: { createdAt: 'desc' },
    })

    if (activePayment) {
      if (
        activePayment.status === PaymentStatus.CAPTURED
        || activePayment.status === PaymentStatus.CASH_COLLECTED
        || activePayment.status === PaymentStatus.WAIVED
      ) {
        return { error: 'Payment has already been completed for this confirmed booking.' as const, statusCode: 409 as const }
      }
      return { payment: activePayment, reused: true }
    }
  }

  const config = getRazorpayConfig()
  const chargePaise = amountPaise ?? (
    appointment.consultationFeePaise > 0
      ? appointment.consultationFeePaise
      : getConsultationFeePaise(appointment.isEmergency)
  )
  const patientName = appointment.dependant?.fullName || `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim()
  const customerPhone = appointment.patientMobile || appointment.patient.phone || undefined
  const upiIntentUrl = buildUpiIntentLink({
    amountPaise: chargePaise,
    reference: effectiveKey,
    patientName,
    tokenNumber: appointment.tokenNumber ?? undefined,
  })

  let provider = config.configured ? 'RAZORPAY' : 'RAZORPAY_PENDING'
  let providerOrderId = `order_pending_${randomUUID().slice(0, 12)}`
  let paymentLinkUrl = upiIntentUrl || buildPublicCheckoutUrl(appointmentId)

  if (config.configured && process.env.RAZORPAY_USE_PAYMENT_LINKS === 'true') {
    provider = 'RAZORPAY'
    try {
      const razorpayResponse = await razorpayTls13Request<{
        id: string
        short_url?: string
      }>(config, 'POST', '/v1/payment_links', {
        amount: chargePaise,
        currency: 'INR',
        reference_id: appointmentId,
        description: `Carepoint OP Token #${appointment.tokenNumber}`,
        customer: {
          name: patientName,
          ...(customerPhone ? { contact: customerPhone } : {}),
          ...(appointment.patient.email && !appointment.patient.email.endsWith('.local')
            ? { email: appointment.patient.email }
            : {}),
        },
        upi_link: true,
        notes: {
          appointmentId,
          idempotencyKey: effectiveKey,
        },
      })
      providerOrderId = razorpayResponse.id
      paymentLinkUrl = razorpayResponse.short_url || paymentLinkUrl
    } catch {
      // Keep Razorpay Standard Checkout link ready even if Payment Links API is skipped
    }
  }

  const paymentMethod = config.configured ? 'RAZORPAY_CHECKOUT' : 'RAZORPAY_PENDING'

  if (typeof prisma.payment?.create !== 'function') {
    return {
      payment: {
        id: randomUUID(),
        appointmentId,
        userId,
        transactionId: providerOrderId,
        provider,
        paymentMethod,
        idempotencyKey: effectiveKey,
        providerOrderId,
        amountPaise: chargePaise,
        currency: 'INR',
        paymentLinkUrl,
        upiIntentUrl,
        status: PaymentStatus.PENDING,
      },
      reused: false,
    }
  }

  const payment = await prisma.$transaction(async (tx) => {
    const created = await tx.payment.create({
      data: {
        appointmentId,
        userId,
        transactionId: providerOrderId,
        provider,
        paymentMethod,
        idempotencyKey: effectiveKey,
        providerOrderId,
        amountPaise: chargePaise,
        currency: 'INR',
        paymentLinkUrl,
        upiIntentUrl,
        status: PaymentStatus.PENDING,
      },
    })

    await tx.appointment.update({
      where: { id: appointmentId },
      data: {
        consultationFeePaise: chargePaise,
        paymentStatus: PaymentStatus.PENDING,
      },
    })

    return created
  })

  if (sendWhatsAppLink && customerPhone && (appointment.patient.whatsappConsent || appointment.patientMobile)) {
    const meta = getMetaConfiguration()
    if (meta) {
      const paymentLines = formatWhatsAppUpiPaymentBlock({
        amountPaise: chargePaise,
        tokenNumber: appointment.tokenNumber ?? 0,
        paymentLinkUrl,
        checkoutUrl: buildPublicCheckoutUrl(appointmentId),
        isEmergency: appointment.isEmergency,
      })
      await sendWhatsAppTextMessage(
        meta,
        customerPhone,
        `Complete your Carepoint OP payment:\n${paymentLines}\nYour slot is safely reserved.`,
      ).catch(() => undefined)
    }
  }

  return { payment, reused: false }
}

export async function confirmCapturedPayment(
  prisma: PrismaClient,
  {
    paymentId,
    providerOrderId,
    providerPaymentId,
    appointmentId,
    verificationSource = 'RAZORPAY',
    capturedAmountPaise,
    capturedCurrency,
  }: {
    paymentId?: string
    providerOrderId?: string
    providerPaymentId?: string
    appointmentId?: string
    verificationSource?: string
    capturedAmountPaise?: number | null
    capturedCurrency?: string | null
  },
) {
  if (providerPaymentId && typeof prisma.payment?.findUnique === 'function') {
    const alreadyCaptured = await prisma.payment.findUnique({
      where: { providerPaymentId },
    })
    if (alreadyCaptured?.status === PaymentStatus.CAPTURED) {
      return { alreadyCaptured: true, payment: alreadyCaptured }
    }
  }

  return prisma.$transaction(async (tx) => {
    const existing = paymentId
      ? await tx.payment.findUnique({ where: { id: paymentId } })
      : providerOrderId
        ? await tx.payment.findUnique({ where: { providerOrderId } })
        : appointmentId
          ? await tx.payment.findFirst({ where: { appointmentId }, orderBy: { createdAt: 'desc' } })
          : null

    if (!existing) {
      return null
    }

    if (
      existing.status === PaymentStatus.CAPTURED
      || existing.status === PaymentStatus.CASH_COLLECTED
      || existing.status === PaymentStatus.WAIVED
    ) {
      return { alreadyCaptured: true, payment: existing }
    }

    if (typeof tx.payment?.findFirst === 'function') {
      const siblingCaptured = await tx.payment.findFirst({
        where: {
          appointmentId: existing.appointmentId,
          id: { not: existing.id },
          status: PaymentStatus.CAPTURED,
        },
      })
      if (siblingCaptured && siblingCaptured.id !== existing.id && siblingCaptured.status === PaymentStatus.CAPTURED) {
        return { alreadyCaptured: true, payment: siblingCaptured }
      }
    }

    const now = new Date()
    const existingAppointment = await tx.appointment.findUnique({
      where: { id: existing.appointmentId },
      select: {
        id: true,
        clinicId: true,
        doctorId: true,
        appointmentDate: true,
        tokenNumber: true,
        status: true,
        consultationFeePaise: true,
      },
    })

    // Detect late payment on cancelled/expired slot or mismatched amount/currency -> flag for staff resolution
    const amountMismatch = typeof capturedAmountPaise === 'number'
      && existing.amountPaise > 0
      && capturedAmountPaise !== existing.amountPaise
    const currencyMismatch = Boolean(
      capturedCurrency && existing.currency && capturedCurrency.toUpperCase() !== existing.currency.toUpperCase(),
    )
    const lateCancelledSlot = Boolean(
      existingAppointment
      && (existingAppointment.status === AppointmentStatus.CANCELLED || existingAppointment.status === AppointmentStatus.NO_SHOW),
    )

    if (amountMismatch || currencyMismatch || lateCancelledSlot) {
      const reasonParts = [
        amountMismatch ? `Amount mismatch (expected ${existing.amountPaise} paise, got ${capturedAmountPaise})` : null,
        currencyMismatch ? `Currency mismatch (${capturedCurrency})` : null,
        lateCancelledSlot ? `Late payment received after reservation was ${existingAppointment?.status}` : null,
      ].filter(Boolean)
      const mismatchReason = reasonParts.join('; ').slice(0, 290)
      const flaggedPayment = await tx.payment.update({
        where: { id: existing.id },
        data: {
          status: PaymentStatus.MISMATCH_REVIEW,
          ...(providerPaymentId ? { providerPaymentId, transactionId: providerPaymentId } : {}),
          mismatchReason,
          verifiedSource: verificationSource,
          lastReconciledAt: now,
        },
      })
      if (existingAppointment) {
        await tx.appointment.update({
          where: { id: existing.appointmentId },
          data: { paymentStatus: PaymentStatus.MISMATCH_REVIEW },
        }).catch(() => undefined)
        await recordAppointmentStateEvent(tx, {
          clinicId: existingAppointment.clinicId ?? DEFAULT_CLINIC_ID,
          appointmentId: existing.appointmentId,
          eventType: 'PAYMENT_MISMATCH_FLAGGED',
          reason: mismatchReason,
          metadata: { providerPaymentId, verificationSource },
        })
      }
      return { alreadyCaptured: false, mismatch: true, payment: flaggedPayment, appointment: null }
    }

    const receiptNumber = (existing as { receiptNumber?: string | null }).receiptNumber
      || `RCPT-${now.getTime().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`

    const updatedPayment = await tx.payment.update({
      where: { id: existing.id },
      data: {
        status: PaymentStatus.CAPTURED,
        ...(providerPaymentId ? { providerPaymentId, transactionId: providerPaymentId } : {}),
        paidAt: now,
        verifiedSource: verificationSource,
        lastReconciledAt: now,
        failureReason: null,
        mismatchReason: null,
        receiptNumber,
      },
    })

    if (typeof tx.payment?.updateMany === 'function') {
      await tx.payment.updateMany({
        where: {
          appointmentId: existing.appointmentId,
          id: { not: existing.id },
          status: { in: [PaymentStatus.CREATED, PaymentStatus.PENDING] },
        },
        data: {
          status: PaymentStatus.EXPIRED,
          failureReason: 'Superseded by captured payment',
        },
      })
    }

    if (!existingAppointment) {
      return { alreadyCaptured: false, payment: updatedPayment, appointment: null }
    }

    const allocatedTokenNumber = existingAppointment.tokenNumber ?? await allocateNextTokenNumber(tx, {
      clinicId: existingAppointment.clinicId ?? DEFAULT_CLINIC_ID,
      doctorId: existingAppointment.doctorId,
      appointmentDate: existingAppointment.appointmentDate,
    })

    const promotedAppointment = await tx.appointment.update({
      where: { id: existing.appointmentId },
      data: {
        paymentStatus: PaymentStatus.CAPTURED,
        tokenNumber: allocatedTokenNumber,
        confirmedAt: now,
        reservedUntil: null,
        ...((existingAppointment.consultationFeePaise ?? 0) <= 0 && updatedPayment.amountPaise
          ? { consultationFeePaise: updatedPayment.amountPaise }
          : {}),
        ...(existingAppointment.status === AppointmentStatus.PENDING
          ? { status: AppointmentStatus.CONFIRMED }
          : {}),
      },
      include: {
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId: existingAppointment.clinicId ?? DEFAULT_CLINIC_ID,
      appointmentId: existing.appointmentId,
      eventType: 'PAYMENT_CONFIRMED_TOKEN_ALLOCATED',
      fromStatus: existingAppointment.status,
      toStatus: promotedAppointment.status,
      reason: `Verified via ${verificationSource}`,
      metadata: { tokenNumber: allocatedTokenNumber, receiptNumber },
    })

    if (promotedAppointment.status === AppointmentStatus.CONFIRMED) {
      await enqueueBookingConfirmation(tx, promotedAppointment)
    }

    return {
      alreadyCaptured: false,
      payment: updatedPayment,
      appointment: promotedAppointment,
    }
  })
}

export async function markPaymentFailed(
  prisma: PrismaClient,
  {
    paymentId,
    providerOrderId,
    reason,
  }: {
    paymentId?: string
    providerOrderId?: string
    reason: string
  },
) {
  const existing = paymentId
    ? await prisma.payment.findUnique({ where: { id: paymentId } })
    : providerOrderId
      ? await prisma.payment.findUnique({ where: { providerOrderId } })
      : null

  if (!existing || existing.status === PaymentStatus.CAPTURED) {
    return existing
  }

  return prisma.$transaction(async (tx) => {
    const failed = await tx.payment.update({
      where: { id: existing.id },
      data: {
        status: PaymentStatus.FAILED,
        failureReason: sanitizePlainText(reason, 280),
        lastReconciledAt: new Date(),
      },
    })

    // Keep appointment in PENDING state so patient never loses their chosen OP slot and can retry payment
    await tx.appointment.update({
      where: { id: existing.appointmentId },
      data: {
        paymentStatus: PaymentStatus.FAILED,
      },
    })

    return failed
  })
}

export async function reconcilePendingPayments(prisma: PrismaClient) {
  if (typeof prisma.payment?.findMany !== 'function') {
    return { checked: 0, captured: 0, failed: 0 }
  }

  const config = getRazorpayConfig()
  if (!config.configured) {
    return { checked: 0, captured: 0, failed: 0 }
  }

  const cutoff = new Date(Date.now() - 60_000)
  const pendingList = await prisma.payment.findMany({
    where: {
      status: PaymentStatus.PENDING,
      provider: 'RAZORPAY',
      providerOrderId: { not: null },
      createdAt: { lt: cutoff },
    },
    take: 20,
    orderBy: { createdAt: 'asc' },
  })

  let checked = 0
  let captured = 0
  let failed = 0

  for (const payment of pendingList) {
    const endpoint = resolveRazorpayStatusEndpoint(payment.providerOrderId)
    if (!endpoint) continue
    checked += 1
    try {
      const gatewayState = await razorpayTls13Request<{
        status?: string
        payments?: Array<{ payment_id?: string; status?: string }>
      }>(config, 'GET', endpoint.apiPath)

      if (gatewayState.status === 'paid') {
        let providerPaymentId = gatewayState.payments?.[0]?.payment_id || ''
        if (!providerPaymentId && endpoint.isOrder && payment.providerOrderId) {
          const orderPayments = await razorpayTls13Request<{
            items?: Array<{ id?: string; status?: string }>
          }>(config, 'GET', `/v1/orders/${payment.providerOrderId}/payments`).catch(() => null)
          providerPaymentId = orderPayments?.items?.find((p) => p.status === 'captured')?.id
            || orderPayments?.items?.[0]?.id
            || ''
        }
        providerPaymentId = providerPaymentId || `pay_${payment.providerOrderId}`
        const result = await confirmCapturedPayment(prisma, {
          paymentId: payment.id,
          providerPaymentId,
          verificationSource: 'RAZORPAY_RECONCILE',
        })
        if (result && !result.alreadyCaptured) {
          captured += 1
          const extraRecipients = await resolveWhatsAppSessionPhonesForAppointment(prisma, [
            result.appointment?.patientMobile,
            result.appointment?.patient?.phone,
          ])
          await sendPaymentConfirmedWhatsApp(result.appointment, result.payment, extraRecipients, prisma)
        }
      } else if (gatewayState.status === 'cancelled' || gatewayState.status === 'expired') {
        await markPaymentFailed(prisma, {
          paymentId: payment.id,
          reason: `Payment link ${gatewayState.status} before capture. You can retry without losing your slot.`,
        })
        failed += 1
      } else {
        await prisma.payment.update({
          where: { id: payment.id },
          data: { lastReconciledAt: new Date() },
        })
      }
    } catch {
      // Circuit breaker or transient network issue: leave PENDING for next scheduled pass
    }
  }

  return { checked, captured, failed }
}

export function expandPhoneCandidates(rawPhones: Array<string | null | undefined>) {
  const expanded = new Set<string>()
  for (const raw of rawPhones) {
    if (!raw) continue
    const trimmed = raw.trim()
    if (!trimmed) continue
    const digits = trimmed.replace(/\D/g, '')
    const lastTen = digits.length >= 10 ? digits.slice(-10) : digits
    expanded.add(trimmed)
    if (digits) expanded.add(`+${digits}`)
    if (lastTen) {
      expanded.add(`+91${lastTen}`)
      expanded.add(lastTen)
    }
  }
  return Array.from(expanded)
}

async function resolveWhatsAppSessionPhonesForAppointment(
  prisma: PrismaClient,
  rawPhones: Array<string | null | undefined>,
) {
  if (typeof prisma.whatsAppBookingSession?.findMany !== 'function') {
    return []
  }
  const phoneCandidates = expandPhoneCandidates(rawPhones)
  if (phoneCandidates.length === 0) {
    return []
  }
  const sessions = await prisma.whatsAppBookingSession.findMany({
    where: {
      OR: [
        { phone: { in: phoneCandidates } },
        { patientMobile: { in: phoneCandidates } },
      ],
    },
    select: { phone: true },
    take: 5,
  }).catch(() => [])
  return sessions.map((entry) => entry.phone)
}

async function sendPaymentConfirmedWhatsApp(
  appointment: {
    tokenNumber: number | null
    startTime: Date
    appointmentDate: Date
    consultationFeePaise?: number | null
    patientMobile?: string | null
    patient: { firstName: string; phone: string | null }
    doctor: { user: { firstName: string; lastName: string } }
    specialty: { name: string }
  } | null | undefined,
  payment?: {
    id?: string
    providerPaymentId?: string | null
    amountPaise?: number | null
    lastReconciledAt?: Date | null
  } | null,
  extraRecipients: Array<string | null | undefined> = [],
  prismaClient?: PrismaClient,
) {
  if (!appointment) return false
  const meta = getMetaConfiguration()
  const simulated = !meta && process.env.WHATSAPP_SIMULATED_MODE === 'true'
  if (!meta && !simulated) return false

  const recipients = Array.from(new Set(
    [
      appointment.patientMobile,
      appointment.patient.phone,
      ...extraRecipients,
    ]
      .map((entry) => entry?.trim() || '')
      .filter(Boolean),
  ))
  if (recipients.length === 0) return false

  const timeZone = process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'
  const dateStr = getClinicDateKey(appointment.appointmentDate, 'UTC')
  const timeStr = formatClinicTime(appointment.startTime, timeZone)
  const paidPaise = payment?.amountPaise ?? appointment.consultationFeePaise ?? 0
  const paymentRef = payment?.providerPaymentId || payment?.id || ''
  const paidAt = formatClinicTime(payment?.lastReconciledAt ?? new Date(), timeZone)
  const receiptDetails = [
    paidPaise > 0 ? `Amount Paid: INR ${formatAmountInr(paidPaise)}` : null,
    paymentRef ? `Payment Ref: ${paymentRef}` : null,
    `Time: ${paidAt}`,
  ].filter(Boolean).join('\n')
  const tokenLabel = appointment.tokenNumber ? `#${appointment.tokenNumber}` : 'Confirmed'
  const message = `OP Booking Confirmed!\nPayment Receipt · Carepoint Clinic\nStatus: PAID & OP CONFIRMED\nOP Token Number: ${tokenLabel}\nDoctor: Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName} (${appointment.specialty.name})\nSchedule: ${dateStr} at ${timeStr}${receiptDetails ? `\n${receiptDetails}` : ''}`

  if (simulated) {
    for (const recipient of recipients) {
      recordSimulatedWhatsAppMessage({ to: recipient, type: 'PAYMENT_RECEIPT', body: message })
    }
    return true
  }

  let sentCount = 0
  await Promise.all(
    recipients.map((recipient) => sendWhatsAppTextMessage(meta!, recipient, message)
      .then(() => {
        sentCount += 1
      })
      .catch((err) => {
        console.warn('Payment receipt WhatsApp delivery failed:', err instanceof Error ? err.message : 'unknown error')
      })),
  )

  if (sentCount > 0 && payment?.id && typeof prismaClient?.payment?.update === 'function') {
    await prismaClient.payment.update({
      where: { id: payment.id },
      data: { whatsappReceiptSentAt: new Date() },
    }).catch(() => undefined)
  }

  return sentCount > 0
}

export async function verifyAppointmentPaymentByStaff(
  prisma: PrismaClient,
  {
    appointmentId,
    providerReference,
    method = 'CLINIC_DESK',
    recordedByUserId,
    reason,
    callerClinicId,
  }: {
    appointmentId: string
    providerReference?: string
    method?: 'CLINIC_DESK' | 'CASH' | 'PAY_AT_CLINIC' | 'WAIVED'
    recordedByUserId?: string
    reason?: string
    callerClinicId?: string
  },
) {
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    select: {
      id: true,
      clinicId: true,
      doctorId: true,
      appointmentDate: true,
      tokenNumber: true,
      patientId: true,
      status: true,
      isEmergency: true,
      paymentStatus: true,
      consultationFeePaise: true,
    },
  })

  if (!appointment) {
    return { error: 'Appointment not found.' as const, statusCode: 404 as const }
  }
  const apptClinicId = (appointment as { clinicId?: string }).clinicId
  if (callerClinicId && apptClinicId && apptClinicId !== callerClinicId) {
    return { error: 'Appointment does not belong to your clinic.' as const, statusCode: 403 as const }
  }

  if (appointment.status === AppointmentStatus.CANCELLED || appointment.status === AppointmentStatus.NO_SHOW) {
    return { error: 'Payment cannot be verified for cancelled appointments.' as const, statusCode: 400 as const }
  }

  const cleanRef = providerReference ? sanitizePlainText(providerReference, 80) : undefined
  const existing = typeof prisma.payment?.findFirst === 'function'
    ? await prisma.payment.findFirst({
      where: { appointmentId },
      orderBy: { createdAt: 'desc' },
    })
    : null

  if (method === 'CLINIC_DESK' && existing) {
    const confirmed = await confirmCapturedPayment(prisma, {
      paymentId: existing.id,
      providerPaymentId: existing.providerPaymentId || cleanRef || `desk_${randomUUID().slice(0, 12)}`,
      verificationSource: 'CLINIC_DESK',
    })
    if (confirmed && !confirmed.alreadyCaptured) {
      await sendPaymentConfirmedWhatsApp(confirmed.appointment, confirmed.payment, [], prisma)
    }
    return {
      payment: confirmed?.payment ?? existing,
      appointment: confirmed?.appointment ?? appointment,
      alreadyCaptured: Boolean(confirmed?.alreadyCaptured),
    }
  }

  const chargePaise = method === 'WAIVED'
    ? 0
    : (appointment.consultationFeePaise > 0
      ? appointment.consultationFeePaise
      : getConsultationFeePaise(appointment.isEmergency))
  const mappedPaymentStatus = method === 'CASH'
    ? PaymentStatus.CASH_COLLECTED
    : method === 'PAY_AT_CLINIC'
      ? PaymentStatus.PAY_AT_CLINIC
      : method === 'WAIVED'
        ? PaymentStatus.WAIVED
        : PaymentStatus.CAPTURED

  const now = new Date()
  const providerLabel = method === 'CASH' ? 'CASH' : method === 'WAIVED' ? 'WAIVER' : 'CLINIC_DESK'
  const prefix = method === 'CASH' ? 'cash' : method === 'WAIVED' ? 'waiv' : 'desk'
  const providerPaymentId = cleanRef || `${prefix}_${randomUUID().slice(0, 12)}`
  const receiptNumber = `RCPT-${now.getTime().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`

  const createdResult = await prisma.$transaction(async (tx) => {
    const allocatedTokenNumber = appointment.tokenNumber ?? await allocateNextTokenNumber(tx, {
      clinicId: appointment.clinicId ?? DEFAULT_CLINIC_ID,
      doctorId: appointment.doctorId,
      appointmentDate: appointment.appointmentDate,
    })

    const payment = await tx.payment.create({
      data: {
        clinicId: appointment.clinicId ?? DEFAULT_CLINIC_ID,
        appointmentId,
        userId: appointment.patientId,
        recordedByUserId: recordedByUserId ?? null,
        transactionId: providerPaymentId,
        receiptNumber,
        provider: providerLabel,
        paymentMethod: method,
        idempotencyKey: `${prefix}_${appointmentId}_${randomUUID().slice(0, 8)}`,
        providerOrderId: `${prefix}_ord_${randomUUID().slice(0, 12)}`,
        providerPaymentId,
        amountPaise: chargePaise,
        currency: 'INR',
        status: mappedPaymentStatus,
        isCashDrawerEntry: method === 'CASH',
        failureReason: reason ? sanitizePlainText(reason, 280) : null,
        paidAt: method === 'PAY_AT_CLINIC' ? null : now,
        verifiedSource: providerLabel,
        lastReconciledAt: now,
      },
    })

    const promotedAppointment = await tx.appointment.update({
      where: { id: appointmentId },
      data: {
        consultationFeePaise: chargePaise,
        paymentStatus: mappedPaymentStatus,
        tokenNumber: allocatedTokenNumber,
        confirmedAt: now,
        reservedUntil: null,
        ...(appointment.status === AppointmentStatus.PENDING
          ? { status: AppointmentStatus.CONFIRMED }
          : {}),
      },
      include: {
        patient: { select: { firstName: true, phone: true, whatsappConsent: true } },
        doctor: { include: { user: { select: { firstName: true, lastName: true } } } },
        specialty: { select: { name: true } },
      },
    })

    await recordAppointmentStateEvent(tx, {
      clinicId: appointment.clinicId ?? DEFAULT_CLINIC_ID,
      appointmentId,
      actorUserId: recordedByUserId ?? null,
      eventType: `PAYMENT_${mappedPaymentStatus}`,
      fromStatus: appointment.status,
      toStatus: promotedAppointment.status,
      reason: reason || `Recorded by staff (${method})`,
      metadata: { receiptNumber, tokenNumber: allocatedTokenNumber, method },
    })

    await recordAuditLog(tx, {
      clinicId: appointment.clinicId ?? DEFAULT_CLINIC_ID,
      actorUserId: recordedByUserId ?? null,
      action: 'DESK_PAYMENT_RECORDED',
      resourceType: 'Payment',
      resourceId: payment.id,
      summary: `Recorded ${method} (${chargePaise} paise) for token #${allocatedTokenNumber}`,
    })

    if (promotedAppointment.status === AppointmentStatus.CONFIRMED) {
      await enqueueBookingConfirmation(tx, promotedAppointment)
    }

    return { payment, appointment: promotedAppointment }
  })

  if (method !== 'PAY_AT_CLINIC') {
    await sendPaymentConfirmedWhatsApp(createdResult.appointment, createdResult.payment, [], prisma)
  }
  return {
    payment: createdResult.payment,
    appointment: createdResult.appointment,
    alreadyCaptured: false,
  }
}

export async function confirmDirectUpiByRecord(
  prisma: PrismaClient,
  {
    paymentId,
    appointmentId,
    userId,
    utr,
    sendWhatsAppReceipt = true,
  }: {
    paymentId?: string
    appointmentId?: string
    userId: string
    utr: string
    sendWhatsAppReceipt?: boolean
  },
) {
  let payment: { id: string; userId: string; status: PaymentStatus; provider: string } | null = paymentId
    ? await prisma.payment.findUnique({ where: { id: paymentId } })
    : null

  if (!payment && appointmentId) {
    payment = await prisma.payment.findFirst({
      where: { appointmentId, userId },
      orderBy: { createdAt: 'desc' },
    })
    if (!payment) {
      const initRes = await initiateAppointmentPayment(prisma, {
        appointmentId,
        userId,
        sendWhatsAppLink: false,
      })
      if ('error' in initRes) {
        return { statusCode: initRes.statusCode ?? 400, error: initRes.error }
      }
      payment = initRes.payment
    }
  }

  if (!payment || payment.userId !== userId) {
    return { statusCode: 404, error: 'Payment record not found.' }
  }

  if (payment.status === PaymentStatus.CAPTURED) {
    return {
      statusCode: 200,
      body: {
        status: 'CAPTURED',
        payment,
        verifiedAutomatic: true,
        message: 'Payment is already captured and OP token is confirmed.',
      },
    }
  }

  const config = getRazorpayConfig()
  if (config.configured && payment.provider === 'RAZORPAY' && (payment as { providerOrderId?: string | null }).providerOrderId?.startsWith('plink_')) {
    return {
      statusCode: 400,
      error: 'Razorpay payment link is active — complete checkout or click Verify Payment Status to confirm automatically.',
    }
  }

  const cleanUtr = sanitizePlainText(utr, 64)
  const duplicate = typeof prisma.payment?.findFirst === 'function'
    ? await prisma.payment.findFirst({
      where: {
        id: { not: payment.id },
        OR: [
          { transactionId: cleanUtr },
          { providerPaymentId: cleanUtr },
        ],
      },
      select: { id: true },
    })
    : null
  if (duplicate) {
    return { statusCode: 409, error: 'That UTR / transaction reference is already linked to another payment.' }
  }

  await prisma.payment.update({
    where: { id: payment.id },
    data: { paymentMethod: 'UPI' },
  })

  const confirmed = await confirmCapturedPayment(prisma, {
    paymentId: payment.id,
    providerPaymentId: cleanUtr,
  })

  if (!confirmed) {
    return { statusCode: 404, error: 'Unable to confirm payment record.' }
  }

  if (!confirmed.alreadyCaptured && sendWhatsAppReceipt) {
    const extraRecipients = await resolveWhatsAppSessionPhonesForAppointment(prisma, [
      confirmed.appointment?.patientMobile,
      confirmed.appointment?.patient?.phone,
    ])
    await sendPaymentConfirmedWhatsApp(confirmed.appointment, confirmed.payment, extraRecipients)
  }

  return {
    statusCode: 200,
    body: {
      status: 'CAPTURED',
      payment: confirmed.payment,
      appointment: confirmed.appointment ?? null,
      verifiedAutomatic: true,
      message: 'Payment confirmed & OP Token approved automatically!',
    },
  }
}

async function resolveWhatsAppPhoneCandidates(
  prisma: PrismaClient,
  phone: string,
) {
  const session = typeof prisma.whatsAppBookingSession?.findUnique === 'function'
    ? await prisma.whatsAppBookingSession.findUnique({ where: { phone } }).catch(() => null)
    : null
  return expandPhoneCandidates([phone, session?.patientMobile])
}

export async function findUnpaidWhatsAppAppointment(
  prisma: PrismaClient,
  phone: string,
) {
  if (typeof prisma.appointment?.findFirst !== 'function') {
    return null
  }

  const phoneCandidates = await resolveWhatsAppPhoneCandidates(prisma, phone)
  if (phoneCandidates.length === 0) {
    return null
  }

  return prisma.appointment.findFirst({
    where: {
      status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW, AppointmentStatus.COMPLETED] },
      OR: [
        { paymentStatus: PaymentStatus.PENDING },
        { paymentStatus: null },
        { status: AppointmentStatus.PENDING },
      ],
      AND: {
        OR: [
          { patientMobile: { in: phoneCandidates } },
          { patient: { phone: { in: phoneCandidates } } },
        ],
      },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      patientId: true,
      tokenNumber: true,
      consultationFeePaise: true,
    },
  })
}

export async function checkWhatsAppPaymentStatusByPhone(
  prisma: PrismaClient,
  phone: string,
) {
  if (typeof prisma.appointment?.findFirst !== 'function') {
    return { found: false as const }
  }

  const phoneCandidates = await resolveWhatsAppPhoneCandidates(prisma, phone)
  if (phoneCandidates.length === 0) {
    return { found: false as const }
  }

  const appointment = await prisma.appointment.findFirst({
    where: {
      status: { notIn: [AppointmentStatus.CANCELLED, AppointmentStatus.NO_SHOW] },
      OR: [
        { patientMobile: { in: phoneCandidates } },
        { patient: { phone: { in: phoneCandidates } } },
      ],
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      patientId: true,
      tokenNumber: true,
      appointmentDate: true,
      startTime: true,
      status: true,
      isEmergency: true,
      consultationFeePaise: true,
      paymentStatus: true,
      patient: { select: { firstName: true, lastName: true } },
      dependant: { select: { fullName: true } },
      doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
      specialty: { select: { name: true } },
    },
  })

  if (!appointment) {
    return { found: false as const }
  }

  let latestPayment = typeof prisma.payment?.findFirst === 'function'
    ? await prisma.payment.findFirst({
      where: { appointmentId: appointment.id },
      orderBy: { createdAt: 'desc' },
    })
    : null

  const config = getRazorpayConfig()
  const statusEndpoint = resolveRazorpayStatusEndpoint(latestPayment?.providerOrderId)
  if (
    latestPayment
    && latestPayment.status !== PaymentStatus.CAPTURED
    && latestPayment.status !== PaymentStatus.CASH_COLLECTED
    && latestPayment.status !== PaymentStatus.WAIVED
    && config.configured
    && latestPayment.provider === 'RAZORPAY'
    && statusEndpoint
  ) {
    try {
      const gatewayState = await razorpayTls13Request<{
        status?: string
        payments?: Array<{ payment_id?: string }>
      }>(config, 'GET', statusEndpoint.apiPath)
      if (gatewayState.status === 'paid') {
        const providerPaymentId = gatewayState.payments?.[0]?.payment_id || `pay_${latestPayment.providerOrderId}`
        const confirmed = await confirmCapturedPayment(prisma, {
          paymentId: latestPayment.id,
          providerPaymentId,
        })
        if (confirmed?.payment) {
          latestPayment = confirmed.payment
        }
      }
    } catch {
      // Fall back cleanly to DB status
    }
  }

  const paidStatuses = new Set<PaymentStatus>([
    PaymentStatus.CAPTURED,
    PaymentStatus.CASH_COLLECTED,
    PaymentStatus.WAIVED,
  ])
  const isPaid = (latestPayment?.status ? paidStatuses.has(latestPayment.status) : false)
    || (appointment.paymentStatus ? paidStatuses.has(appointment.paymentStatus) : false)
  const amountPaise = latestPayment?.amountPaise ?? (
    appointment.consultationFeePaise > 0
      ? appointment.consultationFeePaise
      : getConsultationFeePaise(appointment.isEmergency)
  )

  return {
    found: true as const,
    paid: isPaid,
    appointment,
    payment: latestPayment,
    amountPaise,
    upiVpa: getClinicUpiVpa(),
    checkoutUrl: buildPublicCheckoutUrl(appointment.id),
  }
}

export async function confirmPendingUpiByPhoneAndUtr(
  prisma: PrismaClient,
  {
    phone,
    utr,
  }: {
    phone: string
    utr: string
  },
) {
  const unpaidAppointment = await findUnpaidWhatsAppAppointment(prisma, phone)

  if (!unpaidAppointment) {
    const cleanUtr = sanitizePlainText(utr, 64)
    const phoneCandidates = await resolveWhatsAppPhoneCandidates(prisma, phone)
    if (typeof prisma.payment?.findFirst === 'function' && phoneCandidates.length > 0) {
      const existingCaptured = await prisma.payment.findFirst({
        where: {
          status: PaymentStatus.CAPTURED,
          OR: [
            { transactionId: cleanUtr },
            { providerPaymentId: cleanUtr },
          ],
          appointment: {
            OR: [
              { patientMobile: { in: phoneCandidates } },
              { patient: { phone: { in: phoneCandidates } } },
            ],
          },
        },
        include: {
          appointment: {
            select: {
              id: true,
              tokenNumber: true,
              appointmentDate: true,
              startTime: true,
              status: true,
              consultationFeePaise: true,
              patient: { select: { firstName: true, lastName: true } },
              doctor: { select: { user: { select: { firstName: true, lastName: true } } } },
              specialty: { select: { name: true } },
            },
          },
        },
      }).catch(() => null)
      if (existingCaptured) {
        return {
          statusCode: 200 as const,
          body: {
            status: 'CAPTURED',
            payment: existingCaptured,
            appointment: existingCaptured.appointment ?? null,
            verifiedAutomatic: true,
            alreadyConfirmedWithUtr: true,
            message: 'Payment is already verified and OP Token is CONFIRMED.',
          },
        }
      }
    }
    return {
      statusCode: 404 as const,
      error: 'No unpaid OP booking found waiting for UTR on this WhatsApp number. Send "Hi" to book an OP or check your payment status.',
    }
  }

  return confirmDirectUpiByRecord(prisma, {
    appointmentId: unpaidAppointment.id,
    userId: unpaidAppointment.patientId,
    utr,
    sendWhatsAppReceipt: false,
  })
}

export function createPaymentRouter(prisma: PrismaClient) {
  const router = Router()
  const { paymentLimiter } = createRateLimiters()

  router.get('/appointment/:appointmentId', authenticate, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const callerClinicId = authUser.clinicId || DEFAULT_CLINIC_ID

    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    if (typeof prisma.appointment?.findUnique === 'function') {
      const targetAppt = await prisma.appointment.findUnique({
        where: { id: parsedId.data },
        select: { clinicId: true, patientId: true },
      }).catch(() => null) as { clinicId?: string; patientId?: string } | null
      if (targetAppt) {
        if (targetAppt.clinicId && targetAppt.clinicId !== callerClinicId) {
          response.status(403).json({ error: 'Appointment belongs to a different clinic.' })
          return
        }
        if (authUser.role === UserRole.PATIENT && targetAppt.patientId !== authUser.id) {
          response.status(403).json({ error: 'You cannot inspect another patient payment.' })
          return
        }
      }
    }

    const payments = typeof prisma.payment?.findMany === 'function'
      ? await prisma.payment.findMany({
        where: { appointmentId: parsedId.data, ...(authUser.role === UserRole.PATIENT ? { userId: authUser.id } : { clinicId: callerClinicId }) },
        orderBy: { createdAt: 'desc' },
        take: 10,
      })
      : []

    response.json({
      payments,
      upiVpa: getClinicUpiVpa(),
      upiPayeeName: getClinicUpiPayeeName(),
      razorpayConfigured: getRazorpayConfig().configured,
      razorpayKeyId: getRazorpayConfig().configured ? getRazorpayConfig().keyId : null,
    })
  })

  router.post(
    '/appointment/:appointmentId/verify',
    authenticate,
    authorize(UserRole.ADMIN, UserRole.STAFF),
    paymentLimiter,
    async (request: Request, response: Response) => {
      const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
      if (!parsedId.success) {
        response.status(400).json({ error: 'Invalid appointment id.' })
        return
      }

      const parsedBody = z.object({
        providerReference: z.string().trim().min(2).max(80).optional(),
      }).safeParse(request.body ?? {})

      const authUser = requireAuthUser(request)
      const result = await verifyAppointmentPaymentByStaff(prisma, {
        appointmentId: parsedId.data,
        recordedByUserId: authUser.id,
        callerClinicId: authUser.clinicId || DEFAULT_CLINIC_ID,
        ...(parsedBody.success && parsedBody.data.providerReference
          ? { providerReference: parsedBody.data.providerReference }
          : {}),
      })

      if ('error' in result) {
        response.status(result.statusCode ?? 400).json({ error: result.error })
        return
      }

      response.json({
        status: 'CAPTURED',
        payment: result.payment,
        appointment: result.appointment,
        alreadyCaptured: result.alreadyCaptured,
      })
    },
  )

  router.post('/initiate', authenticate, paymentLimiter, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)

    const parsed = z.object({
      appointmentId: z.string().uuid(),
      idempotencyKey: z.string().trim().min(4).max(120).optional(),
    }).safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid payment request.' })
      return
    }

    const result = await initiateAppointmentPayment(prisma, {
      appointmentId: parsed.data.appointmentId,
      userId: authUser.id,
      idempotencyKey: parsed.data.idempotencyKey,
    })

    if ('error' in result) {
      response.status(result.statusCode ?? 400).json({ error: result.error })
      return
    }

    response.status(result.reused ? 200 : 201).json({
      payment: result.payment,
      reused: result.reused,
      upiVpa: getClinicUpiVpa(),
      upiPayeeName: getClinicUpiPayeeName(),
      razorpayConfigured: getRazorpayConfig().configured,
      razorpayKeyId: getRazorpayConfig().configured ? getRazorpayConfig().keyId : null,
    })
  })

  const utrConfirmationSchema = z.object({
    paymentId: z.string().uuid().optional(),
    appointmentId: z.string().uuid().optional(),
    utr: z.string().trim().regex(
      /^[A-Za-z0-9]{12,32}$/,
      'Enter the valid 12-digit UPI UTR (or 12–32 character bank reference ID).',
    ),
  })

  async function handleDirectUpiConfirm(
    request: Request,
    response: Response,
    overridePaymentId?: string,
  ) {
    const authUser = requireAuthUser(request)
    const parsed = utrConfirmationSchema.safeParse({
      ...(request.body ?? {}),
      ...(overridePaymentId ? { paymentId: overridePaymentId } : {}),
    })

    if (!parsed.success || (!parsed.data.paymentId && !parsed.data.appointmentId)) {
      response.status(400).json({
        error: parsed.success
          ? 'A paymentId or appointmentId is required.'
          : (parsed.error.issues[0]?.message ?? 'Enter a valid 12-digit UPI UTR reference.'),
      })
      return
    }

    const result = await confirmDirectUpiByRecord(prisma, {
      paymentId: parsed.data.paymentId,
      appointmentId: parsed.data.appointmentId,
      userId: authUser.id,
      utr: parsed.data.utr,
    })
    if ('error' in result) {
      response.status(result.statusCode).json({ error: result.error })
      return
    }
    response.status(result.statusCode).json(result.body)
  }

  router.get('/public/:appointmentId', paymentLimiter, async (request: Request, response: Response) => {
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    const sig = typeof request.query.sig === 'string' ? request.query.sig : ''
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }
    if (!verifyPublicPaymentSignature(parsedId.data, sig)) {
      response.status(401).json({ error: 'Invalid or expired payment checkout link.' })
      return
    }

    const appointment = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: {
        id: true,
        patientId: true,
        tokenNumber: true,
        appointmentDate: true,
        startTime: true,
        status: true,
        isEmergency: true,
        consultationFeePaise: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true } },
        doctor: {
          select: {
            user: { select: { firstName: true, lastName: true } },
            specialty: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    })
    if (!appointment) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }

    let payment: {
      id: string
      amountPaise: number
      status: PaymentStatus
      provider: string
      paymentMethod: string
      transactionId: string | null
    } | null = appointment.payments?.[0] ?? (
      typeof prisma.payment?.findFirst === 'function'
        ? await prisma.payment.findFirst({
          where: { appointmentId: appointment.id },
          orderBy: { createdAt: 'desc' },
        })
        : null
    )
    if (!payment && appointment.status !== AppointmentStatus.CANCELLED && appointment.status !== AppointmentStatus.NO_SHOW) {
      const initRes = await initiateAppointmentPayment(prisma, {
        appointmentId: appointment.id,
        userId: appointment.patientId,
        sendWhatsAppLink: false,
      })
      if (!('error' in initRes)) {
        payment = initRes.payment
      }
    }

    const amountPaise = payment?.amountPaise ?? (
      appointment.consultationFeePaise > 0
        ? appointment.consultationFeePaise
        : getConsultationFeePaise(appointment.isEmergency)
    )
    const upiVpa = getClinicUpiVpa()
  const tokenForUpi = appointment.tokenNumber ?? undefined
    const cleanUpiUrl = buildUpiIntentLink({
      amountPaise,
      tokenNumber: tokenForUpi,
      includeAmount: true,
    })
    const openAmountUpiUrl = buildUpiIntentLink({
      amountPaise,
      tokenNumber: tokenForUpi,
      includeAmount: false,
    })
    const patientName = appointment.dependant?.fullName
      || `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim()
    const doctorFullName = `${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`.trim()

    response.json({
      appointment: {
        id: appointment.id,
        tokenNumber: appointment.tokenNumber,
        appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
        scheduledAt: appointment.startTime.toISOString(),
        slotLabel: formatClinicTime(appointment.startTime, process.env.CLINIC_TIME_ZONE ?? 'UTC'),
        status: appointment.status,
        isEmergency: appointment.isEmergency,
        consultationFeePaise: amountPaise,
        patientName,
        doctor: {
          fullName: `Dr. ${doctorFullName}`,
          specialization: appointment.doctor.specialty?.name ?? 'General OP',
        },
      },
      payment: payment
        ? {
          id: payment.id,
          amountPaise: payment.amountPaise,
          status: payment.status,
          provider: payment.provider,
          paymentMethod: payment.paymentMethod,
          transactionId: payment.transactionId,
          upiVpa,
          upiPayeeName: getClinicUpiPayeeName(),
          upiIntentUrl: cleanUpiUrl,
          openAmountUpiUrl,
          checkoutUrl: buildPublicCheckoutUrl(appointment.id),
        }
        : null,
      clinicUpiVpa: upiVpa,
      clinicUpiPayeeName: getClinicUpiPayeeName(),
      razorpayConfigured: getRazorpayConfig().configured,
      razorpayKeyId: getRazorpayConfig().configured ? getRazorpayConfig().keyId : null,
    })
  })

  router.post('/public/:appointmentId/confirm-upi', paymentLimiter, async (request: Request, response: Response) => {
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    const bodySig = typeof request.body?.sig === 'string' ? request.body.sig : ''
    const querySig = typeof request.query.sig === 'string' ? request.query.sig : ''
    const sig = bodySig || querySig

    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }
    if (!verifyPublicPaymentSignature(parsedId.data, sig)) {
      response.status(401).json({ error: 'Invalid or expired payment checkout link.' })
      return
    }

    const parsedUtr = z.object({
      utr: z.string().trim().regex(
        /^[A-Za-z0-9]{12,32}$/,
        'Enter the valid 12-digit UPI UTR (or 12–32 character bank reference ID).',
      ),
    }).safeParse(request.body ?? {})
    if (!parsedUtr.success) {
      response.status(400).json({
        error: parsedUtr.error.issues[0]?.message ?? 'Enter a valid 12-digit UPI UTR reference.',
      })
      return
    }

    const appointment = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: { id: true, patientId: true },
    })
    if (!appointment) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }

    const result = await confirmDirectUpiByRecord(prisma, {
      appointmentId: appointment.id,
      userId: appointment.patientId,
      utr: parsedUtr.data.utr,
    })
    if ('error' in result) {
      response.status(result.statusCode).json({ error: result.error })
      return
    }
    response.status(result.statusCode).json(result.body)
  })

  router.post('/confirm-upi', authenticate, paymentLimiter, (request: Request, response: Response) => (
    handleDirectUpiConfirm(request, response)
  ))

  router.post('/:id/submit-utr', authenticate, paymentLimiter, (request: Request, response: Response) => {
    const parsedId = z.string().uuid().safeParse(request.params.id)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid payment id.' })
      return
    }
    return handleDirectUpiConfirm(request, response, parsedId.data)
  })

  router.post('/verify', authenticate, paymentLimiter, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsed = z.object({
      razorpay_order_id: z.string().trim().min(4).max(128),
      razorpay_payment_id: z.string().trim().min(4).max(128),
      razorpay_signature: z.string().trim().min(16).max(256),
    }).safeParse(request.body)

    if (!parsed.success) {
      response.status(400).json({ error: 'Valid Razorpay order ID, payment ID, and signature are required.' })
      return
    }

    const config = getRazorpayConfig()
    if (!config.configured) {
      response.status(503).json({ error: 'Razorpay gateway keys are not configured.' })
      return
    }

    const signaturePayload = `${parsed.data.razorpay_order_id}|${parsed.data.razorpay_payment_id}`
    if (!verifyHmacSha256Signature(signaturePayload, config.keySecret, parsed.data.razorpay_signature)) {
      response.status(401).json({ error: 'Invalid Razorpay payment signature.' })
      return
    }

    const existingOrder = await prisma.payment.findUnique({
      where: { providerOrderId: parsed.data.razorpay_order_id },
    }) as ({ id: string; userId: string; clinicId?: string } & Record<string, unknown>) | null
    if (!existingOrder || existingOrder.userId !== authUser.id || (existingOrder.clinicId && existingOrder.clinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID))) {
      response.status(404).json({ error: 'Payment order not found.' })
      return
    }

    const confirmed = await confirmCapturedPayment(prisma, {
      paymentId: existingOrder.id,
      providerPaymentId: parsed.data.razorpay_payment_id,
    })
    if (confirmed && !confirmed.alreadyCaptured) {
      await sendPaymentConfirmedWhatsApp(confirmed.appointment, confirmed.payment)
    }

    response.json({
      status: 'CAPTURED',
      payment: confirmed?.payment ?? existingOrder,
      appointment: confirmed?.appointment ?? null,
      verifiedServerSide: true,
    })
  })

  router.post('/:id/reconcile', authenticate, paymentLimiter, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)

    const parsedId = z.string().uuid().safeParse(request.params.id)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid payment id.' })
      return
    }

    const payment = await prisma.payment.findUnique({ where: { id: parsedId.data } }) as ({ id: string; userId: string; clinicId?: string; status: PaymentStatus; provider: string; providerOrderId: string | null } & Record<string, unknown>) | null
    if (!payment || payment.userId !== authUser.id || (payment.clinicId && payment.clinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID))) {
      response.status(404).json({ error: 'Payment record not found.' })
      return
    }

    if (payment.status === PaymentStatus.CAPTURED) {
      response.json({ status: 'CAPTURED', payment, verifiedServerSide: true })
      return
    }

    const config = getRazorpayConfig()
    const statusTarget = resolveRazorpayStatusEndpoint(payment.providerOrderId)
    if (!config.configured || payment.provider !== 'RAZORPAY' || !statusTarget) {
      // Never trust client claim alone; require configured server gateway & live Razorpay ID to verify capture
      await prisma.payment.update({
        where: { id: payment.id },
        data: { lastReconciledAt: new Date() },
      })
      response.json({
        status: payment.status,
        payment,
        verifiedServerSide: false,
        message: statusTarget
          ? 'Waiting for gateway webhook confirmation. Your OP slot remains held.'
          : 'Click PhonePe / Paytm / GPay or Online Banking above to complete payment.',
      })
      return
    }

    try {
      const gatewayState = await razorpayTls13Request<{
        status?: string
        payments?: Array<{ payment_id?: string }>
      }>(config, 'GET', statusTarget.apiPath)

      if (gatewayState.status === 'paid') {
        let providerPaymentId = gatewayState.payments?.[0]?.payment_id || ''
        if (!providerPaymentId && statusTarget.isOrder && payment.providerOrderId) {
          const orderPayments = await razorpayTls13Request<{
            items?: Array<{ id?: string; status?: string }>
          }>(config, 'GET', `/v1/orders/${payment.providerOrderId}/payments`).catch(() => null)
          providerPaymentId = orderPayments?.items?.find((p) => p.status === 'captured')?.id
            || orderPayments?.items?.[0]?.id
            || ''
        }
        providerPaymentId = providerPaymentId || `pay_${payment.providerOrderId}`
        const confirmed = await confirmCapturedPayment(prisma, {
          paymentId: payment.id,
          providerPaymentId,
          verificationSource: 'RAZORPAY_RECONCILE',
        })
        const extraRecipients = await resolveWhatsAppSessionPhonesForAppointment(prisma, [
          confirmed?.appointment?.patientMobile,
          confirmed?.appointment?.patient?.phone,
        ])
        await sendPaymentConfirmedWhatsApp(confirmed?.appointment, confirmed?.payment ?? payment, extraRecipients, prisma)
        response.json({
          status: 'CAPTURED',
          payment: confirmed?.payment ?? payment,
          verifiedServerSide: true,
        })
        return
      }

      if (gatewayState.status === 'cancelled' || gatewayState.status === 'expired') {
        const failed = await markPaymentFailed(prisma, {
          paymentId: payment.id,
          reason: `Payment ${gatewayState.status}. Retry without losing your slot.`,
        })
        response.json({
          status: 'FAILED',
          payment: failed,
          verifiedServerSide: true,
        })
        return
      }

      response.json({
        status: 'PENDING',
        payment,
        verifiedServerSide: true,
        message: 'Payment is still pending with UPI provider. Your OP slot remains safely held.',
      })
    } catch {
      response.status(503).json({
        error: 'Payment gateway is temporarily unreachable; your slot is safe and server reconciliation will retry automatically.',
      })
    }
  })

  router.get('/receipt/:appointmentId', authenticate, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    const appointment = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: {
        id: true,
        clinicId: true,
        patientId: true,
        tokenNumber: true,
        appointmentDate: true,
        startTime: true,
        status: true,
        source: true,
        isEmergency: true,
        consultationFeePaise: true,
        paymentStatus: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true, relationship: true } },
        doctor: {
          select: {
            user: { select: { firstName: true, lastName: true } },
            specialty: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    })

    if (!appointment) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }
    const apptClinicId = (appointment as { clinicId?: string }).clinicId
    if (apptClinicId && apptClinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID)) {
      response.status(403).json({ error: 'Receipt belongs to a different clinic.' })
      return
    }
    if (authUser.role === UserRole.PATIENT && appointment.patientId !== authUser.id) {
      response.status(403).json({ error: 'You cannot access another patient receipt.' })
      return
    }

    const latestPayment = appointment.payments?.[0] ?? null
    response.json({
      reprint: true,
      receipt: {
        receiptNumber: latestPayment?.receiptNumber ?? `RCPT-${appointment.id.slice(0, 8).toUpperCase()}`,
        appointmentId: appointment.id,
        tokenNumber: appointment.tokenNumber,
        patientName: appointment.dependant?.fullName || `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim(),
        doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
        specialty: appointment.doctor.specialty?.name ?? 'General OP',
        appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
        slotTime: formatClinicTime(appointment.startTime, process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'),
        appointmentStatus: appointment.status,
        paymentStatus: latestPayment?.status ?? appointment.paymentStatus ?? 'PENDING',
        paymentMethod: latestPayment?.paymentMethod ?? 'ONLINE',
        amountPaise: latestPayment?.amountPaise ?? appointment.consultationFeePaise ?? 0,
        transactionId: latestPayment?.transactionId ?? null,
        paidAt: latestPayment?.paidAt ?? null,
      },
    })
  })

  return router
}

export function createRazorpayCheckoutRouter(prisma: PrismaClient) {
  const router = Router()
  const { paymentLimiter } = createRateLimiters()

  const createOrderBodySchema = z.object({
    appointmentId: z.string().uuid().optional(),
    sig: z.string().trim().min(16).max(128).optional(),
    amount: z.number().int().optional(),
    currency: z.string().trim().min(3).max(8).default('INR'),
    receipt: z.string().trim().min(1).max(40).optional(),
  })

  router.post('/create-order', paymentLimiter, async (request: Request, response: Response) => {
    const parsed = createOrderBodySchema.safeParse(request.body ?? {})
    if (!parsed.success) {
      response.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid order payload.' })
      return
    }

    const { appointmentId, sig, amount, currency, receipt } = parsed.data

    if (appointmentId) {
      const authUser = getOptionalAuthUser(request)
      const validPublicSig = Boolean(sig && verifyPublicPaymentSignature(appointmentId, sig))
      if (!authUser && !validPublicSig) {
        response.status(401).json({ error: 'Authentication or valid checkout signature is required.' })
        return
      }

      const appointment = await prisma.appointment.findUnique({
        where: { id: appointmentId },
        select: {
          id: true,
          clinicId: true,
          patientId: true,
          status: true,
          isEmergency: true,
          tokenNumber: true,
          consultationFeePaise: true,
        },
      })
      if (!appointment) {
        response.status(404).json({ error: 'Appointment not found.' })
        return
      }
      const apptClinicId = (appointment as { clinicId?: string }).clinicId
      if (authUser && apptClinicId && apptClinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID)) {
        response.status(403).json({ error: 'Appointment belongs to a different clinic.' })
        return
      }
      if (!validPublicSig && authUser && authUser.role === UserRole.PATIENT && appointment.patientId !== authUser.id) {
        response.status(403).json({ error: 'You cannot pay for another patient appointment.' })
        return
      }
      if (appointment.status === AppointmentStatus.CANCELLED || appointment.status === AppointmentStatus.NO_SHOW) {
        response.status(400).json({ error: 'Cancelled appointments cannot be paid.' })
        return
      }

      let paymentRecord: { id: string; status: PaymentStatus; amountPaise: number } | null =
        typeof prisma.payment?.findFirst === 'function'
          ? await prisma.payment.findFirst({
            where: { appointmentId: appointment.id },
            orderBy: { createdAt: 'desc' },
          })
          : null

      if (!paymentRecord) {
        const initRes = await initiateAppointmentPayment(prisma, {
          appointmentId: appointment.id,
          userId: appointment.patientId,
          sendWhatsAppLink: false,
        })
        if ('error' in initRes) {
          response.status(initRes.statusCode ?? 400).json({ error: initRes.error })
          return
        }
        paymentRecord = initRes.payment
      }

      if (
        paymentRecord.status === PaymentStatus.CAPTURED
        || paymentRecord.status === PaymentStatus.CASH_COLLECTED
        || paymentRecord.status === PaymentStatus.WAIVED
      ) {
        response.status(409).json({ error: 'Payment is already completed for this OP booking.' })
        return
      }

      const chargePaise = paymentRecord.amountPaise > 0
        ? paymentRecord.amountPaise
        : (appointment.consultationFeePaise > 0
          ? appointment.consultationFeePaise
          : getConsultationFeePaise(appointment.isEmergency))

      const orderResult = await createRazorpayStandardOrder({
        amountPaise: chargePaise,
        currency,
        receipt: receipt || `op_${appointment.id.replace(/-/g, '').slice(0, 24)}`,
        notes: {
          appointmentId: appointment.id,
          tokenNumber: appointment.tokenNumber ? String(appointment.tokenNumber) : 'HOLD',
        },
      })
      if ('error' in orderResult) {
        response.status(orderResult.statusCode).json({ error: orderResult.error })
        return
      }

      if (typeof prisma.payment?.update === 'function') {
        await prisma.$transaction(async (tx) => {
          await tx.payment.update({
            where: { id: paymentRecord.id },
            data: {
              status: PaymentStatus.PENDING,
              provider: 'RAZORPAY',
              paymentMethod: 'RAZORPAY_CHECKOUT',
              providerOrderId: orderResult.order.order_id,
              transactionId: orderResult.order.order_id,
              failureReason: null,
            },
          })
          if (typeof tx.appointment?.update === 'function') {
            await tx.appointment.update({
              where: { id: appointment.id },
              data: {
                paymentStatus: PaymentStatus.PENDING,
                consultationFeePaise: chargePaise,
              },
            }).catch(() => undefined)
          }
        })
      }

      response.json({
        ...orderResult.order,
        paymentId: paymentRecord.id,
        appointmentId: appointment.id,
      })
      return
    }

    if (amount === undefined || !Number.isInteger(amount) || amount < 100) {
      response.status(400).json({ error: 'Amount in paise must be an integer >= 100.' })
      return
    }

    const orderResult = await createRazorpayStandardOrder({
      amountPaise: amount,
      currency,
      receipt: receipt || `rcpt_${Date.now()}`,
    })
    if ('error' in orderResult) {
      response.status(orderResult.statusCode).json({ error: orderResult.error })
      return
    }

    response.json(orderResult.order)
  })

  router.post('/verify-payment', paymentLimiter, async (request: Request, response: Response) => {
    const parsed = z.object({
      appointmentId: z.string().uuid().optional(),
      razorpay_order_id: z.string().trim().min(1),
      razorpay_payment_id: z.string().trim().min(1),
      razorpay_signature: z.string().trim().min(1),
    }).safeParse(request.body ?? {})

    if (!parsed.success) {
      response.status(400).json({
        verified: false,
        error: 'razorpay_order_id, razorpay_payment_id, and razorpay_signature are required.',
      })
      return
    }

    const config = getRazorpayConfig()
    if (!config.configured) {
      response.status(503).json({ verified: false, error: 'Razorpay gateway keys are not configured.' })
      return
    }

    const signaturePayload = `${parsed.data.razorpay_order_id}|${parsed.data.razorpay_payment_id}`
    if (!verifyHmacSha256Signature(signaturePayload, config.keySecret, parsed.data.razorpay_signature)) {
      response.status(400).json({ verified: false, error: 'Invalid Razorpay payment signature.' })
      return
    }

    let existingOrder = typeof prisma.payment?.findUnique === 'function'
      ? await prisma.payment.findUnique({
        where: { providerOrderId: parsed.data.razorpay_order_id },
      })
      : null

    if (!existingOrder && parsed.data.appointmentId && typeof prisma.payment?.findFirst === 'function') {
      existingOrder = await prisma.payment.findFirst({
        where: { appointmentId: parsed.data.appointmentId },
        orderBy: { createdAt: 'desc' },
      })
    }

    if (existingOrder) {
      if (typeof prisma.payment?.update === 'function') {
        await prisma.payment.update({
          where: { id: existingOrder.id },
          data: {
            paymentMethod: 'RAZORPAY_CHECKOUT',
            providerOrderId: parsed.data.razorpay_order_id,
          },
        }).catch(() => undefined)
      }
      const confirmed = await confirmCapturedPayment(prisma, {
        paymentId: existingOrder.id,
        providerPaymentId: parsed.data.razorpay_payment_id,
        verificationSource: 'RAZORPAY_CHECKOUT',
      })
      let whatsappReceiptSent = false
      if (confirmed && !confirmed.alreadyCaptured) {
        const extraRecipients = await resolveWhatsAppSessionPhonesForAppointment(prisma, [
          confirmed.appointment?.patientMobile,
          confirmed.appointment?.patient?.phone,
        ])
        whatsappReceiptSent = await sendPaymentConfirmedWhatsApp(confirmed.appointment, confirmed.payment, extraRecipients, prisma)
      }

      response.json({
        success: true,
        verified: true,
        status: 'CAPTURED',
        whatsappReceiptSent,
        payment: confirmed?.payment ?? existingOrder,
        appointment: confirmed?.appointment ?? null,
        message: 'Payment verified & OP Token approved automatically!',
      })
      return
    }

    response.json({
      success: true,
      verified: true,
      status: 'CAPTURED',
      orderId: parsed.data.razorpay_order_id,
      paymentId: parsed.data.razorpay_payment_id,
      message: 'Razorpay signature verified.',
    })
  })

  router.get('/receipt/:appointmentId', authenticate, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    const appointment = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: {
        id: true,
        clinicId: true,
        patientId: true,
        tokenNumber: true,
        appointmentDate: true,
        startTime: true,
        status: true,
        source: true,
        isEmergency: true,
        consultationFeePaise: true,
        paymentStatus: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true, relationship: true } },
        doctor: {
          select: {
            user: { select: { firstName: true, lastName: true } },
            specialty: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    })

    if (!appointment) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }
    const apptClinicId = (appointment as { clinicId?: string }).clinicId
    if (apptClinicId && apptClinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID)) {
      response.status(403).json({ error: 'Receipt belongs to a different clinic.' })
      return
    }
    if (authUser.role === UserRole.PATIENT && appointment.patientId !== authUser.id) {
      response.status(403).json({ error: 'You cannot access another patient receipt.' })
      return
    }

    const latestPayment = appointment.payments?.[0] ?? null
    response.json({
      reprint: true,
      receipt: {
        receiptNumber: latestPayment?.receiptNumber ?? `RCPT-${appointment.id.slice(0, 8).toUpperCase()}`,
        appointmentId: appointment.id,
        tokenNumber: appointment.tokenNumber,
        patientName: appointment.dependant?.fullName || `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim(),
        doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
        specialty: appointment.doctor.specialty?.name ?? 'General OP',
        appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
        slotTime: formatClinicTime(appointment.startTime, process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'),
        appointmentStatus: appointment.status,
        paymentStatus: latestPayment?.status ?? appointment.paymentStatus ?? 'PENDING',
        paymentMethod: latestPayment?.paymentMethod ?? 'ONLINE',
        amountPaise: latestPayment?.amountPaise ?? appointment.consultationFeePaise ?? 0,
        transactionId: latestPayment?.transactionId ?? null,
        paidAt: latestPayment?.paidAt ?? null,
      },
    })
  })

  return router
}

export function createPaymentWebhookRouter(prisma: PrismaClient) {
  const router = Router()

  router.post('/', async (request: Request & { rawBody?: Buffer }, response: Response) => {
    const config = getRazorpayConfig()
    const signature = request.get('x-razorpay-signature')
    const rawBody = request.rawBody ?? Buffer.from(JSON.stringify(request.body ?? {}))

    if (process.env.NODE_ENV === 'production' && !config.webhookSecret) {
      response.status(503).json({ error: 'Payment webhook secret is not configured in production.' })
      return
    }

    if (config.webhookSecret) {
      if (!verifyHmacSha256Signature(rawBody, config.webhookSecret, signature)) {
        response.status(401).json({ error: 'Invalid payment webhook signature.' })
        return
      }
    }

    const body = (request.body ?? {}) as {
      event?: string
      payload?: {
        payment?: {
          entity?: {
            id?: string
            order_id?: string
            amount?: number
            currency?: string
            error_description?: string
            notes?: { appointmentId?: string }
          }
        }
        order?: { entity?: { id?: string; receipt?: string; amount?: number; currency?: string; notes?: { appointmentId?: string } } }
        payment_link?: { entity?: { id?: string; reference_id?: string; amount?: number; currency?: string } }
        refund?: { entity?: { id?: string; payment_id?: string; status?: string; amount?: number } }
      }
    }

    const eventName = body.event ?? ''
    const paymentEntity = body.payload?.payment?.entity
    const orderEntity = body.payload?.order?.entity
    const linkEntity = body.payload?.payment_link?.entity
    const refundEntity = body.payload?.refund?.entity
    const providerOrderId = linkEntity?.id || paymentEntity?.order_id || orderEntity?.id
    const providerPaymentId = paymentEntity?.id
    const appointmentId = linkEntity?.reference_id || paymentEntity?.notes?.appointmentId || orderEntity?.notes?.appointmentId
    const capturedAmountPaise = paymentEntity?.amount ?? orderEntity?.amount ?? linkEntity?.amount ?? null
    const capturedCurrency = paymentEntity?.currency ?? orderEntity?.currency ?? linkEntity?.currency ?? null

    if (eventName === 'payment.captured' || eventName === 'payment_link.paid' || eventName === 'order.paid') {
      const confirmed = await confirmCapturedPayment(prisma, {
        providerOrderId,
        providerPaymentId,
        appointmentId,
        verificationSource: 'RAZORPAY_WEBHOOK',
        capturedAmountPaise,
        capturedCurrency,
      })
      if (confirmed && !confirmed.alreadyCaptured && !confirmed.mismatch) {
        const extraRecipients = await resolveWhatsAppSessionPhonesForAppointment(prisma, [
          confirmed.appointment?.patientMobile,
          confirmed.appointment?.patient?.phone,
        ])
        await sendPaymentConfirmedWhatsApp(confirmed.appointment, confirmed.payment, extraRecipients, prisma)
      }
      response.json({
        status: confirmed?.mismatch
          ? 'mismatch_flagged'
          : confirmed?.alreadyCaptured
            ? 'idempotent_duplicate'
            : 'confirmed',
      })
      return
    }

    if (eventName === 'refund.processed' || eventName === 'refund.failed' || eventName === 'refund.created') {
      const refundId = refundEntity?.id
      const payId = refundEntity?.payment_id
      const refundModel = (prisma as {
        refundRequest?: {
          findFirst?: (args: unknown) => Promise<{ id: string; appointmentId: string; paymentId: string; status: string } | null>
          update?: (args: unknown) => Promise<unknown>
        }
      }).refundRequest
      if (refundId && typeof refundModel?.findFirst === 'function') {
        const reqRow = await refundModel.findFirst({
          where: {
            OR: [
              { providerRefundId: refundId },
              ...(payId ? [{ payment: { providerPaymentId: payId } }] : []),
            ],
          },
        }).catch(() => null)
        if (reqRow) {
          const nextRefundStatus = eventName === 'refund.processed'
            ? RefundStatus.PROCESSED
            : eventName === 'refund.failed'
              ? RefundStatus.FAILED
              : RefundStatus.PROCESSING
          await refundModel.update?.({
            where: { id: reqRow.id },
            data: {
              status: nextRefundStatus,
              providerRefundId: refundId,
              ...(nextRefundStatus === RefundStatus.PROCESSED ? { processedAt: new Date() } : {}),
            },
          })
          if (nextRefundStatus === RefundStatus.PROCESSED) {
            await prisma.payment.update({
              where: { id: reqRow.paymentId },
              data: { status: PaymentStatus.REFUNDED },
            }).catch(() => undefined)
            await prisma.appointment.update({
              where: { id: reqRow.appointmentId },
              data: { paymentStatus: PaymentStatus.REFUNDED },
            }).catch(() => undefined)
          }
        }
      }
      response.json({ status: 'refund_event_processed' })
      return
    }

    if (eventName === 'payment.failed') {
      await markPaymentFailed(prisma, {
        providerOrderId,
        reason: paymentEntity?.error_description || 'UPI payment declined or timed out.',
      })
      response.json({ status: 'recorded_failure' })
      return
    }

    response.json({ status: 'ignored' })
  })

  router.get('/receipt/:appointmentId', authenticate, async (request: Request, response: Response) => {
    const authUser = requireAuthUser(request)
    const parsedId = z.string().uuid().safeParse(request.params.appointmentId)
    if (!parsedId.success) {
      response.status(400).json({ error: 'Invalid appointment id.' })
      return
    }

    const appointment = await prisma.appointment.findUnique({
      where: { id: parsedId.data },
      select: {
        id: true,
        clinicId: true,
        patientId: true,
        tokenNumber: true,
        appointmentDate: true,
        startTime: true,
        status: true,
        source: true,
        isEmergency: true,
        consultationFeePaise: true,
        paymentStatus: true,
        patient: { select: { firstName: true, lastName: true } },
        dependant: { select: { fullName: true, relationship: true } },
        doctor: {
          select: {
            user: { select: { firstName: true, lastName: true } },
            specialty: { select: { name: true } },
          },
        },
        payments: { orderBy: { createdAt: 'desc' }, take: 1 },
      },
    })

    if (!appointment) {
      response.status(404).json({ error: 'Appointment not found.' })
      return
    }
    const apptClinicId = (appointment as { clinicId?: string }).clinicId
    if (apptClinicId && apptClinicId !== (authUser.clinicId || DEFAULT_CLINIC_ID)) {
      response.status(403).json({ error: 'Receipt belongs to a different clinic.' })
      return
    }
    if (authUser.role === UserRole.PATIENT && appointment.patientId !== authUser.id) {
      response.status(403).json({ error: 'You cannot access another patient receipt.' })
      return
    }

    const latestPayment = appointment.payments?.[0] ?? null
    response.json({
      reprint: true,
      receipt: {
        receiptNumber: latestPayment?.receiptNumber ?? `RCPT-${appointment.id.slice(0, 8).toUpperCase()}`,
        appointmentId: appointment.id,
        tokenNumber: appointment.tokenNumber,
        patientName: appointment.dependant?.fullName || `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim(),
        doctorName: `Dr. ${appointment.doctor.user.firstName} ${appointment.doctor.user.lastName}`,
        specialty: appointment.doctor.specialty?.name ?? 'General OP',
        appointmentDate: appointment.appointmentDate.toISOString().slice(0, 10),
        slotTime: formatClinicTime(appointment.startTime, process.env.CLINIC_TIME_ZONE ?? 'Asia/Kolkata'),
        appointmentStatus: appointment.status,
        paymentStatus: latestPayment?.status ?? appointment.paymentStatus ?? 'PENDING',
        paymentMethod: latestPayment?.paymentMethod ?? 'ONLINE',
        amountPaise: latestPayment?.amountPaise ?? appointment.consultationFeePaise ?? 0,
        transactionId: latestPayment?.transactionId ?? null,
        paidAt: latestPayment?.paidAt ?? null,
      },
    })
  })

  return router
}
