import { useEffect, useState } from 'react'
import { api } from '../api.js'
import UpiQrCheckoutCard from './UpiQrCheckoutCard.jsx'

export default function PublicPayPage({ appointmentId, sig, onNavigate }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [details, setDetails] = useState(null)
  const [utrDraft, setUtrDraft] = useState('')
  const [confirmBusy, setConfirmBusy] = useState(false)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    let active = true
    async function load() {
      setLoading(true)
      setError('')
      try {
        const res = await api(`/api/payments/public/${encodeURIComponent(appointmentId)}?sig=${encodeURIComponent(sig)}`)
        if (active) {
          setDetails(res)
        }
      } catch (err) {
        if (active) {
          setError(err.message || 'Unable to load payment link.')
        }
      } finally {
        if (active) {
          setLoading(false)
        }
      }
    }
    void load()
    return () => {
      active = false
    }
  }, [appointmentId, sig])

  async function handleConfirmUtr() {
    const cleanUtr = utrDraft.trim()
    if (!/^[A-Za-z0-9]{12,32}$/.test(cleanUtr)) {
      setError('Enter the valid 12-digit UPI UTR / transaction reference from PhonePe, GPay, or Paytm.')
      return
    }
    setError('')
    setNotice('')
    setConfirmBusy(true)
    try {
      const result = await api(`/api/payments/public/${encodeURIComponent(appointmentId)}/confirm-upi`, {
        method: 'POST',
        body: JSON.stringify({ sig, utr: cleanUtr }),
      })
      setDetails((prev) => {
        if (!prev) return prev
        return {
          ...prev,
          appointment: {
            ...prev.appointment,
            status: result.appointment?.status || 'CONFIRMED',
          },
          payment: result.payment
            ? {
              ...prev.payment,
              ...result.payment,
            }
            : {
              ...prev.payment,
              status: 'CAPTURED',
              transactionId: cleanUtr,
            },
        }
      })
      setNotice(result.message || 'Payment confirmed & OP Token approved automatically!')
    } catch (err) {
      setError(err.message || 'Could not confirm UPI payment.')
    } finally {
      setConfirmBusy(false)
    }
  }

  const appointment = details?.appointment
  const payment = details?.payment
  const feePaise = payment?.amountPaise ?? appointment?.consultationFeePaise ?? 200
  const feeRupeeLabel = `₹${Math.round(feePaise / 100)}`
  const feeTypeLabel = appointment?.isEmergency ? 'Emergency OP' : 'Normal OP'
  const isPaid = payment?.status === 'CAPTURED'

  return (
    <main className="auth-page" style={{ minHeight: '100vh', padding: '24px 16px' }}>
      <section className="portal-card" style={{ maxWidth: '720px', margin: '0 auto', width: '100%' }}>
        <header className="portal-heading" style={{ marginBottom: '16px' }}>
          <div>
            <p className="eyebrow">CAREPOINT CLINIC · EXPRESS UPI CHECKOUT</p>
            <h1>OP Consultation Payment</h1>
            <p>Scan the QR code below and enter your 12-digit UPI UTR to approve your OP token immediately — no portal login required.</p>
          </div>
          <button
            type="button"
            className="portal-secondary-button"
            onClick={() => onNavigate?.('/')}
          >
            Open Patient Login
          </button>
        </header>

        {error && <div className="portal-error" role="alert" style={{ marginBottom: '12px' }}>{error}</div>}
        {notice && <div className="portal-notice" role="status" style={{ marginBottom: '12px' }}>{notice}</div>}

        {loading && <p>Loading OP payment details…</p>}

        {!loading && appointment && (
          <div style={{ display: 'grid', gap: '16px' }}>
            <div className="appointment-row" style={{ margin: 0 }}>
              <div className="appointment-summary">
                <strong>
                  Token #{appointment.tokenNumber} · {appointment.patientName}
                  {appointment.isEmergency ? ' (EMERGENCY OP)' : ''}
                </strong>
                <span>
                  {appointment.doctor?.fullName} ({appointment.doctor?.specialization}) · {appointment.appointmentDate} at {appointment.slotLabel}
                </span>
                <span>
                  OP Status: <strong>{appointment.status}</strong> · Fee: <strong>{feeRupeeLabel}</strong> ({feeTypeLabel})
                </span>
              </div>
              <span className={`status-pill ${isPaid ? 'status-confirmed' : 'status-pending'}`}>
                {isPaid ? 'PAID · CONFIRMED' : 'AWAITING PAYMENT'}
              </span>
            </div>

            {isPaid ? (
              <div className="portal-notice" style={{ display: 'grid', gap: '6px' }}>
                <strong>OP Token #{appointment.tokenNumber} is CONFIRMED!</strong>
                <span>
                  Payment Reference / UTR: <code>{payment?.transactionId || utrDraft}</code>
                </span>
                <span>Please arrive 10 minutes before your slot ({appointment.slotLabel}).</span>
              </div>
            ) : (
              <UpiQrCheckoutCard
                idKey={appointment.id}
                appointmentId={appointment.id}
                sig={sig}
                tokenNumber={appointment.tokenNumber}
                patientName={appointment.patientName}
                payRecord={payment}
                upiId={details?.clinicUpiVpa || 'q374832599@ybl'}
                upiPayeeName={details?.clinicUpiPayeeName || 'SAI srinivasa automobiles'}
                feePaise={feePaise}
                feeRupeeLabel={feeRupeeLabel}
                feeTypeLabel={feeTypeLabel}
                isRazorpay={Boolean(details?.razorpayConfigured || payment?.provider === 'RAZORPAY')}
                razorpayEnabled={Boolean(details?.razorpayConfigured)}
                razorpayKeyId={details?.razorpayKeyId || ''}
                utrValue={utrDraft}
                onUtrChange={setUtrDraft}
                onConfirmUtr={handleConfirmUtr}
                onRazorpaySuccess={(verified) => {
                  setDetails((prev) => {
                    if (!prev) return prev
                    return {
                      ...prev,
                      appointment: {
                        ...prev.appointment,
                        status: verified?.appointment?.status || 'CONFIRMED',
                      },
                      payment: verified?.payment
                        ? { ...prev.payment, ...verified.payment }
                        : { ...prev.payment, status: 'CAPTURED' },
                    }
                  })
                  setNotice(verified?.message || 'Payment verified & OP Token approved automatically!')
                }}
                onRazorpayError={(msg) => setError(msg)}
                onRazorpayNotice={(msg) => setNotice(msg)}
                busy={confirmBusy}
                copied={copied}
                onCopyUpi={() => {
                  setCopied(true)
                  setTimeout(() => setCopied(false), 2000)
                }}
              />
            )}
          </div>
        )}
      </section>
    </main>
  )
}
