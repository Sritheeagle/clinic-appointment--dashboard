import { api } from './api.js'

const RAZORPAY_SCRIPT_URL = 'https://checkout.razorpay.com/v1/checkout.js'

export function loadRazorpayCheckoutScript() {
  if (typeof window === 'undefined') {
    return Promise.reject(new Error('Razorpay checkout requires a browser environment.'))
  }
  if (typeof window.Razorpay === 'function') {
    return Promise.resolve(window.Razorpay)
  }

  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${RAZORPAY_SCRIPT_URL}"]`)
    if (existing) {
      const checkLoaded = () => {
        if (typeof window.Razorpay === 'function') {
          resolve(window.Razorpay)
        } else {
          reject(new Error('Unable to load Razorpay Checkout SDK.'))
        }
      }
      existing.addEventListener('load', checkLoaded, { once: true })
      existing.addEventListener('error', () => reject(new Error('Failed to load Razorpay Checkout script.')), { once: true })
      return
    }

    const script = document.createElement('script')
    script.src = RAZORPAY_SCRIPT_URL
    script.async = true
    script.onload = () => {
      if (typeof window.Razorpay === 'function') {
        resolve(window.Razorpay)
      } else {
        reject(new Error('Razorpay Checkout initialized without window.Razorpay.'))
      }
    }
    script.onerror = () => reject(new Error('Failed to load Razorpay Checkout script.'))
    document.head.appendChild(script)
  })
}

export async function startRazorpayStandardCheckout({
  appointmentId,
  sig,
  amountPaise,
  tokenNumber,
  patientName,
  patientEmail,
  patientPhone,
  razorpayKeyId,
  preferredMethod,
  onSuccess,
  onError,
  onDismiss,
}) {
  const orderData = await api('/api/create-order', {
    method: 'POST',
    body: JSON.stringify({
      ...(appointmentId ? { appointmentId } : { amount: amountPaise, currency: 'INR' }),
      ...(sig ? { sig } : {}),
      currency: 'INR',
    }),
  })

  const publicKey = orderData.key_id || razorpayKeyId || import.meta.env.VITE_RAZORPAY_KEY_ID || ''
  if (!publicKey) {
    throw new Error('Razorpay Key ID is not configured.')
  }

  const RazorpayConstructor = await loadRazorpayCheckoutScript()

  const displayConfig = preferredMethod === 'upi'
    ? {
      display: {
        blocks: {
          upi: {
            name: 'PhonePe / Paytm / Google Pay (UPI)',
            instruments: [{ method: 'upi' }],
          },
        },
        sequence: ['block.upi'],
        preferences: { show_default_blocks: true },
      },
    }
    : preferredMethod === 'netbanking'
      ? {
        display: {
          blocks: {
            banking: {
              name: 'Online Banking & Cards',
              instruments: [{ method: 'netbanking' }, { method: 'card' }],
            },
          },
          sequence: ['block.banking'],
          preferences: { show_default_blocks: true },
        },
      }
      : undefined

  return new Promise((resolve) => {
    let settled = false
    const finish = (outcome) => {
      if (!settled) {
        settled = true
        resolve(outcome)
      }
    }

    const instance = new RazorpayConstructor({
      key: publicKey,
      amount: orderData.amount,
      currency: orderData.currency || 'INR',
      name: 'Carepoint Clinic',
      description: tokenNumber ? `OP Consultation Fee · Token #${tokenNumber}` : 'OP Consultation Fee',
      order_id: orderData.order_id,
      prefill: {
        name: patientName || 'Clinic Patient',
        ...(patientEmail && !patientEmail.endsWith('.local') ? { email: patientEmail } : {}),
        ...(patientPhone ? { contact: patientPhone } : {}),
      },
      ...(displayConfig ? { config: displayConfig } : {}),
      theme: {
        color: '#166534',
      },
      handler: async (checkoutResponse) => {
        try {
          const verified = await api('/api/verify-payment', {
            method: 'POST',
            body: JSON.stringify({
              ...(appointmentId ? { appointmentId } : {}),
              razorpay_order_id: checkoutResponse.razorpay_order_id,
              razorpay_payment_id: checkoutResponse.razorpay_payment_id,
              razorpay_signature: checkoutResponse.razorpay_signature,
            }),
          })
          onSuccess?.(verified)
          finish({ status: 'verified', verified })
        } catch (verifyError) {
          const message = verifyError?.message || 'Payment verification failed. Contact clinic reception if amount was debited.'
          onError?.(message)
          finish({ status: 'error', error: message })
        }
      },
      modal: {
        ondismiss: () => {
          onDismiss?.('Payment popup closed before completion. Your OP slot remains held — you can retry anytime.')
          finish({ status: 'dismissed' })
        },
      },
    })

    if (typeof instance.on === 'function') {
      instance.on('payment.failed', (failureEvent) => {
        const reason = failureEvent?.error?.description
          || failureEvent?.error?.reason
          || 'Razorpay payment failed. Please retry or use UPI QR below.'
        onError?.(reason)
        finish({ status: 'failed', error: reason })
      })
    }

    instance.open()
  })
}
