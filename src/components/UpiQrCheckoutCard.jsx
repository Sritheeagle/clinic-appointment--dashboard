import { useEffect, useState } from 'react'
import QRCode from 'qrcode'

export function buildCleanUpiQrTargets({
  payRecord,
  upiId = '9182030946-2@axl',
  feePaise = 200,
  tokenNumber,
}) {
  const effectiveVpa = String(payRecord?.upiVpa || upiId || '9182030946-2@axl').trim()
  const amountInr = ((feePaise || 200) / 100).toFixed(2)
  const payeeName = encodeURIComponent('Carepoint Clinic')
  const tokenParam = tokenNumber ? `&tn=${encodeURIComponent(`OP Token ${tokenNumber}`)}` : ''

  // Use clean P2P NPCI UPI URI: literal '@' in pa=, no merchant 'tr=', no '#' or '+'
  // so PhonePe/GPay do not block personal VPAs with "declined for security reasons".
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
  tokenNumber,
  payRecord,
  upiId = '9182030946-2@axl',
  feePaise = 200,
  feeRupeeLabel,
  feeTypeLabel,
  isRazorpay = false,
  utrValue = '',
  onUtrChange,
  onConfirmUtr,
  busy = false,
  copied = false,
  onCopyUpi,
}) {
  const [qrMode, setQrMode] = useState('open')
  const appLinks = buildCleanUpiQrTargets({
    payRecord,
    upiId,
    feePaise,
    tokenNumber,
  })
  const activeQrUrl = qrMode === 'open' ? appLinks.openAmountUpiUrl : appLinks.standardUpiUrl

  return (
    <>
      <div className="upi-qr-card" data-qr-mode={qrMode}>
        <UpiQrImage upiUrl={activeQrUrl} tokenNumber={tokenNumber} />
        <div className="upi-qr-details">
          <span className="payment-link-note">
            <strong>Scan QR in PhonePe / GPay / Paytm</strong> and pay <strong>{feeRupeeLabel}</strong> ({feeTypeLabel}) — Static P2P QR avoids NPCI security &amp; risk policy blocks.
          </span>
          <div className="upi-qr-mode-row" style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
            <button
              type="button"
              className={`specialty-choice${qrMode === 'open' ? ' selected' : ''}`}
              aria-pressed={qrMode === 'open'}
              onClick={() => setQrMode('open')}
            >
              Simple Open-Amount QR (enter {feeRupeeLabel} manually)
            </button>
            <button
              type="button"
              className={`specialty-choice${qrMode === 'preset' ? ' selected' : ''}`}
              aria-pressed={qrMode === 'preset'}
              onClick={() => setQrMode('preset')}
            >
              Preset {feeRupeeLabel} QR
            </button>
          </div>
          <span className="payment-link-note">
            UPI ID: <code>{appLinks.effectiveVpa}</code>{' '}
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
          <span className="payment-link-note" style={{ fontSize: '12px', color: '#475569' }}>
            Note: Personal UPI IDs block self-transfers (`{appLinks.effectiveVpa}`). Pay <strong>{feeRupeeLabel}</strong> from another UPI account via Static QR or To UPI ID, then enter your 12-digit UTR below.
          </span>
          {appLinks.hostedCheckoutUrl && (
            <div className="upi-app-row">
              <a className="upi-app-btn upi-app-btn-primary" href={appLinks.hostedCheckoutUrl} target="_blank" rel="noreferrer">
                Online Banking / Card / UPI Checkout ({feeRupeeLabel})
              </a>
            </div>
          )}
        </div>
      </div>
      {!isRazorpay && (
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
