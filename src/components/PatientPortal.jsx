import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import QRCode from 'qrcode'
import { ApiError, api, getCachedApi } from '../api.js'

const activeStatuses = ['IN_CONSULTATION', 'IN_QUEUE', 'CONFIRMED', 'PENDING']

function localDateKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
}

function formatFullClinicDate(value, timeZone) {
  const dateInput = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T12:00:00.000Z`)
    : new Date(value)
  return new Intl.DateTimeFormat('en-IN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone,
  }).format(dateInput)
}

function formatTimeWithClinicZone(value, timeZone) {
  const formatted = new Intl.DateTimeFormat('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone,
    timeZoneName: 'short',
  }).format(new Date(value))
  return `${formatted} (${timeZone})`
}

function formatCountdown(targetIso, nowMs) {
  if (!targetIso) return null
  const remainingMs = Math.max(0, new Date(targetIso).getTime() - nowMs)
  const totalSeconds = Math.floor(remainingMs / 1000)
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60

  if (totalSeconds === 0) return 'Due now'
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`
  return `${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`
}

function UpiQrImage({ upiUrl }) {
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
  return <img src={src} alt="Scan with PhonePe, Paytm, Google Pay or any UPI app" width={176} height={176} />
}

function buildPaymentAppTargets(payRecord, appointment, upiId, feePaise) {
  const rawUpi = payRecord?.upiIntentUrl || payRecord?.paymentLinkUrl || ''
  let query = ''
  if (rawUpi.startsWith('upi://pay?')) {
    query = rawUpi.slice('upi://pay?'.length)
  } else {
    const params = new URLSearchParams({
      pa: upiId,
      pn: 'Carepoint Clinic',
      tr: `oppay_${appointment.id.slice(0, 18)}`,
      am: (feePaise / 100).toFixed(2),
      cu: 'INR',
      tn: `OP Token #${appointment.tokenNumber}`,
    })
    query = params.toString()
  }

  const hostedCheckoutUrl = payRecord?.paymentLinkUrl?.startsWith('https://')
    ? payRecord.paymentLinkUrl
    : ''

  return {
    standardUpiUrl: `upi://pay?${query}`,
    phonePeUrl: `phonepe://pay?${query}`,
    paytmUrl: `paytmmp://pay?${query}`,
    gPayUrl: `tez://upi/pay?${query}`,
    hostedCheckoutUrl,
  }
}

