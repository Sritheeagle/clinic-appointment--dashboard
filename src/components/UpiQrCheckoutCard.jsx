import { useState } from 'react'
import { startRazorpayStandardCheckout } from '../razorpay-checkout.js'

export default function UpiQrCheckoutCard({
  idKey,
  appointmentId,
  sig,
  tokenNumber,
  patientName,
  patientEmail,
  patientPhone,
  payRecord,
  feePaise = 200,
  feeRupeeLabel,
  feeTypeLabel,
  razorpayEnabled = false,
  razorpayKeyId = '',
  onRazorpaySuccess,
  onRazorpayError,
  onRazorpayNotice,
  busy = false,
}) {
  const [activeMethod, setActiveMethod] = useState('')
  const effectiveRazorpayKey = razorpayKeyId || import.meta.env.VITE_RAZORPAY_KEY_ID || ''
  const isHostedLink = payRecord?.paymentLinkUrl?.startsWith('https://rzp.io')
  const isBusy = busy || Boolean(activeMethod)

  async function launchRazorpay(preferredMethod) {
    setActiveMethod(preferredMethod)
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
        preferredMethod,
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
      setActiveMethod('')
    }
  }

  return (
    <div className="upi-qr-card" style={{ display: 'grid', gap: '8px' }}>
      <span className="payment-link-note">
        <strong>Pay {feeRupeeLabel} ({feeTypeLabel}) securely via Razorpay</strong> — automatic OP approval as soon as payment completes.
      </span>
      <div className="razorpay-action-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
        <button
          type="button"
          className="portal-primary-button razorpay-checkout-button"
          disabled={isBusy}
          onClick={() => launchRazorpay('upi')}
        >
          {activeMethod === 'upi'
            ? 'Opening PhonePe / Paytm / GPay…'
            : `PhonePe / Paytm / GPay (UPI · ${feeRupeeLabel})`}
        </button>
        <button
          type="button"
          className="portal-secondary-button razorpay-netbanking-button"
          disabled={isBusy}
          onClick={() => launchRazorpay('netbanking')}
        >
          {activeMethod === 'netbanking'
            ? 'Opening Online Banking…'
            : `Online Banking / Card (${feeRupeeLabel})`}
        </button>
        {isHostedLink && (
          <a
            className="upi-app-btn"
            href={payRecord.paymentLinkUrl}
            target="_blank"
            rel="noreferrer"
          >
            Razorpay Payment Link ({feeRupeeLabel})
          </a>
        )}
      </div>
      {!razorpayEnabled && !effectiveRazorpayKey && (
        <span className="payment-link-note" style={{ fontSize: '12px', color: '#b45309' }}>
          Razorpay test/live keys are not active on the server yet — add `RAZORPAY_KEY_ID` &amp; `RAZORPAY_KEY_SECRET` in Render Environment to enable live modal payments.
        </span>
      )}
    </div>
  )
}
