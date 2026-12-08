import { useEffect, useState } from 'react'
import QRCode from 'qrcode'
import { startRazorpayStandardCheckout } from '../razorpay-checkout.js'

export function buildCleanUpiQrTargets({
  payRecord,
  upiId = 'q374832599@ybl',
  upiPayeeName = 'SAI srinivasa automobiles',
  feePaise = 200,
  tokenNumber,
}) {
  const effectiveVpa = String(payRecord?.upiVpa || upiId || 'q374832599@ybl').trim()
  const effectivePayeeName = String(payRecord?.upiPayeeName || upiPayeeName || 'SAI srinivasa automobiles').trim()
  const amountInr = ((feePaise || 200) / 100).toFixed(2)
  const payeeName = encodeURIComponent(effectivePayeeName)
  const tokenParam = tokenNumber ? `&tn=${encodeURIComponent(`OP Token ${tokenNumber}`)}` : ''

  // Clean NPCI UPI URI: literal '@' in pa=, no synthetic 'tr=', no '#' or '+'
  // so verified merchant VPAs (q374832599@ybl) open smoothly on PhonePe, GPay, and Paytm.
  const presetFromApi = typeof payRecord?.upiIntentUrl === 'string'
    && payRecord.upiIntentUrl.startsWith('upi://pay?')
    && !payRecord.upiIntentUrl.includes('tr=')
    && !payRecord.upiIntentUrl.includes('%40')
    ? payRecord.upiIntentUrl
    : `upi://pay?pa=${effectiveVpa}&pn=${payeeName}&am=${amountInr}&cu=INR${tokenParam}`

  const openAmountUpiUrl = typeof payRecord?.openAmountUpiUrl === 'string'
    && payRecord.openAmountUpiUrl.startsWith('upi://pay?')
    ? payRecord.openAmountUpiUrl
    : `upi://pay?pa=${effectiveVpa}&pn=${payeeName}&cu=INR`

  const hostedCheckoutUrl = payRecord?.paymentLinkUrl?.startsWith('https://')
    ? payRecord.paymentLinkUrl
    : ''

  return {
    effectiveVpa,
    effectivePayeeName,
    standardUpiUrl: presetFromApi,
    openAmountUpiUrl,
    hostedCheckoutUrl,
  }
}

export function UpiQrImage({ upiUrl, tokenNumber }) {
  const [src, setSrc] = useState('')
  useEffect(() => {
    let active = true
    if (!upiUrl) {
      setSrc('')
      return undefined
    }
    QRCode.toDataURL(upiUrl, { width: 176, margin: 1 })
      .then((dataUrl) => {
        if (active) setSrc(dataUrl)
      })
      .catch(() => {
        if (active) setSrc('')
      })
    return () => {
      active = false
    }
  }, [upiUrl])

  if (!src) return null
  return (
    <div className="upi-qr-visual">
      <img src={src} alt="Scan with PhonePe, Paytm, Google Pay or any UPI app" width={176} height={176} />
      <a
        className="specialty-choice upi-qr-save"
        href={src}
        download={`carepoint-op-token-${tokenNumber ?? 'upi'}-qr.png`}
      >
        Save QR
      </a>
    </div>
  )
}