function PatientPortal({ user, view = 'dashboard', onNavigate, onUserUpdate }) {
  const today = useMemo(() => localDateKey(new Date()), [])
  const [date, setDate] = useState(today)
  const [specialties, setSpecialties] = useState(
    () => getCachedApi('/api/specialties', 60_000)?.specialties ?? [],
  )
  const [loadingSpecialties, setLoadingSpecialties] = useState(
    () => !getCachedApi('/api/specialties', 60_000),
  )
  const [loadingAppointments, setLoadingAppointments] = useState(
    () => !getCachedApi('/api/appointments', 15_000),
  )
  const [specialtyId, setSpecialtyId] = useState(
    () => getCachedApi('/api/specialties', 60_000)?.specialties?.[0]?.id ?? '',
  )
  const [doctors, setDoctors] = useState([])
  const [availabilityReason, setAvailabilityReason] = useState(null)
  const [nextAvailableDate, setNextAvailableDate] = useState(null)
  const [nextAvailableByDoctor, setNextAvailableByDoctor] = useState([])
  const [preferredDoctorId, setPreferredDoctorId] = useState('')
  const [appointments, setAppointments] = useState(
    () => getCachedApi('/api/appointments', 15_000)?.appointments ?? [],
  )
  const [historyFilter, setHistoryFilter] = useState('all')
  const [timeZone, setTimeZone] = useState(
    () => getCachedApi('/api/appointments', 15_000)?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  )
  const [selectedSlot, setSelectedSlot] = useState(null)
  const [slotsStatus, setSlotsStatus] = useState('idle')
  const [slotsError, setSlotsError] = useState('')
  const [slotTakenMessage, setSlotTakenMessage] = useState('')
  const [slotsRefreshTick, setSlotsRefreshTick] = useState(0)
  const [busy, setBusy] = useState(false)
  const [cancellingId, setCancellingId] = useState('')
  const [rescheduleTarget, setRescheduleTarget] = useState(null)
  const [dependants, setDependants] = useState([])
  const [selectedDependantId, setSelectedDependantId] = useState('')
  const [showAddDependant, setShowAddDependant] = useState(false)
  const [depForm, setDepForm] = useState({ fullName: '', relationship: 'Son', gender: 'Male', age: '' })
  const [depBusy, setDepBusy] = useState(false)
  const [paymentsByAppointmentId, setPaymentsByAppointmentId] = useState({})
  const [clinicUpiVpa, setClinicUpiVpa] = useState('9182030946-2@axl')
  const [copiedPaymentId, setCopiedPaymentId] = useState('')
  const [utrDrafts, setUtrDrafts] = useState({})
  const [qrVisibleIds, setQrVisibleIds] = useState({})
  const [paymentBusyId, setPaymentBusyId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const slotsRequestIdRef = useRef(0)
  const lastAppointmentsRefreshRef = useRef(0)

  const refreshAppointments = useCallback(async ({ usePrefetchCache = false } = {}) => {
    const data = await api('/api/appointments', usePrefetchCache ? { cacheTtlMs: 4_000 } : undefined)
    const nextAppointments = data.appointments ?? []
    setAppointments(nextAppointments)
    if (data.upiVpa) setClinicUpiVpa(data.upiVpa)
    setTimeZone(data.timeZone)
    lastAppointmentsRefreshRef.current = Date.now()

    const payable = nextAppointments.filter(
      (entry) => (
        ['PENDING', 'CONFIRMED', 'IN_QUEUE'].includes(entry.status)
        && ['PENDING', 'FAILED', 'CAPTURED'].includes(entry.paymentStatus)
      ),
    )
    if (payable.length > 0) {
      Promise.all(
        payable.slice(0, 3).map((entry) => api(`/api/payments/appointment/${entry.id}`).then((res) => [entry.id, res.payments?.[0] ?? null]).catch(() => [entry.id, null])),
      ).then((entries) => {
        setPaymentsByAppointmentId((current) => {
          const next = { ...current }
          for (const [id, latest] of entries) {
            if (latest) next[id] = latest
          }
          return next
        })
      })
    }
  }, [])

  useEffect(() => {
    const onSynced = () => {
      void refreshAppointments()
      api('/api/dependants')
        .then((data) => setDependants(data.dependants ?? []))
        .catch(() => undefined)
    }
    window.addEventListener('carepoint:synced', onSynced)
    return () => window.removeEventListener('carepoint:synced', onSynced)
  }, [refreshAppointments])

  const resetPendingSlotState = useCallback(() => {
    setSelectedSlot(null)
    setDoctors([])
    setAvailabilityReason(null)
    setNextAvailableDate(null)
    setNextAvailableByDoctor([])
    setSlotsError('')
    setSlotTakenMessage('')
    setError('')
    setNotice('')
  }, [])

  function handleSpecialtyChange(nextSpecialtyId) {
    if (nextSpecialtyId === specialtyId) return
    resetPendingSlotState()
    setPreferredDoctorId('')
    setSlotsStatus('loading')
    setSpecialtyId(nextSpecialtyId)
  }

  function handleDateChange(nextDate, nextPreferredDoctorId = preferredDoctorId) {
    resetPendingSlotState()
    setPreferredDoctorId(nextPreferredDoctorId)
    setSlotsStatus(specialtyId && nextDate ? 'loading' : 'idle')
    setDate(nextDate)
  }

  useEffect(() => {
    let active = true
    const specialtiesRequest = api('/api/specialties', { cacheTtlMs: 60_000 })
      .then(({ specialties: availableSpecialties }) => {
        if (!active) return
        setSpecialties(availableSpecialties)
        setSpecialtyId((current) => {
          const resolved = current || availableSpecialties[0]?.id || ''
          if (resolved) setSlotsStatus('loading')
          return resolved
        })
      })
      .finally(() => {
        if (active) setLoadingSpecialties(false)
      })
    const appointmentsRequest = refreshAppointments({ usePrefetchCache: true })
      .finally(() => {
        if (active) setLoadingAppointments(false)
      })
    const dependantsRequest = api('/api/dependants')
      .then((data) => {
        if (active) setDependants(data.dependants ?? [])
      })
      .catch(() => undefined)

    Promise.all([specialtiesRequest, appointmentsRequest, dependantsRequest]).catch((requestError) => {
      if (active) setError(requestError.message)
    })

    return () => { active = false }
  }, [refreshAppointments])

  useEffect(() => {
    if (view !== 'dashboard' || !specialtyId || !date) {
      setDoctors([])
      setAvailabilityReason(null)
      setNextAvailableDate(null)
      setNextAvailableByDoctor([])
      setSlotsStatus('idle')
      return undefined
    }

    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < today) {
      setDoctors([])
      setAvailabilityReason(null)
      setNextAvailableDate(null)
      setNextAvailableByDoctor([])
      setSlotsError('Please choose today or an upcoming date.')
      setSlotsStatus('error')
      return undefined
    }

    const requestId = ++slotsRequestIdRef.current
    const controller = new AbortController()
    setDoctors([])
    setAvailabilityReason(null)
    setNextAvailableDate(null)
    setNextAvailableByDoctor([])
    setSlotsError('')
    setSlotsStatus('loading')

    api(
      `/api/slots?specialtyId=${encodeURIComponent(specialtyId)}&date=${encodeURIComponent(date)}`,
      { signal: controller.signal, force: true },
    )
      .then((data) => {
        if (controller.signal.aborted || slotsRequestIdRef.current !== requestId) return
        setDoctors(data.doctors ?? [])
        setAvailabilityReason(data.availabilityReason ?? ((data.doctors ?? []).some((d) => d.availableSlots.length > 0) ? 'AVAILABLE' : 'NO_TIMES_ON_DATE'))
        setNextAvailableDate(data.nextAvailableDate ?? null)
        setNextAvailableByDoctor(data.nextAvailableByDoctor ?? [])
        if (data.timeZone) setTimeZone(data.timeZone)
        setSlotsStatus('ready')
      })
      .catch((requestError) => {
        if (controller.signal.aborted || requestError?.name === 'AbortError' || slotsRequestIdRef.current !== requestId) {
          return
        }
        setDoctors([])
        setAvailabilityReason(null)
        setSlotsError(requestError.message || 'Unable to load available times.')
        setSlotsStatus('error')
      })

    return () => {
      controller.abort()
    }
  }, [date, specialtyId, today, view, slotsRefreshTick])

  useEffect(() => {
    let active = true
    let timer
    const scheduleRefresh = () => {
      timer = setTimeout(async () => {
        if (active && document.visibilityState === 'visible') {
          try {
            await refreshAppointments()
          } catch (requestError) {
            if (active) setError(requestError.message)
          }
        }
        if (active) scheduleRefresh()
      }, 10_000)
    }
    scheduleRefresh()

    const onVisibilityChange = () => {
      if (
        active
        && document.visibilityState === 'visible'
        && Date.now() - lastAppointmentsRefreshRef.current >= 4_000
      ) {
        refreshAppointments().catch(() => undefined)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refreshAppointments])

  const activeTokenAppointment = useMemo(() => {
    const activeList = appointments.filter((entry) => activeStatuses.includes(entry.status))
    if (activeList.length === 0) return null

    const priority = { IN_CONSULTATION: 0, IN_QUEUE: 1, CONFIRMED: 2, PENDING: 3 }
    return [...activeList].sort((a, b) => {
      const rankDiff = (priority[a.status] ?? 9) - (priority[b.status] ?? 9)
      if (rankDiff !== 0) return rankDiff
      return new Date(a.startTime).getTime() - new Date(b.startTime).getTime()
    })[0]
  }, [appointments])

  useEffect(() => {
    if (view !== 'dashboard' || !activeTokenAppointment) return undefined

    setNow(Date.now())
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [activeTokenAppointment, view])

  const filteredAppointments = useMemo(() => {
    if (historyFilter === 'upcoming') {
      return appointments.filter((entry) => ['PENDING', ...activeStatuses].includes(entry.status))
    }
    if (historyFilter === 'past') {
      return appointments.filter((entry) => ['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(entry.status))
    }
    return appointments
  }, [appointments, historyFilter])

  const nextAvailableDoctorEntry = useMemo(() => {
    if (preferredDoctorId) {
      const preferred = nextAvailableByDoctor.find(
        (entry) => entry.doctorId === preferredDoctorId && entry.nextAvailableDate,
      )
      if (preferred) return preferred
    }
    return nextAvailableByDoctor.find((entry) => entry.nextAvailableDate) ?? null
  }, [nextAvailableByDoctor, preferredDoctorId])

  const orderedDoctors = useMemo(() => {
    if (!preferredDoctorId) return doctors
    return [...doctors].sort((a, b) => (a.doctorId === preferredDoctorId ? -1 : b.doctorId === preferredDoctorId ? 1 : 0))
  }, [doctors, preferredDoctorId])

  function startReschedule(appointment) {
    resetPendingSlotState()
    const appointmentDateKey = appointment.appointmentDate.slice(0, 10)
    const nextDate = appointmentDateKey >= today ? appointmentDateKey : today
    setRescheduleTarget(appointment)
    setPreferredDoctorId(appointment.doctor?.id ?? '')
    setSpecialtyId(appointment.specialty?.id ?? specialtyId)
    setDate(nextDate)
    setSlotsStatus('loading')
    onNavigate?.('/appointments')
  }

  async function addDependant(event) {
    event.preventDefault()
    setError('')
    setNotice('')
    setDepBusy(true)
    try {
      const payload = {
        fullName: depForm.fullName.trim(),
        relationship: depForm.relationship.trim() || 'Family',
        gender: depForm.gender,
        ...(depForm.age ? { age: Number(depForm.age) } : {}),
      }
      const data = await api('/api/dependants', {
        method: 'POST',
        queueIfOffline: true,
        offlineLabel: `Save family member (${payload.fullName})`,
        body: JSON.stringify(payload),
      })
      if (data.queuedOffline) {
        setNotice(`Offline mode: Saved "${payload.fullName}" locally — it will sync automatically when network returns.`)
      } else if (data.dependant) {
        setDependants((current) => [...current, data.dependant])
        setSelectedDependantId(data.dependant.id)
        setNotice(`Added family member ${data.dependant.fullName} (${data.dependant.relationship}).`)
      }
      setShowAddDependant(false)
      setDepForm({ fullName: '', relationship: 'Son', gender: 'Male', age: '' })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDepBusy(false)
    }
  }

  async function bookAppointment() {
    if (!selectedSlot) return

    setBusy(true)
    setError('')
    setSlotTakenMessage('')
    setNotice('')
    try {
      const bookingSpecialtyId = selectedSlot.specialtyId || specialtyId
      const bookingDate = selectedSlot.dateKey || date
      const isRescheduling = Boolean(rescheduleTarget)
      const selectedDependant = dependants.find((entry) => entry.id === selectedDependantId)
      const endpoint = isRescheduling
        ? `/api/appointments/${rescheduleTarget.id}/reschedule`
        : '/api/appointments'
      const result = await api(endpoint, {
        method: 'POST',
        queueIfOffline: true,
        offlineLabel: isRescheduling ? 'Reschedule OP visit' : `Book OP slot (${selectedSlot.doctorName})`,
        body: JSON.stringify({
          specialtyId: bookingSpecialtyId,
          doctorId: selectedSlot.doctorId,
          appointmentDate: bookingDate,
          startTime: selectedSlot.startTime,
          ...(!isRescheduling && selectedDependantId ? { dependantId: selectedDependantId } : {}),
        }),
      })
      if (result.queuedOffline) {
        setNotice('Connection dropped — your OP booking is queued locally and will submit automatically once online.')
        return
      }
      const confirmedAppointment = result.appointment
      if (result.upiVpa) setClinicUpiVpa(result.upiVpa)
      if (result.payment && confirmedAppointment?.id) {
        setPaymentsByAppointmentId((current) => ({
          ...current,
          [confirmedAppointment.id]: result.payment,
        }))
      }
      const tokenLabel = confirmedAppointment?.tokenNumber ? ` Token #${confirmedAppointment.tokenNumber}.` : ''
      const forWhom = selectedDependant ? ` Patient: ${selectedDependant.fullName} (${selectedDependant.relationship}).` : ''
      setSelectedSlot(null)
      setRescheduleTarget(null)
      setNotice(
        isRescheduling
          ? `Appointment rescheduled!${tokenLabel} Doctor: Dr. ${selectedSlot.doctorName}.`
          : result.notificationQueued
            ? `OP booking confirmed!${tokenLabel}${forWhom} Doctor: Dr. ${selectedSlot.doctorName}. WhatsApp confirmation is queued.`
            : `OP booking confirmed!${tokenLabel}${forWhom} Doctor: Dr. ${selectedSlot.doctorName}.`,
      )
      await refreshAppointments()
      setSlotsRefreshTick((count) => count + 1)
    } catch (requestError) {
      if (requestError instanceof ApiError && requestError.status === 409) {
        setSelectedSlot(null)
        setSlotTakenMessage(
          'That slot was just taken. Available times are refreshed below—please choose another time.',
        )
        setSlotsRefreshTick((count) => count + 1)
      } else {
        setError(requestError.message)
      }
    } finally {
      setBusy(false)
    }
  }

  async function cancelAppointment(appointment) {
    setCancellingId(appointment.id)
    setError('')
    setNotice('')
    try {
      await api(`/api/appointments/${appointment.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'CANCELLED' }),
      })
      setNotice(`Appointment #${appointment.tokenNumber} was cancelled.`)
      await refreshAppointments()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setCancellingId('')
    }
  }

  async function initiatePayment(appointment, retry = false) {
    setPaymentBusyId(appointment.id)
    setError('')
    setNotice('')
    const previous = paymentsByAppointmentId[appointment.id]
    const idempotencyKey = (!retry && previous?.idempotencyKey)
      ? previous.idempotencyKey
      : `oppay_${appointment.id}_${retry ? Date.now() : 'v1'}`

    // Optimistic UI pending state before network round-trip completes
    setPaymentsByAppointmentId((current) => ({
      ...current,
      [appointment.id]: {
        ...(current[appointment.id] || {}),
        status: 'PENDING',
        idempotencyKey,
        optimistic: true,
      },
    }))

    try {
      const data = await api('/api/payments/initiate', {
        method: 'POST',
        queueIfOffline: true,
        offlineLabel: `Initiate UPI payment (Token #${appointment.tokenNumber})`,
        body: JSON.stringify({ appointmentId: appointment.id, idempotencyKey }),
      })

      if (data.queuedOffline) {
        setNotice(`Offline mode: Payment request for Token #${appointment.tokenNumber} queued locally. Your OP slot remains safe.`)
        return
      }

      if (data.payment) {
        setPaymentsByAppointmentId((current) => ({
          ...current,
          [appointment.id]: data.payment,
        }))
        setNotice(`UPI payment link ready for Token #${appointment.tokenNumber}. Complete UPI payment and click Verify Status.`)
      }
    } catch (requestError) {
      setPaymentsByAppointmentId((current) => ({
        ...current,
        [appointment.id]: {
          ...(current[appointment.id] || {}),
          status: 'FAILED',
          failureReason: requestError.message,
          idempotencyKey,
        },
      }))
      setError(`${requestError.message} Your OP slot is still reserved — you can safely retry.`)
    } finally {
      setPaymentBusyId('')
    }
  }

  async function verifyPaymentStatus(appointment, paymentRecord) {
    if (!paymentRecord?.id) return
    setPaymentBusyId(appointment.id)
    setError('')
    setNotice('')
    try {
      const data = await api(`/api/payments/${paymentRecord.id}/reconcile`, {
        method: 'POST',
      })
      if (data.payment) {
        setPaymentsByAppointmentId((current) => ({
          ...current,
          [appointment.id]: data.payment,
        }))
      }
      if (data.status === 'CAPTURED') {
        setNotice(`Payment verified for Token #${appointment.tokenNumber}! Your OP booking is CONFIRMED.`)
        await refreshAppointments()
      } else if (data.status === 'FAILED') {
        setError(data.payment?.failureReason || 'Payment failed or expired. Retry without losing your slot.')
      } else {
        setNotice(data.message || 'Payment still pending at UPI provider. Your OP slot remains held.')
      }
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setPaymentBusyId('')
    }
  }

  async function submitUtrReference(appointment, paymentRecord) {
    let activePay = paymentRecord
    const utr = (utrDrafts[appointment.id] || '').trim()
    if (!utr) {
      setError('Enter the 6–64 character UPI / NetBanking UTR reference from PhonePe, Paytm, or your bank app.')
      return
    }
    setPaymentBusyId(appointment.id)
    setError('')
    setNotice('')
    try {
      if (!activePay?.id) {
        const initRes = await api('/api/payments/initiate', {
          method: 'POST',
          body: JSON.stringify({ appointmentId: appointment.id }),
        })
        activePay = initRes.payment
      }
      const data = await api(`/api/payments/${activePay.id}/submit-utr`, {
        method: 'POST',
        body: JSON.stringify({ utr }),
      })
      if (data.payment) {
        setPaymentsByAppointmentId((current) => ({
          ...current,
          [appointment.id]: data.payment,
        }))
      }
      setNotice(data.message || `UTR ${utr} submitted. Admin verification will mark your OP Paid.`)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setPaymentBusyId('')
    }
  }

  async function updateConsent(event) {
    const consent = event.target.checked
    setError('')
    try {
      const result = await api('/api/auth/whatsapp-consent', {
        method: 'PATCH',
        body: JSON.stringify({ consent }),
      })
      onUserUpdate(result.user)
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  function shouldShowPaymentBox(appointment) {
    if (!appointment) return false
    if (['PENDING', 'CONFIRMED'].includes(appointment.status)) return true
    return appointment.status === 'IN_QUEUE' && appointment.paymentStatus !== 'CAPTURED'
  }

  function extractUpiId(url) {
    if (!url || !url.includes('?')) return ''
    try {
      return new URLSearchParams(url.split('?')[1]).get('pa') || ''
    } catch {
      return ''
    }
  }

  function renderAppointmentPaymentBox(appointment) {
    const payRecord = paymentsByAppointmentId[appointment.id]
    const isPaid = appointment.paymentStatus === 'CAPTURED' || payRecord?.status === 'CAPTURED'
    const isUtrSubmitted = !isPaid && payRecord?.paymentMethod === 'UPI_UTR' && payRecord?.transactionId
    const payBusy = paymentBusyId === appointment.id
    const feePaise = payRecord?.amountPaise || appointment.consultationFeePaise || (appointment.isEmergency ? 500 : 200)
    const feeAmountLabel = `INR ${(feePaise / 100).toFixed(0)}`
    const upiId = extractUpiId(payRecord?.upiIntentUrl || payRecord?.paymentLinkUrl) || clinicUpiVpa
    const feeTypeLabel = appointment.isEmergency ? 'Emergency OP' : appointment.dependant ? 'Family OP' : 'Normal OP'
    const appLinks = buildPaymentAppTargets(payRecord, appointment, upiId, feePaise)
    const qrOpen = Boolean(qrVisibleIds[appointment.id])
    const badgeLabel = isPaid
      ? 'CAPTURED'
      : isUtrSubmitted
        ? 'UTR SUBMITTED'
        : (payRecord?.status || appointment.paymentStatus || 'PENDING')
    return (
      <div className="payment-inline-box">
        <div className="payment-inline-copy">
          <strong>
            Consultation payment ({feeAmountLabel} · {feeTypeLabel}){' '}
            <span className={`status-badge ${isPaid ? 'status-confirmed' : payRecord?.status === 'FAILED' ? 'status-cancelled' : 'status-pending'}`}>
              {badgeLabel}
            </span>
          </strong>
          {isPaid && (payRecord?.providerPaymentId || payRecord?.transactionId || payRecord?.lastReconciledAt) && (
            <span className="payment-link-note">
              {(payRecord.providerPaymentId || payRecord.transactionId)
                ? `Receipt Ref: ${payRecord.providerPaymentId || payRecord.transactionId}`
                : 'Payment confirmed'}
              {payRecord.lastReconciledAt
                ? ` · ${formatTime(payRecord.lastReconciledAt, timeZone)}`
                : ''}
            </span>
          )}
          {!isPaid && (
            <>
              <span className="payment-link-note">
                UPI ID: <code>{upiId}</code>{' '}
                <button
                  type="button"
                  className="specialty-choice"
                  onClick={() => {
                    navigator.clipboard?.writeText(upiId).catch(() => undefined)
                    setCopiedPaymentId(appointment.id)
                    setTimeout(() => setCopiedPaymentId((curr) => (curr === appointment.id ? '' : curr)), 2000)
                  }}
                >
                  {copiedPaymentId === appointment.id ? 'Copied UPI ID' : 'Copy UPI ID'}
                </button>{' '}
                <button
                  type="button"
                  className="specialty-choice"
                  onClick={() => setQrVisibleIds((curr) => ({ ...curr, [appointment.id]: !curr[appointment.id] }))}
                >
                  {qrOpen ? 'Hide Scan QR' : 'Scan UPI QR'}
                </button>
              </span>
              <div className="upi-app-row" role="group" aria-label={`Pay ${feeAmountLabel} using UPI or online banking`}>
                <a className="upi-app-btn" href={appLinks.phonePeUrl}>PhonePe ({feeAmountLabel})</a>
                <a className="upi-app-btn" href={appLinks.paytmUrl}>Paytm ({feeAmountLabel})</a>
                <a className="upi-app-btn" href={appLinks.gPayUrl}>Google Pay</a>
                <a className="upi-app-btn" href={appLinks.standardUpiUrl}>Open UPI App</a>
                {appLinks.hostedCheckoutUrl && (
                  <a className="upi-app-btn upi-app-btn-primary" href={appLinks.hostedCheckoutUrl} target="_blank" rel="noreferrer">
                    Online Banking / Card
                  </a>
                )}
              </div>
              {qrOpen && (
                <div className="upi-qr-box">
                  <UpiQrImage upiUrl={appLinks.standardUpiUrl} />
                  <small>Scan with PhonePe, Paytm, GPay, or any bank UPI app to pay {feeAmountLabel} to <strong>{upiId}</strong></small>
                </div>
              )}
              {isUtrSubmitted && (
                <span className="payment-link-note">
                  Submitted UTR: <code>{payRecord.transactionId}</code> — awaiting Admin / gateway confirmation.
                </span>
              )}
              <div className="utr-submit-row">
                <input
                  type="text"
                  aria-label="Paid UTR or transaction reference"
                  placeholder="Paid via PhonePe/Paytm/Bank? Enter 12-digit UTR…"
                  value={utrDrafts[appointment.id] ?? ''}
                  maxLength={64}
                  onChange={(event) => setUtrDrafts((curr) => ({ ...curr, [appointment.id]: event.target.value }))}
                />
                <button
                  type="button"
                  className="portal-secondary-button"
                  disabled={payBusy}
                  onClick={() => submitUtrReference(appointment, payRecord)}
                >
                  {payBusy ? 'Submitting…' : 'Submit UTR'}
                </button>
              </div>
            </>
          )}
          {payRecord?.failureReason && (
            <small className="field-error">{payRecord.failureReason}</small>
          )}
        </div>
        {!isPaid && (
          <div className="payment-inline-actions">
            {payRecord?.id ? (
              <>
                <button
                  type="button"
                  className="portal-primary-button"
                  disabled={payBusy}
                  onClick={() => verifyPaymentStatus(appointment, payRecord)}
                >
                  {payBusy ? 'Verifying…' : 'Verify Payment Status'}
                </button>
                <button
                  type="button"
                  className="portal-secondary-button"
                  disabled={payBusy}
                  onClick={() => initiatePayment(appointment, true)}
                >
                  Retry Payment
                </button>
              </>
            ) : (
              <button
                type="button"
                className="portal-primary-button"
                disabled={payBusy}
                onClick={() => initiatePayment(appointment)}
              >
                {payBusy ? 'Preparing UPI…' : `Pay OP Fee (${feeAmountLabel} UPI)`}
              </button>
            )}
          </div>
        )}
      </div>
    )
  }

  const selectedSpecialty = specialties.find((specialty) => specialty.id === specialtyId)

  if (view === 'settings') {
    return (
      <div className="portal-page" id="settings">
        <header className="portal-heading">
          <div>
            <p className="eyebrow">PATIENT SETTINGS</p>
            <h1>Account &amp; notifications</h1>
            <p>Manage your notification preferences and profile details.</p>
          </div>
          <button
            type="button"
            className="portal-secondary-button"
            onClick={() => onNavigate?.('/appointments')}
          >
            Back to dashboard
          </button>
        </header>

        {error && <div className="portal-error" role="alert">{error}</div>}

        <section className="portal-card">
          <div className="portal-section-heading">
            <div>
              <h2>Profile &amp; alerts</h2>
              <p>Signed in as {user.firstName} {user.lastName} ({user.email}).</p>
            </div>
          </div>
          <div className="admin-list">
            <div className="admin-list-row">
              <div>
                <strong>WhatsApp appointment updates</strong>
                <span>Receive booking confirmations and live queue notifications on WhatsApp.</span>
              </div>
              <label className="consent-setting" htmlFor="patient-consent-settings">
                <input id="patient-consent-settings" name="whatsappConsent" type="checkbox" checked={user.whatsappConsent} onChange={updateConsent} />
                {user.whatsappConsent ? 'Enabled' : 'Disabled'}
              </label>
            </div>
          </div>
        </section>
      </div>
    )
  }

  if (view === 'history') {
    return (
      <div className="portal-page" id="appointments">
        <header className="portal-heading">
          <div>
            <p className="eyebrow">APPOINTMENT HISTORY</p>
            <h1>Your appointments</h1>
            <p>Track upcoming tokens, review past visits, and manage appointment preferences.</p>
          </div>
          <button
            type="button"
            className="portal-primary-button"
            onClick={() => onNavigate?.('/appointments')}
          >
            Book appointment
          </button>
        </header>

        {notice && <div className="portal-success" role="status">{notice}</div>}
        {error && <div className="portal-error" role="alert">{error}</div>}

        <section className="portal-card">
          <div className="portal-section-heading">
            <div className="history-filter-tabs" role="group" aria-label="Filter appointments">
              {[
                { id: 'all', label: `All (${appointments.length})` },
                { id: 'upcoming', label: 'Upcoming & active' },
                { id: 'past', label: 'Completed & past' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`specialty-choice${historyFilter === tab.id ? ' selected' : ''}`}
                  onClick={() => setHistoryFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <label className="consent-setting" htmlFor="patient-consent-history">
              <input id="patient-consent-history" name="whatsappConsent" type="checkbox" checked={user.whatsappConsent} onChange={updateConsent} />
              WhatsApp appointment updates
            </label>
          </div>

          {loadingAppointments ? (
            <div className="patient-appointment-list" role="status" aria-label="Loading appointments">
              <div className="portal-skeleton skeleton-row" aria-hidden="true" />
              <div className="portal-skeleton skeleton-row" aria-hidden="true" />
              <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            </div>
          ) : filteredAppointments.length === 0 ? (
            <p className="portal-empty">
              {appointments.length === 0
                ? 'You don\'t have any appointments yet.'
                : 'No appointments match the selected filter.'}
            </p>
          ) : (
            <div className="patient-appointment-list">
              {filteredAppointments.map((appointment) => {
                const isActiveWait = !['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(appointment.status)
                const waitMinutes = isActiveWait && appointment.estimatedStartTime
                  ? Math.max(0, Math.ceil((new Date(appointment.estimatedStartTime).getTime() - now) / 60_000))
                  : null
                const canCancel = ['PENDING', 'CONFIRMED'].includes(appointment.status)

                return (
                  <article className={`patient-appointment${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
                    <div className="token-number">#{appointment.tokenNumber}</div>
                    <div className="patient-appointment-main">
                      <strong>
                        {appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}
                        {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                        {appointment.dependant && <span className="family-badge">Family: {appointment.dependant.fullName} ({appointment.dependant.relationship})</span>}
                      </strong>
                      <span>
                        {new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium' }).format(new Date(appointment.appointmentDate))}
                        {' · '}
                        {formatTime(appointment.startTime, timeZone)}
                        {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
                        {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                      </span>
                      {appointment.healthIssue && <small>Reported issue: {appointment.healthIssue}</small>}
                      {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
                      {shouldShowPaymentBox(appointment) && renderAppointmentPaymentBox(appointment)}
                      {appointment.medicalHistory && (
                        <div className="consultation-sync-note">
                          <strong>Consultation notes ({appointment.medicalHistory.diagnosis})</strong>
                          <span>Symptoms: {appointment.medicalHistory.symptoms}</span>
                          <span>Medications: {appointment.medicalHistory.prescriptions || 'None recorded'}</span>
                          {appointment.medicalHistory.notes && <span>Treatment notes: {appointment.medicalHistory.notes}</span>}
                          {appointment.medicalHistory.followUpDate && (
                            <span>Follow-up: {new Intl.DateTimeFormat(undefined, { timeZone: 'UTC', dateStyle: 'medium' }).format(new Date(appointment.medicalHistory.followUpDate))}</span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="patient-appointment-status">
                      <span className={`status-badge status-${appointment.status.toLowerCase()}`}>{appointment.status.replaceAll('_', ' ')}</span>
                      {isActiveWait && waitMinutes !== null && <span>Est. wait: {waitMinutes} min</span>}
                      {canCancel && (
                        <>
                          <button
                            type="button"
                            className="portal-secondary-button touch-target"
                            disabled={cancellingId === appointment.id}
                            onClick={() => startReschedule(appointment)}
                          >
                            Reschedule
                          </button>
                          <button
                            type="button"
                            className="portal-danger-button touch-target"
                            disabled={cancellingId === appointment.id}
                            onClick={() => cancelAppointment(appointment)}
                          >
                            {cancellingId === appointment.id ? 'Cancelling…' : 'Cancel'}
                          </button>
                        </>
                      )}
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </section>
      </div>
    )
  }

  const targetTimeIso = activeTokenAppointment?.estimatedStartTime ?? activeTokenAppointment?.startTime ?? null
  const countdownText = activeTokenAppointment
    ? (activeTokenAppointment.status === 'IN_CONSULTATION'
      ? 'Now in consultation'
      : formatCountdown(targetTimeIso, now))
    : null
  const servingToken = activeTokenAppointment?.servingTokenNumber ?? null
  const tokensAhead = activeTokenAppointment && servingToken !== null
    ? Math.max(0, activeTokenAppointment.tokenNumber - servingToken)
    : null
  const progressPercent = activeTokenAppointment
    ? activeTokenAppointment.status === 'IN_CONSULTATION'
      ? 100
      : servingToken !== null && activeTokenAppointment.tokenNumber > 0
        ? Math.min(95, Math.max(12, Math.round((servingToken / activeTokenAppointment.tokenNumber) * 100)))
        : 15
    : 0

  const hasAnyAvailableSlots = doctors.some((doctor) => doctor.availableSlots.length > 0)

  return (
    <div className="portal-page" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">PATIENT PORTAL</p>
          <h1>Welcome, {user.firstName}</h1>
          <p>Choose your specialty, date, and doctor time.</p>
        </div>
        <button
          type="button"
          className="portal-secondary-button touch-target"
          onClick={() => onNavigate?.('/appointments/history')}
        >
          View appointment history
        </button>
      </header>

      <section className="portal-card token-tracker-card" aria-label="Live token tracker">
        <div className="portal-section-heading">
          <div>
            <h2>Live token tracker</h2>
            <p>Real-time comparison against the doctor&apos;s active consultation token.</p>
          </div>
          {activeTokenAppointment && (
            <span className={`status-badge status-${activeTokenAppointment.status.toLowerCase()}`}>
              {activeTokenAppointment.status.replaceAll('_', ' ')}
            </span>
          )}
        </div>

        {loadingAppointments ? (
          <div className="token-tracker-grid" role="status" aria-label="Loading live token">
            <div className="portal-skeleton skeleton-card" aria-hidden="true" />
            <div className="portal-skeleton skeleton-card" aria-hidden="true" />
            <div className="portal-skeleton skeleton-card" aria-hidden="true" />
          </div>
        ) : activeTokenAppointment ? (
          <>
            <div className="token-tracker-grid">
              <div className="token-stat-box">
                <span>Your token</span>
                <strong>
                  #{activeTokenAppointment.tokenNumber}
                  {activeTokenAppointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                </strong>
                <small>
                  {activeTokenAppointment.dependant ? `${activeTokenAppointment.dependant.fullName} (${activeTokenAppointment.dependant.relationship}) · ` : ''}
                  {activeTokenAppointment.specialty.name} · Dr. {activeTokenAppointment.doctor.user.firstName} {activeTokenAppointment.doctor.user.lastName}
                </small>
              </div>
              <div className="token-stat-box">
                <span>Doctor serving</span>
                <strong>{servingToken !== null ? `#${servingToken}` : 'Starting soon'}</strong>
                <small>
                  {activeTokenAppointment.status === 'IN_CONSULTATION'
                    ? 'You are with the doctor now'
                    : tokensAhead !== null
                      ? (tokensAhead === 0 ? 'You are next in line' : `${tokensAhead} token${tokensAhead === 1 ? '' : 's'} ahead`)
                      : `Scheduled ${formatTime(activeTokenAppointment.startTime, timeZone)}`}
                </small>
              </div>
              <div className="token-stat-box">
                <span>Live wait countdown</span>
                <strong className="countdown-readout">{countdownText ?? '—'}</strong>
                <small>
                  {targetTimeIso
                    ? `Est. start ${formatTime(targetTimeIso, timeZone)}`
                    : 'Waiting for queue estimate'}
                </small>
              </div>
            </div>
            <div className="token-progress-track" aria-hidden="true">
              <div className="token-progress-fill" style={{ width: `${progressPercent}%` }} />
            </div>
            {shouldShowPaymentBox(activeTokenAppointment) && (
              <>
                {renderAppointmentPaymentBox(activeTokenAppointment)}
                {['PENDING', 'CONFIRMED'].includes(activeTokenAppointment.status) && (
                  <div className="booking-confirm-actions">
                    <button
                      type="button"
                      className="portal-secondary-button touch-target"
                      disabled={cancellingId === activeTokenAppointment.id}
                      onClick={() => startReschedule(activeTokenAppointment)}
                    >
                      Reschedule
                    </button>
                    <button
                      type="button"
                      className="portal-danger-button touch-target"
                      disabled={cancellingId === activeTokenAppointment.id}
                      onClick={() => cancelAppointment(activeTokenAppointment)}
                    >
                      {cancellingId === activeTokenAppointment.id ? 'Cancelling…' : 'Cancel'}
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        ) : (
          <div className="token-tracker-empty">
            <p className="portal-empty">No active token right now. Book a slot below to get your OP token.</p>
          </div>
        )}
      </section>

      <section className="portal-card" id="appointments">
        <div className="portal-section-heading">
          <div>
            <h2>{rescheduleTarget ? 'Reschedule OP visit' : 'Book OP visit'}</h2>
            <p>1. Specialty → 2. Date → 3. Choose Time &amp; Confirm</p>
          </div>
          {rescheduleTarget && (
            <button
              type="button"
              className="portal-secondary-button touch-target"
              onClick={() => {
                setRescheduleTarget(null)
                setSelectedSlot(null)
              }}
            >
              Cancel reschedule
            </button>
          )}
        </div>
        {rescheduleTarget && (
          <div className="portal-success" role="status">
            Rescheduling Token #{rescheduleTarget.tokenNumber} ({rescheduleTarget.specialty?.name} · Dr. {rescheduleTarget.doctor?.user?.firstName} {rescheduleTarget.doctor?.user?.lastName}). Select a new date or time below.
          </div>
        )}
        <div className="portal-form portal-booking-filters">
          <fieldset className="portal-specialty-picker">
            <legend>1. Specialty</legend>
            <div className="specialty-choice-grid" role="group" aria-label="Choose a specialty">
              {loadingSpecialties && specialties.length === 0 ? (
                <>
                  <span className="portal-skeleton skeleton-chip" aria-hidden="true" />
                  <span className="portal-skeleton skeleton-chip" aria-hidden="true" />
                  <span className="portal-skeleton skeleton-chip" aria-hidden="true" />
                  <span className="portal-skeleton skeleton-chip" aria-hidden="true" />
                </>
              ) : specialties.map((specialty) => (
                <button
                  type="button"
                  className={`specialty-choice touch-target${specialtyId === specialty.id ? ' selected' : ''}`}
                  key={specialty.id}
                  aria-pressed={specialtyId === specialty.id}
                  onClick={() => handleSpecialtyChange(specialty.id)}
                >
                  {specialty.name}
                </button>
              ))}
            </div>
          </fieldset>
          <label htmlFor="patient-appointment-date">
            2. Appointment date
            <input
              id="patient-appointment-date"
              className="touch-target"
              name="appointmentDate"
              type="date"
              min={today}
              value={date}
              onChange={(event) => handleDateChange(event.target.value)}
            />
          </label>
          {!rescheduleTarget && (
            <label htmlFor="patient-dependant-select">
              Book OP for
              <select
                id="patient-dependant-select"
                className="touch-target"
                value={selectedDependantId}
                onChange={(event) => setSelectedDependantId(event.target.value)}
              >
                <option value="">Myself ({user.firstName} {user.lastName})</option>
                {dependants.map((dependant) => (
                  <option key={dependant.id} value={dependant.id}>
                    {dependant.fullName} ({dependant.relationship})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => setShowAddDependant((current) => !current)}
              >
                {showAddDependant ? 'Close family form' : '+ Add family member'}
              </button>
            </label>
          )}
        </div>

        {showAddDependant && !rescheduleTarget && (
          <form className="portal-form" style={{ marginTop: 12, marginBottom: 16 }} onSubmit={addDependant}>
            <div className="name-fields">
              <label htmlFor="dependant-full-name">
                Family member name
                <input
                  id="dependant-full-name"
                  required
                  value={depForm.fullName}
                  onChange={(event) => setDepForm((current) => ({ ...current, fullName: event.target.value }))}
                />
              </label>
              <label htmlFor="dependant-relationship">
                Relationship
                <input
                  id="dependant-relationship"
                  required
                  placeholder="Son, Mother, Spouse"
                  value={depForm.relationship}
                  onChange={(event) => setDepForm((current) => ({ ...current, relationship: event.target.value }))}
                />
              </label>
            </div>
            <div className="name-fields">
              <label htmlFor="dependant-gender">
                Gender
                <select
                  id="dependant-gender"
                  value={depForm.gender}
                  onChange={(event) => setDepForm((current) => ({ ...current, gender: event.target.value }))}
                >
                  <option value="Male">Male</option>
                  <option value="Female">Female</option>
                  <option value="Other">Other</option>
                </select>
              </label>
              <label htmlFor="dependant-age">
                Age
                <input
                  id="dependant-age"
                  type="number"
                  min={0}
                  max={120}
                  value={depForm.age}
                  onChange={(event) => setDepForm((current) => ({ ...current, age: event.target.value }))}
                />
              </label>
            </div>
            <div>
              <button type="submit" className="portal-primary-button" disabled={depBusy}>
                {depBusy ? 'Saving…' : 'Save family member'}
              </button>
            </div>
          </form>
        )}

        {slotTakenMessage && (
          <div className="portal-error" role="alert">{slotTakenMessage}</div>
        )}
        {notice && <div className="portal-success" role="status">{notice}</div>}
        {error && <div className="portal-error" role="alert">{error}</div>}

        {selectedSlot ? (
          <div className="booking-confirm-card" role="region" aria-label="Confirm your OP visit">
            <div className="booking-confirm-header">
              <p className="eyebrow">CONFIRM VISIT</p>
              <h3>Review your OP details</h3>
            </div>
            <dl className="booking-confirm-details">
              <div>
                <dt>Patient</dt>
                <dd>
                  {selectedDependantId
                    ? (() => {
                      const dep = dependants.find((entry) => entry.id === selectedDependantId)
                      return dep ? `${dep.fullName} (${dep.relationship})` : `${user.firstName} ${user.lastName}`
                    })()
                    : `${user.firstName} ${user.lastName}`}
                </dd>
              </div>
              <div>
                <dt>Specialty</dt>
                <dd>{selectedSlot.specialtyName}</dd>
              </div>
              <div>
                <dt>Doctor</dt>
                <dd>Dr. {selectedSlot.doctorName}</dd>
              </div>
              <div>
                <dt>Date</dt>
                <dd>{formatFullClinicDate(selectedSlot.startTime, timeZone)}</dd>
              </div>
              <div>
                <dt>Time</dt>
                <dd>{formatTimeWithClinicZone(selectedSlot.startTime, timeZone)}</dd>
              </div>
            </dl>
            <div className="booking-confirm-actions">
              <button
                type="button"
                className="portal-secondary-button touch-target"
                disabled={busy}
                onClick={() => {
                  setError('')
                  setSelectedSlot(null)
                }}
              >
                Edit
              </button>
              <button
                type="button"
                className="portal-primary-button touch-target"
                disabled={busy}
                onClick={bookAppointment}
              >
                {busy
                  ? (rescheduleTarget ? 'Rescheduling…' : 'Booking…')
                  : (rescheduleTarget ? 'Confirm reschedule' : 'Confirm booking')}
              </button>
            </div>
          </div>
        ) : (
          <>
            {slotsStatus === 'loading' && (
              <div className="booking-status-panel" role="status" aria-live="polite" aria-label="Checking available times">
                <strong>Checking available times…</strong>
                <span>Loading open doctor slots for your selection.</span>
                <div className="doctor-slot-grid">
                  <div className="portal-skeleton skeleton-card" aria-hidden="true" />
                  <div className="portal-skeleton skeleton-card" aria-hidden="true" />
                </div>
              </div>
            )}

            {slotsStatus === 'error' && (
              <div className="booking-state-panel booking-state-error" role="alert">
                <div>
                  <strong>Could not load available times</strong>
                  <p>{slotsError}</p>
                </div>
                <button
                  type="button"
                  className="portal-primary-button touch-target"
                  onClick={() => setSlotsRefreshTick((count) => count + 1)}
                >
                  Retry
                </button>
              </div>
            )}

            {slotsStatus === 'ready' && availabilityReason === 'NO_DOCTOR_IN_SPECIALTY' && (
              <div className="booking-state-panel" role="status">
                <div>
                  <strong>No doctor in this specialty</strong>
                  <p>Please choose another specialty above.</p>
                </div>
              </div>
            )}

            {slotsStatus === 'ready' && availabilityReason === 'NO_TIMES_ON_DATE' && (doctors.length === 0 || !hasAnyAvailableSlots) && (
              <div className="booking-state-panel" role="status">
                <div>
                  <strong>No times on this date</strong>
                  <p>
                    No open OP slots on {formatFullClinicDate(date, timeZone)}.
                    {nextAvailableDoctorEntry
                      ? ` Next open date (${nextAvailableDoctorEntry.doctorName}): ${formatFullClinicDate(nextAvailableDoctorEntry.nextAvailableDate, timeZone)}.`
                      : nextAvailableDate
                        ? ` Next open date: ${formatFullClinicDate(nextAvailableDate, timeZone)}.`
                        : ' Please select another date above.'}
                  </p>
                </div>
                {(nextAvailableDoctorEntry?.nextAvailableDate || nextAvailableDate) && (
                  <button
                    type="button"
                    className="portal-primary-button touch-target"
                    onClick={() => handleDateChange(
                      nextAvailableDoctorEntry?.nextAvailableDate ?? nextAvailableDate,
                      nextAvailableDoctorEntry?.doctorId ?? '',
                    )}
                  >
                    Next available date ({nextAvailableDoctorEntry?.nextAvailableDate ?? nextAvailableDate})
                  </button>
                )}
              </div>
            )}

            {slotsStatus === 'ready' && orderedDoctors.length > 0 && (
              <div className="doctor-slot-grid">
                {orderedDoctors.map((doctor) => {
                  const doctorNextDate = nextAvailableByDoctor.find(
                    (entry) => entry.doctorId === doctor.doctorId,
                  )?.nextAvailableDate

                  return (
                    <article
                      className={`doctor-slot-card${preferredDoctorId === doctor.doctorId ? ' doctor-slot-preferred' : ''}`}
                      key={doctor.doctorId}
                    >
                      <div>
                        <span className="doctor-specialty">{doctor.specialty}</span>
                        <h3>Dr. {doctor.doctorName}</h3>
                      </div>
                      <div className="slot-buttons">
                        {doctor.availableSlots.length ? doctor.availableSlots.map((slot) => (
                          <button
                            className="slot-button touch-target"
                            key={slot.startTime}
                            type="button"
                            onClick={() => {
                              setPreferredDoctorId(doctor.doctorId)
                              setSlotTakenMessage('')
                              setError('')
                              setSelectedSlot({
                                ...slot,
                                dateKey: date,
                                doctorId: doctor.doctorId,
                                doctorName: doctor.doctorName,
                                specialtyId: doctor.specialtyId,
                                specialtyName: doctor.specialty || selectedSpecialty?.name || '',
                              })
                            }}
                          >
                            {formatTime(slot.startTime, timeZone)}
                          </button>
                        )) : (
                          <div className="doctor-no-slots">
                            <span className="portal-muted">No times on this date</span>
                            {doctorNextDate && doctorNextDate !== date && (
                              <button
                                type="button"
                                className="portal-secondary-button touch-target"
                                onClick={() => handleDateChange(doctorNextDate, doctor.doctorId)}
                              >
                                Next available date ({doctorNextDate})
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </>
        )}
      </section>
    </div>
  )
}

export default PatientPortal
