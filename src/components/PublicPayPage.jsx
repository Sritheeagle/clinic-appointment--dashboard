import { useEffect, useState } from 'react'
import { api } from '../api.js'
import UpiQrCheckoutCard from './UpiQrCheckoutCard.jsx'

export default function PublicPayPage({ appointmentId, sig, onNavigate }) {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [details, setDetails] = useState(null)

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
            <p className="eyebrow">CAREPOINT CLINIC · RAZORPAY EXPRESS CHECKOUT</p>
            <h1>OP Consultation Payment</h1>
            <p>Pay securely with PhonePe, Paytm, Google Pay, Card, or Online Banking via Razorpay to confirm your OP token immediately — no login required.</p>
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
                  {appointment.tokenNumber ? `Token #${appointment.tokenNumber}` : `Hold Ref ${appointment.id.slice(0, 8).toUpperCase()}`} · {appointment.patientName}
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
                <strong>
                  {appointment.tokenNumber ? `OP Token #${appointment.tokenNumber} is CONFIRMED!` : 'OP Booking is CONFIRMED!'}
                </strong>
                <span>
                  Payment Reference: <code>{payment?.transactionId || payment?.id}</code>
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
                feePaise={feePaise}
                feeRupeeLabel={feeRupeeLabel}
                feeTypeLabel={feeTypeLabel}
                razorpayEnabled={Boolean(details?.razorpayConfigured)}
                razorpayKeyId={details?.razorpayKeyId || ''}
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
              />
            )}
          </div>
        )}
      </section>
    </main>
  )
}