export default function UpiQrCheckoutCard({
  idKey,
  appointmentId,
  sig,
  tokenNumber,
  patientName,
  patientEmail,
  patientPhone,
  payRecord,
  upiId = 'q374832599@ybl',
  upiPayeeName = 'SAI srinivasa automobiles',
  feePaise = 200,
  feeRupeeLabel,
  feeTypeLabel,
  isRazorpay = false,
  razorpayEnabled = false,
  razorpayKeyId = '',
  utrValue = '',
  onUtrChange,
  onConfirmUtr,
  onRazorpaySuccess,
  onRazorpayError,
  onRazorpayNotice,
  busy = false,
  copied = false,
  onCopyUpi,
}) {
  const [qrMode, setQrMode] = useState('preset')
  const [razorpayBusy, setRazorpayBusy] = useState(false)
  const appLinks = buildCleanUpiQrTargets({
    payRecord,
    upiId,
    upiPayeeName,
    feePaise,
    tokenNumber,
  })
  const activeQrUrl = qrMode === 'open' ? appLinks.openAmountUpiUrl : appLinks.standardUpiUrl
  const effectiveRazorpayKey = razorpayKeyId || import.meta.env.VITE_RAZORPAY_KEY_ID || ''
  const showRazorpayButton = Boolean(razorpayEnabled || isRazorpay || effectiveRazorpayKey)

  async function handleRazorpayClick() {
    setRazorpayBusy(true)
    onRazorpayError?.('')
    onRazorpayNotice?.('')
    try {
      await startRazorpayStandardCheckout({
        appointmentId: appointmentId || idKey,
        sig,
        amountPaise: feePaise,
        tokenNumber,
        patientName,
        patientEmail,
        patientPhone,
        razorpayKeyId: effectiveRazorpayKey,
        onSuccess: (verified) => {
          onRazorpaySuccess?.(verified)
        },
        onError: (message) => {
          onRazorpayError?.(message)
        },
        onDismiss: (message) => {
          onRazorpayNotice?.(message)
        },
      })
    } catch (err) {
      onRazorpayError?.(err?.message || 'Unable to launch Razorpay checkout.')
    } finally {
      setRazorpayBusy(false)
    }
  }

  return (
    <>
      {showRazorpayButton && (
        <div className="razorpay-action-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', marginTop: '6px' }}>
          <button
            type="button"
            className="portal-primary-button razorpay-checkout-button"
            disabled={busy || razorpayBusy}
            onClick={handleRazorpayClick}
          >
            {razorpayBusy ? 'Opening Razorpay…' : `Pay ${feeRupeeLabel} Online (Razorpay · UPI / Card / NetBanking)`}
          </button>
        </div>
      )}
      <div className="upi-qr-card" data-qr-mode={qrMode}>
        <UpiQrImage upiUrl={activeQrUrl} tokenNumber={tokenNumber} />
        <div className="upi-qr-details">
          <span className="payment-link-note">
            <strong>Scan QR or tap Pay via UPI App</strong> to pay <strong>{feeRupeeLabel}</strong> ({feeTypeLabel}) to <strong>{appLinks.effectivePayeeName}</strong>.
          </span>
          <div className="upi-qr-mode-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            <button
              type="button"
              className={`specialty-choice${qrMode === 'preset' ? ' selected' : ''}`}
              aria-pressed={qrMode === 'preset'}
              onClick={() => setQrMode('preset')}
            >
              Preset {feeRupeeLabel} QR
            </button>
            <button
              type="button"
              className={`specialty-choice${qrMode === 'open' ? ' selected' : ''}`}
              aria-pressed={qrMode === 'open'}
              onClick={() => setQrMode('open')}
            >
              Simple Open-Amount QR (enter {feeRupeeLabel} manually)
            </button>
          </div>
          <span className="payment-link-note">
            Merchant UPI ID: <code>{appLinks.effectiveVpa}</code>{' '}
            <button
              type="button"
              className="specialty-choice"
              onClick={() => {
                navigator.clipboard?.writeText(appLinks.effectiveVpa).catch(() => undefined)
                onCopyUpi?.(idKey)
              }}
            >
              {copied ? 'Copied UPI ID' : 'Copy UPI ID'}
            </button>
          </span>
          <div className="upi-app-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
            <a className="upi-app-btn upi-app-btn-primary" href={appLinks.standardUpiUrl}>
              Pay via UPI App ({feeRupeeLabel})
            </a>
            {appLinks.hostedCheckoutUrl && (
              <a className="upi-app-btn" href={appLinks.hostedCheckoutUrl} target="_blank" rel="noreferrer">
                Online Banking / Card / UPI Checkout ({feeRupeeLabel})
              </a>
            )}
          </div>
          <span className="payment-link-note" style={{ fontSize: '12px', color: '#475569' }}>
            After paying <strong>{feeRupeeLabel}</strong> to <strong>{appLinks.effectivePayeeName}</strong> (from a patient UPI account), enter your 12-digit UTR below for instant OP confirmation.
          </span>
        </div>
      </div>
      {!payRecord?.providerOrderId?.startsWith('plink_') && (
        <div className="utr-submit-row">
          <input
            type="text"
            aria-label="12-digit UPI UTR or Transaction Reference ID"
            placeholder={`Paid ${feeRupeeLabel}? Enter 12-digit UPI UTR Ref ID…`}
            value={utrValue}
            maxLength={32}
            onChange={(event) => onUtrChange?.(event.target.value)}
          />
          <button
            type="button"
            className="portal-primary-button"
            disabled={busy}
            onClick={onConfirmUtr}
          >
            {busy ? 'Confirming…' : 'Confirm Payment & Get OP Approval'}
          </button>
        </div>
      )}
    </>
  )
}
