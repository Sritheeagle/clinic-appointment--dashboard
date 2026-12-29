import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api, getCachedApi } from '../api.js'

const loadAdminSettingsPanel = () => import('./AdminSettingsPanel.jsx')
const AdminSettingsPanel = lazy(loadAdminSettingsPanel)

const weekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const emptyAnalytics = {
  activeSpecialties: 0,
  availableDoctors: 0,
  activeDoctors: 0,
  inactiveDoctors: 0,
  totalDoctors: 0,
  completedToday: 0,
  upcomingOpsCount: 0,
  activeQueueTotal: 0,
  totalOpsToday: 0,
  openPasswordResetRequests: 0,
  emergencyToday: 0,
  openHelpDeskTickets: 0,
  appointmentsToday: {},
}

function getAdminPatientName(appointment) {
  if (appointment.dependant?.fullName) return appointment.dependant.fullName
  return `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim()
}

function formatQueueDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
}

function formatQueueTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
}
const phonePattern = /^\+[1-9]\d{7,14}$/
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function normalizeOnboardingPhone(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s()-]+/g, '')
  if (!cleaned) return ''
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`
  return cleaned
}

function scheduleValues(doctor, dayOfWeek) {
  const schedule = doctor?.doctorProfile.schedules.find((entry) => entry.dayOfWeek === dayOfWeek)
  const timeValue = (value) => value ? new Date(value).toISOString().slice(11, 16) : ''

  return {
    startTime: schedule ? timeValue(schedule.startTime) : '09:00',
    endTime: schedule ? timeValue(schedule.endTime) : '17:00',
    breakStart: schedule ? timeValue(schedule.breakStart) : '12:00',
    breakEnd: schedule ? timeValue(schedule.breakEnd) : '13:00',
    slotDurationMinutes: schedule?.slotDurationMinutes ?? 15,
    averageConsultationMinutes: doctor?.doctorProfile.averageConsultationMinutes ?? 15,
  }
}

function AdminPortal({ view = 'dashboard', onNavigate }) {
  const [specialties, setSpecialties] = useState(
    () => getCachedApi('/api/admin/specialties', 30_000)?.specialties ?? [],
  )
  const [users, setUsers] = useState(
    () => getCachedApi('/api/admin/users', 30_000)?.users ?? [],
  )
  const [queueItems, setQueueItems] = useState(
    () => getCachedApi('/api/queue/today', 15_000)?.queue ?? [],
  )
  const [completedVisits, setCompletedVisits] = useState(
    () => getCachedApi('/api/queue/today', 15_000)?.completedVisits ?? [],
  )
  const [upcomingQueue, setUpcomingQueue] = useState(
    () => getCachedApi('/api/queue/today', 15_000)?.upcomingQueue ?? [],
  )
  const [helpDeskTickets, setHelpDeskTickets] = useState([])
  const [queueTimeZone, setQueueTimeZone] = useState(
    () => getCachedApi('/api/queue/today', 15_000)?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  )
  const [analytics, setAnalytics] = useState(
    () => getCachedApi('/api/admin/analytics', 30_000) ?? emptyAnalytics,
  )
  const [queueFilter, setQueueFilter] = useState('all')
  const [reconciliation, setReconciliation] = useState(null)
  const [pilotMetrics, setPilotMetrics] = useState(null)
  const [refunds, setRefunds] = useState([])
  const [cancelSessionState, setCancelSessionState] = useState(null)
  const [refundBusyId, setRefundBusyId] = useState('')
  const [forceDeleteDoctorId, setForceDeleteDoctorId] = useState('')
  const [staffForm, setStaffForm] = useState({
    email: '',
    password: '',
    firstName: '',
    lastName: '',
    phone: '',
    role: 'DOCTOR',
    specialtyId: '',
  })
  const [staffErrors, setStaffErrors] = useState({})
  const [selectedScheduleDoctorIdState, setSelectedScheduleDoctorIdState] = useState('')
  const [selectedScheduleDayOfWeek, setSelectedScheduleDayOfWeek] = useState(1)
  const [scheduleDraft, setScheduleDraft] = useState(null)
  const [scheduleErrors, setScheduleErrors] = useState({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [doctorBusyId, setDoctorBusyId] = useState('')
  const [loading, setLoading] = useState(() => !(
    getCachedApi('/api/admin/analytics', 30_000)
    || (view === 'queue' && getCachedApi('/api/queue/today', 15_000))
    || ((view === 'team' || view === 'settings') && getCachedApi('/api/admin/users', 30_000))
  ))
  const inFlightViewRef = useRef('')
  const lastRefreshAtRef = useRef(0)
  const hasDataRef = useRef(Boolean(
    getCachedApi('/api/admin/analytics', 30_000)
    || getCachedApi('/api/admin/users', 30_000)
    || getCachedApi('/api/queue/today', 15_000),
  ))
  const hasAnalyticsRef = useRef(Boolean(getCachedApi('/api/admin/analytics', 30_000)))
  const hasSpecialtiesRef = useRef(Boolean(getCachedApi('/api/admin/specialties', 60_000)))

  const activeSpecialties = useMemo(() => specialties.filter((specialty) => specialty.isActive), [specialties])
  const doctors = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.isActive && user.doctorProfile),
    [users],
  )
  const allDoctorAccounts = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.doctorProfile),
    [users],
  )

  const refresh = useCallback(async ({ silent = false, forceAll = false, usePrefetchCache = false } = {}) => {
    if (inFlightViewRef.current === view && silent && !forceAll) {
      return
    }

    inFlightViewRef.current = view
    if (!silent) {
      setLoading(true)
    }

    try {
      const needAnalytics = forceAll || view === 'dashboard' || (view !== 'settings' && !hasAnalyticsRef.current)
      const needQueue = forceAll || view === 'dashboard' || view === 'queue'
      const needUsers = forceAll || view === 'dashboard' || view === 'team' || view === 'settings'
      const needSpecialties = forceAll || view === 'team' || view === 'settings' || !hasSpecialtiesRef.current

      const tasks = []
      const requestOptions = forceAll
        ? { force: true }
        : (usePrefetchCache ? { cacheTtlMs: 4_000 } : undefined)

      if (needAnalytics) {
        const analyticsTask = api('/api/admin/analytics', requestOptions).then((analyticsData) => {
          hasAnalyticsRef.current = true
          hasDataRef.current = true
          setAnalytics({ ...emptyAnalytics, ...analyticsData })
          if (view === 'dashboard' && !silent) setLoading(false)
        })
        const reconTask = api('/api/admin/reconciliation', requestOptions)
          .then((data) => setReconciliation(data))
          .catch(() => undefined)
        const pilotTask = api('/api/admin/pilot-metrics?days=7', requestOptions)
          .then((data) => setPilotMetrics(data))
          .catch(() => undefined)
        const refundsTask = api('/api/admin/refunds', requestOptions)
          .then((data) => setRefunds(data.refunds ?? []))
          .catch(() => undefined)
        tasks.push(analyticsTask, reconTask, pilotTask, refundsTask)
      }

      if (needQueue) {
        const queueTask = api('/api/queue/today', requestOptions).then((queueData) => {
          hasDataRef.current = true
          setQueueItems(queueData.queue ?? [])
          setCompletedVisits(queueData.completedVisits ?? [])
          setUpcomingQueue(queueData.upcomingQueue ?? [])
          if (queueData.timeZone) {
            setQueueTimeZone(queueData.timeZone)
          }
          if (view === 'queue' && !silent) setLoading(false)
        })
        const helpDeskTask = api('/api/help-desk', requestOptions)
          .then((helpDeskData) => {
            setHelpDeskTickets(helpDeskData.tickets ?? [])
          })
          .catch(() => undefined)
        tasks.push(queueTask, helpDeskTask)
      }

      if (needUsers) {
        const usersOptions = forceAll
          ? { force: true }
          : (usePrefetchCache
            ? { cacheTtlMs: 4_000 }
            : (silent && view === 'dashboard' ? { cacheTtlMs: 10_000 } : undefined))
        const usersTask = api('/api/admin/users', usersOptions).then((userData) => {
          hasDataRef.current = true
          setUsers(userData.users)
          if ((view === 'team' || view === 'settings') && !silent) setLoading(false)
        })
        tasks.push(usersTask)
      }

      if (needSpecialties) {
        const specialtiesTask = api('/api/admin/specialties', { cacheTtlMs: forceAll ? 0 : 60_000, ...(forceAll ? { force: true } : {}) }).then((specialtyData) => {
          hasSpecialtiesRef.current = true
          hasDataRef.current = true
          setSpecialties(specialtyData.specialties)
        })
        tasks.push(specialtiesTask)
      }

      await Promise.all(tasks)
      lastRefreshAtRef.current = Date.now()
    } finally {
      if (inFlightViewRef.current === view) {
        inFlightViewRef.current = ''
      }
      if (!silent) {
        setLoading(false)
      }
    }
  }, [view])

  useEffect(() => {
    let active = true
    let pollTimer
    const hasWarmData = hasDataRef.current || Boolean(
      getCachedApi('/api/admin/analytics', 30_000)
      || (view === 'queue' && getCachedApi('/api/queue/today', 15_000))
      || ((view === 'team' || view === 'settings') && getCachedApi('/api/admin/users', 30_000)),
    )

    if (view === 'settings') {
      void loadAdminSettingsPanel()
    }

    refresh({ silent: hasWarmData, usePrefetchCache: true }).catch((requestError) => {
      if (active) setError(requestError.message)
    })

    const pollIntervalMs = view === 'dashboard' || view === 'queue' ? 5_000 : 15_000
    const schedulePoll = () => {
      pollTimer = setTimeout(async () => {
        if (active && document.visibilityState === 'visible') {
          await refresh({ silent: true }).catch(() => undefined)
        }
        if (active) schedulePoll()
      }, pollIntervalMs)
    }
    schedulePoll()

    const onVisibilityChange = () => {
      if (
        active
        && document.visibilityState === 'visible'
        && Date.now() - lastRefreshAtRef.current >= 3_000
      ) {
        refresh({ silent: true }).catch(() => undefined)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearTimeout(pollTimer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh, view])

  const selectedScheduleDoctor = doctors.find(
    (doctor) => doctor.doctorProfile.id === selectedScheduleDoctorIdState,
  ) ?? doctors[0] ?? null
  const selectedScheduleDoctorId = selectedScheduleDoctor?.doctorProfile.id ?? ''
  const scheduleForm = scheduleDraft ?? scheduleValues(selectedScheduleDoctor, selectedScheduleDayOfWeek)

  function updateScheduleDraft(updates) {
    setScheduleDraft((current) => ({
      ...(current ?? scheduleValues(selectedScheduleDoctor, selectedScheduleDayOfWeek)),
      ...updates,
    }))
  }

  async function createSpecialty({ name, description }) {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/specialties', {
        method: 'POST',
        body: JSON.stringify({ name, description }),
      })
      setNotice('Specialty added.')
      await refresh({ silent: true })
      return true
    } catch (requestError) {
      setError(requestError.message)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function toggleSpecialty(specialty) {
    setError('')
    try {
      await api(`/api/admin/specialties/${specialty.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: !specialty.isActive }),
      })
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function runDemoCleanup() {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api('/api/admin/demo-cleanup', { method: 'POST' })
      setNotice(
        `Removed ${result.deletedUsersCount} demo account(s) and ${result.deletedAppointmentCount} demo appointment(s).`,
      )
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }

  async function submitUser(event) {
    event.preventDefault()
    const nextErrors = {}
    const trimmedFirst = staffForm.firstName.trim()
    const trimmedLast = staffForm.lastName.trim()
    const trimmedEmail = staffForm.email.trim()
    const normalizedPhone = normalizeOnboardingPhone(staffForm.phone)
    const resolvedSpecialtyId = staffForm.role === 'DOCTOR'
      ? (staffForm.specialtyId || activeSpecialties[0]?.id || '')
      : ''

    if (!trimmedFirst) nextErrors.firstName = 'Enter a first name.'
    if (!trimmedLast) nextErrors.lastName = 'Enter a last name.'
    if (!trimmedEmail || !emailPattern.test(trimmedEmail)) nextErrors.email = 'Enter a valid email address.'
    if (staffForm.role === 'DOCTOR' && !normalizedPhone) {
      nextErrors.phone = 'Enter a 10-digit Indian mobile or international phone number (e.g. +919876543210).'
    } else if (normalizedPhone && !phonePattern.test(normalizedPhone)) {
      nextErrors.phone = 'Phone must use international format with a country code (e.g. +919876543210).'
    }
    if (staffForm.password.length < 12) nextErrors.password = 'Password must be at least 12 characters.'
    if (staffForm.role === 'DOCTOR' && !resolvedSpecialtyId) nextErrors.specialtyId = 'Select a specialty.'

    if (Object.keys(nextErrors).length > 0) {
      setStaffErrors(nextErrors)
      return
    }

    setStaffErrors({})
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          ...staffForm,
          firstName: trimmedFirst,
          lastName: trimmedLast,
          email: trimmedEmail,
          phone: normalizedPhone || undefined,
          specialtyId: staffForm.role === 'DOCTOR' ? resolvedSpecialtyId : undefined,
        }),
      })
      setStaffForm({
        email: '',
        password: '',
        firstName: '',
        lastName: '',
        phone: '',
        role: 'DOCTOR',
        specialtyId: resolvedSpecialtyId,
      })
      setNotice(
        staffForm.role === 'DOCTOR'
          ? `Dr. ${trimmedFirst} ${trimmedLast} onboarded with Mon–Sat (09:00–17:00) OP hours.`
          : 'Team account created.',
      )
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }

  async function saveSchedule(event) {
    event.preventDefault()
    const nextErrors = {}
    if (!selectedScheduleDoctorId) nextErrors.doctorId = 'Select a doctor.'
    if (!scheduleForm.startTime || !scheduleForm.endTime || scheduleForm.startTime >= scheduleForm.endTime) {
      nextErrors.hours = 'End time must be after start time.'
    }
    if ((Boolean(scheduleForm.breakStart) !== Boolean(scheduleForm.breakEnd))
      || (scheduleForm.breakStart && scheduleForm.breakEnd && scheduleForm.breakStart >= scheduleForm.breakEnd)) {
      nextErrors.break = 'Break end time must be after break start time.'
    }
    if (!scheduleForm.slotDurationMinutes || scheduleForm.slotDurationMinutes < 5 || scheduleForm.slotDurationMinutes > 120) {
      nextErrors.slotDurationMinutes = 'Slot length must be between 5 and 120 minutes.'
    }
    if (!scheduleForm.averageConsultationMinutes || scheduleForm.averageConsultationMinutes < 5 || scheduleForm.averageConsultationMinutes > 240) {
      nextErrors.averageConsultationMinutes = 'Average consultation must be between 5 and 240 minutes.'
    }
    if (Object.keys(nextErrors).length > 0) {
      setScheduleErrors(nextErrors)
      return
    }

    setScheduleErrors({})
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { averageConsultationMinutes, ...schedule } = scheduleForm
      await api(`/api/admin/doctors/${selectedScheduleDoctorId}/schedule/${selectedScheduleDayOfWeek}`, {
        method: 'PUT',
        body: JSON.stringify({
          startTime: schedule.startTime,
          endTime: schedule.endTime,
          slotDurationMinutes: Number(schedule.slotDurationMinutes),
          breakStart: schedule.breakStart || null,
          breakEnd: schedule.breakEnd || null,
        }),
      })
      await api(`/api/admin/doctors/${selectedScheduleDoctorId}/average-consultation`, {
        method: 'PATCH',
        body: JSON.stringify({ averageConsultationMinutes: Number(averageConsultationMinutes) }),
      })
      await refresh({ silent: true, forceAll: true })
      setScheduleDraft(null)
      setNotice('Doctor schedule saved.')
    } catch (requestError) {
      const message = requestError.message || 'Unable to save doctor schedule.'
      setScheduleErrors({ submit: message })
      setError(message)
    } finally {
      setBusy(false)
    }
  }

  async function toggleAvailability(doctor) {
    setError('')
    setDoctorBusyId(doctor.doctorProfile.id)
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/availability`, {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: !doctor.doctorProfile.isAvailable }),
      })
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function toggleDoctorStatus(doctor) {
    setError('')
    setNotice('')
    setForceDeleteDoctorId('')
    setDoctorBusyId(doctor.doctorProfile.id)
    try {
      const nextActive = !doctor.isActive
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: nextActive }),
      })
      setNotice(`Dr. ${doctor.firstName} ${doctor.lastName} marked as ${nextActive ? 'active' : 'inactive'}.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function deleteDoctor(doctor, force = false) {
    setError('')
    setNotice('')
    setDoctorBusyId(doctor.doctorProfile.id)
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}${force ? '?force=true' : ''}`, {
        method: 'DELETE',
      })
      setForceDeleteDoctorId('')
      setUsers((prev) => prev.filter((item) => item.doctorProfile?.id !== doctor.doctorProfile.id))
      setQueueItems((prev) => prev.filter((item) => item.doctor?.id !== doctor.doctorProfile.id))
      setUpcomingQueue((prev) => prev.filter((item) => item.doctor?.id !== doctor.doctorProfile.id))
      setCompletedVisits((prev) => prev.filter((item) => item.doctor?.id !== doctor.doctorProfile.id))
      setNotice(`Dr. ${doctor.firstName} ${doctor.lastName} removed.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      if (requestError.status === 409 && !force) {
        setForceDeleteDoctorId(doctor.doctorProfile.id)
      }
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function updateQueueStatus(appointment, status) {
    setError('')
    setNotice('')
    setDoctorBusyId(appointment.id)
    try {
      await api(`/api/appointments/${appointment.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      })
      if (status === 'CANCELLED' || status === 'NO_SHOW') {
        setQueueItems((prev) => prev.filter((item) => item.id !== appointment.id))
        setUpcomingQueue((prev) => prev.filter((item) => item.id !== appointment.id))
      }
      setNotice(`Token #${appointment.tokenNumber} updated to ${status.replaceAll('_', ' ').toLowerCase()}.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function deleteAppointment(appointment) {
    setError('')
    setNotice('')
    setDoctorBusyId(appointment.id)
    try {
      await api(`/api/admin/appointments/${appointment.id}`, { method: 'DELETE' })
      setQueueItems((prev) => prev.filter((item) => item.id !== appointment.id))
      setUpcomingQueue((prev) => prev.filter((item) => item.id !== appointment.id))
      setCompletedVisits((prev) => prev.filter((item) => item.id !== appointment.id))
      setNotice(`Token #${appointment.tokenNumber} permanently deleted from database.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function verifyAppointmentPayment(appointment) {
    setError('')
    setNotice('')
    setDoctorBusyId(appointment.id)
    try {
      await api(`/api/payments/appointment/${appointment.id}/verify`, {
        method: 'POST',
        body: JSON.stringify({}),
      })
      setNotice(`OP payment verified for Token #${appointment.tokenNumber}.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  function renderPaymentBadge(appointment) {
    const auditRef = appointment.latestPayment?.transactionId || appointment.latestPayment?.providerPaymentId || appointment.latestPayment?.receiptNumber
    if (['CAPTURED', 'CASH_COLLECTED', 'WAIVED'].includes(appointment.paymentStatus)) {
      const label = appointment.paymentStatus === 'CASH_COLLECTED'
        ? 'Cash Collected'
        : appointment.paymentStatus === 'WAIVED'
          ? 'Fee Waived'
          : 'Online Paid'
      return (
        <>
          <span className="status-badge status-confirmed">{label}</span>
          {auditRef && <span className="family-badge">Ref: {auditRef}</span>}
        </>
      )
    }
    if (appointment.paymentStatus === 'MISMATCH_REVIEW') {
      return <span className="status-badge status-cancelled">Mismatch Review</span>
    }
    if (appointment.paymentStatus === 'FAILED') {
      return <span className="status-badge status-cancelled">Payment Failed</span>
    }
    if (appointment.paymentStatus === 'PENDING') {
      return <span className="status-badge status-pending">Payment Pending</span>
    }
    if (appointment.paymentStatus === 'PAY_AT_CLINIC') {
      return <span className="status-badge status-pending">Pay at Clinic</span>
    }
    return null
  }

  function renderVerifyPaymentAction(appointment) {
    if (
      ['CAPTURED', 'CASH_COLLECTED', 'WAIVED', 'REFUNDED'].includes(appointment.paymentStatus)
      || ['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(appointment.status)
    ) {
      return null
    }
    return (
      <button
        type="button"
        className="portal-secondary-button"
        disabled={doctorBusyId === appointment.id}
        onClick={() => verifyAppointmentPayment(appointment)}
      >
        Verify Payment
      </button>
    )
  }

  async function resolveHelpDeskTicket(ticket) {
    setError('')
    setNotice('')
    setDoctorBusyId(ticket.id)
    try {
      await api(`/api/help-desk/${ticket.id}/resolve`, { method: 'PATCH' })
      setHelpDeskTickets((prev) => prev.filter((item) => item.id !== ticket.id))
      setNotice(`Help desk request for ${ticket.patientName || ticket.phone} marked resolved.`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  const activeQueueStatuses = ['PENDING', 'CONFIRMED', 'IN_QUEUE', 'IN_CONSULTATION']
  const activeAppointmentCount = activeQueueStatuses.reduce(
    (sum, status) => sum + (analytics.appointmentsToday[status] ?? 0),
    0,
  )
  const completedTodayCount = analytics.completedToday ?? 0
  const upcomingOpsCount = analytics.upcomingOpsCount ?? upcomingQueue.length
  const activeQueueTotal = analytics.activeQueueTotal ?? (activeAppointmentCount + upcomingOpsCount)
  const totalOpsToday = analytics.totalOpsToday ?? (activeAppointmentCount + completedTodayCount)
  const filteredQueue = queueFilter === 'all'
    ? queueItems
    : queueItems.filter((appointment) => appointment.status === queueFilter)

  function renderUpcomingBookingRow(appointment) {
    const patientName = getAdminPatientName(appointment)
    return (
      <article className={`queue-row${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
        <div className="token-number">#{appointment.tokenNumber}</div>
        <div className="queue-patient">
          <strong>
            {patientName}
            {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
            {appointment.dependant && <span className="family-badge">Family ({appointment.dependant.relationship})</span>}
            {renderPaymentBadge(appointment)}
            {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
            {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
          </strong>
          <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
          <small>
            {formatQueueDate(appointment.appointmentDate)} · {formatQueueTime(appointment.startTime, queueTimeZone)}
            {appointment.healthIssue ? ` · Issue: ${appointment.healthIssue}` : ''}
          </small>
          {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
        </div>
        <span className={`status-badge status-${appointment.status.toLowerCase()}`}>
          {appointment.status.replaceAll('_', ' ')}
        </span>
        <div className="queue-actions">
          {renderVerifyPaymentAction(appointment)}
          {appointment.status === 'PENDING' && (
            <>
              <button
                type="button"
                className="portal-primary-button"
                disabled={doctorBusyId === appointment.id}
                onClick={() => updateQueueStatus(appointment, 'CONFIRMED')}
              >
                Approve
              </button>
              <button
                type="button"
                className="portal-danger-button"
                disabled={doctorBusyId === appointment.id}
                onClick={() => updateQueueStatus(appointment, 'CANCELLED')}
              >
                Cancel
              </button>
            </>
          )}
          {appointment.status === 'CONFIRMED' && (
            <button
              type="button"
              className="portal-danger-button"
              disabled={doctorBusyId === appointment.id}
              onClick={() => updateQueueStatus(appointment, 'NO_SHOW')}
            >
              Cancel / No-show
            </button>
          )}
          <button
            type="button"
            className="portal-danger-button"
            disabled={doctorBusyId === appointment.id}
            onClick={() => deleteAppointment(appointment)}
          >
            Delete
          </button>
        </div>
      </article>
    )
  }

  async function openCancelSessionPreview(doctor, targetDate = new Date().toISOString().slice(0, 10)) {
    setError('')
    setCancelSessionState({ doctor, date: targetDate, loading: true, preview: null, reason: 'Doctor unavailable due to emergency/leave' })
    try {
      const data = await api(`/api/admin/sessions/${doctor.doctorProfile.id}/${targetDate}/cancel-preview`)
      setCancelSessionState({
        doctor,
        date: targetDate,
        loading: false,
        preview: data,
        reason: 'Doctor unavailable due to emergency/leave',
      })
    } catch (requestError) {
      setError(requestError.message)
      setCancelSessionState(null)
    }
  }

  async function executeCancelSession(event) {
    event.preventDefault()
    if (!cancelSessionState) return
    setDoctorBusyId(cancelSessionState.doctor.doctorProfile.id)
    setError('')
    try {
      const data = await api(`/api/admin/sessions/${cancelSessionState.doctor.doctorProfile.id}/${cancelSessionState.date}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason: cancelSessionState.reason }),
      })
      setNotice(`Session cancelled for Dr. ${cancelSessionState.doctor.firstName} ${cancelSessionState.doctor.lastName} (${cancelSessionState.date}). ${data.affectedCount} booking(s) flagged for patient Reschedule/Refund choice.`)
      setCancelSessionState(null)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function handleRefundAction(refund, action) {
    setRefundBusyId(refund.id)
    setError('')
    try {
      await api(`/api/admin/refunds/${refund.id}/process`, {
        method: 'POST',
        body: JSON.stringify({ action }),
      })
      setNotice(`Refund ${refund.id.slice(0, 8)} updated (${action}).`)
      await refresh({ silent: true, forceAll: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setRefundBusyId('')
    }
  }

  const headingCopy = {
    dashboard: {
      eyebrow: 'ADMINISTRATION',
      title: 'Clinic operations overview',
      description: 'Live OP totals and practitioner workload breakdown.',
    },
    queue: {
      eyebrow: 'LIVE QUEUE',
      title: 'Today\'s clinic queue',
      description: 'Monitor active OP tokens and check-ins across every doctor.',
    },
    team: {
      eyebrow: 'TEAM & SCHEDULES',
      title: 'Doctors, staff & schedules',
      description: 'Onboard practitioners, configure weekly hours, and manage doctor status.',
    },
    settings: {
      eyebrow: 'ADMIN SETTINGS',
      title: 'Credentials, recovery & departments',
      description: 'Manage doctor login credentials, password recovery requests, and clinic departments.',
    },
  }[view] ?? {
    eyebrow: 'ADMINISTRATION',
    title: 'Clinic operations overview',
    description: 'Live OP totals and practitioner workload breakdown.',
  }

  return (
    <div className="portal-page" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">{headingCopy.eyebrow}</p>
          <h1>{headingCopy.title}</h1>
          <p>{headingCopy.description}</p>
        </div>
        <div className="queue-heading-actions">
          {view !== 'dashboard' && onNavigate && (
            <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/dashboard')}>
              Overview
            </button>
          )}
          <button type="button" className="portal-secondary-button" disabled={loading} onClick={() => refresh({ forceAll: true }).catch((requestError) => setError(requestError.message))}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {error && <div className="portal-error" role="alert">{error}</div>}
      {notice && <div className="portal-success" role="status">{notice}</div>}

      {queueItems.some((item) => item.isEmergency) && (
        <div className="emergency-alert-banner" role="alert">
          <div>
            <strong>EMERGENCY OP PRIORITY ALERT</strong>
            <span>
              {queueItems.filter((item) => item.isEmergency).map((item) => (
                `#${item.tokenNumber} ${getAdminPatientName(item)} (Dr. ${item.doctor.user.firstName} ${item.doctor.user.lastName}${item.vitals ? ` · ${item.vitals}` : ''})`
              )).join(' · ')}
            </span>
          </div>
          {view !== 'queue' && onNavigate && (
            <button type="button" className="portal-danger-button" onClick={() => onNavigate('/admin/queue')}>
              View Emergency Queue
            </button>
          )}
        </div>
      )}

      {helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').length > 0 && (
        <div className="helpdesk-alert-banner" role="status">
          <div>
            <strong>
              WhatsApp Help Desk Requests ({helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').length})
            </strong>
            <div className="helpdesk-ticket-list">
              {helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').map((ticket) => (
                <div className="helpdesk-ticket-item" key={ticket.id}>
                  <span>
                    <strong>{ticket.patientName || ticket.phone}</strong> ({ticket.phone})
                    {ticket.lastMessage ? ` — "${ticket.lastMessage}"` : ''}
                  </span>
                  <button
                    type="button"
                    className="portal-secondary-button"
                    disabled={doctorBusyId === ticket.id}
                    onClick={() => resolveHelpDeskTicket(ticket)}
                  >
                    {doctorBusyId === ticket.id ? 'Resolving…' : 'Mark Resolved'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {analytics.openPasswordResetRequests > 0 && view !== 'settings' && (
        <div className="recovery-alert-banner" role="status">
          <div>
            <strong>
              {analytics.openPasswordResetRequests} doctor password recovery request
              {analytics.openPasswordResetRequests === 1 ? '' : 's'} waiting
            </strong>
            <span>Open Settings to reset the doctor&apos;s password directly.</span>
          </div>
          {onNavigate && (
            <button type="button" className="portal-primary-button" onClick={() => onNavigate('/admin/settings')}>
              Open Settings
            </button>
          )}
        </div>
      )}

      {view === 'dashboard' && (
        <>
          {loading && analytics.totalDoctors === 0 && specialties.length === 0 ? (
            <section className="admin-metrics" role="status" aria-label="Loading clinic metrics">
              <div className="portal-skeleton skeleton-card" aria-hidden="true" />
              <div className="portal-skeleton skeleton-card" aria-hidden="true" />
              <div className="portal-skeleton skeleton-card" aria-hidden="true" />
              <div className="portal-skeleton skeleton-card" aria-hidden="true" />
            </section>
          ) : (
            <section className="admin-metrics" aria-label="Clinic summary KPIs">
              <article className="portal-card metric-card metric-card-primary">
                <span>Total OPs Today</span>
                <strong>{totalOpsToday}</strong>
                <small>
                  {activeAppointmentCount} active · {completedTodayCount} seen
                  {upcomingOpsCount > 0 ? ` · ${upcomingOpsCount} upcoming` : ''}
                </small>
              </article>
              <article className="portal-card metric-card">
                <span>Active OP Queue</span>
                <strong>{activeQueueTotal}</strong>
                <small>
                  {upcomingOpsCount > 0
                    ? `${activeAppointmentCount} today · ${upcomingOpsCount} upcoming (confirmed, waiting & in visit)`
                    : 'Confirmed, waiting & in visit'}
                </small>
              </article>
              <article className="portal-card metric-card">
                <span>Available Doctors</span>
                <strong>{analytics.availableDoctors}</strong>
                <small>{analytics.activeDoctors} active · {analytics.inactiveDoctors} inactive</small>
              </article>
              <article className="portal-card metric-card">
                <span>Active Specialties</span>
                <strong>{analytics.activeSpecialties}</strong>
                <small>Active OP departments</small>
              </article>
            </section>
          )}

          <div className="admin-grid">
            {(reconciliation || pilotMetrics) && (
              <section className="portal-card" id="admin-reconciliation" style={{ gridColumn: '1 / -1' }}>
                <div className="portal-section-heading">
                  <div>
                    <h2>Billing reconciliation &amp; channel telemetry</h2>
                    <p>Separate Online vs Cash/Waiver ledger, exception alerts, and 7-day booking sources.</p>
                  </div>
                </div>
                <div className="admin-metrics">
                  <article className="portal-card metric-card">
                    <span>Online Captured (Razorpay)</span>
                    <strong>INR {((reconciliation?.summary?.onlineCapturedPaise ?? 0) / 100).toFixed(2)}</strong>
                    <small>Verified Razorpay payments</small>
                  </article>
                  <article className="portal-card metric-card">
                    <span>Cash Collected (Desk)</span>
                    <strong>INR {((reconciliation?.summary?.cashCollectedPaise ?? 0) / 100).toFixed(2)}</strong>
                    <small>Total Net: INR {((reconciliation?.summary?.totalNetPaise ?? 0) / 100).toFixed(2)}</small>
                  </article>
                  <article className="portal-card metric-card">
                    <span>Waivers &amp; Exceptions</span>
                    <strong>{reconciliation?.summary?.waivedCount ?? 0} waived / {reconciliation?.summary?.exceptionsCount ?? 0} alert(s)</strong>
                    <small>{refunds.filter((r) => ['REQUESTED', 'APPROVED', 'PROCESSING'].includes(r.status)).length} pending refund(s)</small>
                  </article>
                  <article className="portal-card metric-card">
                    <span>Channel Attribution (7d)</span>
                    <strong>{pilotMetrics?.totalBookings ?? 0} OPs</strong>
                    <small>
                      Web {pilotMetrics?.bySource?.WEB ?? 0} · WA {pilotMetrics?.bySource?.WHATSAPP ?? 0} · Walk-in {pilotMetrics?.bySource?.WALKIN ?? 0} · Phone {pilotMetrics?.bySource?.PHONE ?? 0}
                    </small>
                  </article>
                </div>
                {refunds.length > 0 && (
                  <div className="admin-list" style={{ marginTop: '12px' }}>
                    {refunds.slice(0, 6).map((refund) => (
                      <div className="admin-list-row" key={refund.id}>
                        <div>
                          <strong>Refund INR {(refund.amountPaise / 100).toFixed(2)} · {refund.status}</strong>
                          <span>Token #{refund.appointment?.tokenNumber ?? '—'} · Reason: {refund.reason}</span>
                        </div>
                        {['REQUESTED', 'APPROVED'].includes(refund.status) && (
                          <div className="queue-actions">
                            <button
                              type="button"
                              className="portal-primary-button"
                              disabled={refundBusyId === refund.id}
                              onClick={() => handleRefundAction(refund, 'APPROVE_AND_EXECUTE')}
                            >
                              {refundBusyId === refund.id ? 'Processing…' : 'Process Refund'}
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            )}

            {cancelSessionState && (
              <section className="portal-card" style={{ gridColumn: '1 / -1' }} aria-label="Session cancellation preview">
                <div className="portal-section-heading">
                  <div>
                    <h2>Cancel Doctor Session — Dr. {cancelSessionState.doctor.firstName} {cancelSessionState.doctor.lastName}</h2>
                    <p>Date: {cancelSessionState.date} · Existing patients keep paid status and receive Reschedule or Refund options.</p>
                  </div>
                  <button type="button" className="portal-secondary-button" onClick={() => setCancelSessionState(null)}>Close</button>
                </div>
                <form className="record-form" onSubmit={executeCancelSession}>
                  <p>
                    Affected appointments: <strong>{cancelSessionState.preview?.affectedCount ?? 0}</strong>{' '}
                    ({cancelSessionState.preview?.paidCount ?? 0} paid/confirmed).
                  </p>
                  <label>
                    Service date
                    <input
                      type="date"
                      value={cancelSessionState.date}
                      onChange={(e) => openCancelSessionPreview(cancelSessionState.doctor, e.target.value)}
                    />
                  </label>
                  <label>
                    Cancellation reason (shown to affected patients)
                    <input
                      type="text"
                      required
                      value={cancelSessionState.reason}
                      onChange={(e) => setCancelSessionState((curr) => ({ ...curr, reason: e.target.value }))}
                    />
                  </label>
                  <div className="queue-actions">
                    <button type="submit" className="portal-danger-button" disabled={doctorBusyId === cancelSessionState.doctor.doctorProfile.id}>
                      Confirm Session Cancellation
                    </button>
                  </div>
                </form>
              </section>
            )}

            <section className="portal-card" id="admin-doctor-queue" style={{ gridColumn: '1 / -1' }}>
              <div className="portal-section-heading">
                <div>
                  <h2>Doctor Status</h2>
                  <p>Live availability, active OP queue, and patients seen today per practitioner.</p>
                </div>
                {onNavigate && (
                  <div className="queue-heading-actions">
                    <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/queue')}>
                      Open live queue
                    </button>
                    <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/team')}>
                      Manage team
                    </button>
                    <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/settings')}>
                      Doctor credentials
                    </button>
                  </div>
                )}
              </div>
              {allDoctorAccounts.length === 0 ? (
                <div className="empty-action-state">
                  <p className="portal-empty">No doctors onboarded yet. Add your first clinic doctor to open OP bookings.</p>
                  {onNavigate && (
                    <button type="button" className="portal-primary-button" onClick={() => onNavigate('/admin/team')}>
                      Onboard first doctor
                    </button>
                  )}
                </div>
              ) : (
                <div className="doctor-status-grid">
                  {allDoctorAccounts.map((doctor) => {
                    const queue = doctor.doctorProfile.currentQueue
                    const seenToday = doctor.doctorProfile.patientsSeenToday ?? 0
                    const doctorUpcomingCount = doctor.doctorProfile.upcomingOpsCount ?? 0
                    const doctorTodayQueue = (queue?.confirmed ?? 0) + (queue?.inQueue ?? 0) + (queue?.inConsultation ?? 0)
                    const rowBusy = doctorBusyId === doctor.doctorProfile.id
                    const statusClass = !doctor.isActive
                      ? 'status-cancelled'
                      : doctor.doctorProfile.isAvailable
                        ? 'status-confirmed'
                        : 'status-pending'
                    const statusLabel = !doctor.isActive
                      ? 'Inactive'
                      : doctor.doctorProfile.isAvailable
                        ? 'Available'
                        : 'Unavailable'

                    return (
                      <article className="doctor-status-card" key={doctor.doctorProfile.id}>
                        <div className="doctor-status-header">
                          <div>
                            <strong>Dr. {doctor.firstName} {doctor.lastName}</strong>
                            <span>{doctor.doctorProfile.specialty.name}</span>
                          </div>
                          <span className={`status-badge ${statusClass}`}>{statusLabel}</span>
                        </div>
                        <div className="doctor-status-metrics">
                          <div>
                            <span>Patients seen today</span>
                            <strong>{seenToday}</strong>
                          </div>
                          <div>
                            <span>Active queue</span>
                            <strong>{doctorTodayQueue + doctorUpcomingCount}</strong>
                          </div>
                        </div>
                        <small className="doctor-status-breakdown">
                          {queue?.confirmed ?? 0} confirmed · {queue?.inQueue ?? 0} waiting · {queue?.inConsultation ?? 0} in consultation
                          {doctorUpcomingCount > 0 ? ` · ${doctorUpcomingCount} upcoming` : ''}
                        </small>
                        {doctor.isActive && (
                          <div className="doctor-status-actions">
                            <button
                              type="button"
                              className="portal-secondary-button"
                              disabled={rowBusy}
                              onClick={() => toggleAvailability(doctor)}
                            >
                              {doctor.doctorProfile.isAvailable ? 'Set unavailable' : 'Set available'}
                            </button>
                            <button
                              type="button"
                              className="portal-danger-button"
                              disabled={rowBusy}
                              onClick={() => openCancelSessionPreview(doctor)}
                            >
                              Cancel day session
                            </button>
                          </div>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>

            {(queueItems.length > 0 || upcomingQueue.length > 0) && (
              <section className="portal-card" id="admin-overview-bookings" style={{ gridColumn: '1 / -1' }}>
                <div className="portal-section-heading">
                  <div>
                    <h2>Booked OP patients (Today &amp; Upcoming)</h2>
                    <p>
                      {queueItems.length} active today · {upcomingQueue.length} scheduled for upcoming days.
                    </p>
                  </div>
                  {onNavigate && (
                    <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/queue')}>
                      Manage full queue
                    </button>
                  )}
                </div>
                <div className="queue-list">
                  {queueItems.map((appointment) => (
                    <article className={`queue-row${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
                      <div className="token-number">{appointment.tokenNumber ? `#${appointment.tokenNumber}` : 'HOLD'}</div>
                      <div className="queue-patient">
                        <strong>
                          {getAdminPatientName(appointment)}
                          {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                          {appointment.dependant && <span className="family-badge">Family ({appointment.dependant.relationship})</span>}
                          {renderPaymentBadge(appointment)}
                          {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
                          {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                        </strong>
                        <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                        <small>
                          Today · {formatQueueTime(appointment.startTime, queueTimeZone)}
                          {appointment.healthIssue ? ` · Issue: ${appointment.healthIssue}` : ''}
                        </small>
                        {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
                      </div>
                      <span className={`status-badge status-${appointment.status.toLowerCase()}`}>
                        {appointment.status.replaceAll('_', ' ')}
                      </span>
                      <div className="queue-actions">
                        {renderVerifyPaymentAction(appointment)}
                        {appointment.status === 'PENDING' && (
                          <>
                            <button
                              type="button"
                              className="portal-primary-button"
                              disabled={doctorBusyId === appointment.id}
                              onClick={() => updateQueueStatus(appointment, 'CONFIRMED')}
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              className="portal-danger-button"
                              disabled={doctorBusyId === appointment.id}
                              onClick={() => updateQueueStatus(appointment, 'CANCELLED')}
                            >
                              Cancel
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          className="portal-danger-button"
                          disabled={doctorBusyId === appointment.id}
                          onClick={() => deleteAppointment(appointment)}
                        >
                          Delete
                        </button>
                      </div>
                    </article>
                  ))}
                  {upcomingQueue.map(renderUpcomingBookingRow)}
                </div>
              </section>
            )}
          </div>
        </>
      )}

      {view === 'queue' && (
        <div className="admin-grid">
          <section className="portal-card" id="admin-live-queue" style={{ gridColumn: '1 / -1' }}>
            <div className="portal-section-heading">
              <div>
                <h2>Active appointments today</h2>
                <p>{filteredQueue.length} active appointment{filteredQueue.length === 1 ? '' : 's'} shown.</p>
              </div>
              <div className="history-filter-tabs" role="group" aria-label="Filter clinic queue">
                {[
                  { id: 'all', label: 'All' },
                  { id: 'PENDING', label: 'Pending' },
                  { id: 'CONFIRMED', label: 'Confirmed' },
                  { id: 'IN_QUEUE', label: 'Waiting' },
                  { id: 'IN_CONSULTATION', label: 'In consultation' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`specialty-choice${queueFilter === tab.id ? ' selected' : ''}`}
                    onClick={() => setQueueFilter(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>
            {filteredQueue.length === 0 ? (
              <p className="portal-empty">No active appointments in today&apos;s queue right now.</p>
            ) : (
              <div className="queue-list">
                {filteredQueue.map((appointment) => (
                  <article className={`queue-row${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
                    <div className="token-number">#{appointment.tokenNumber}</div>
                    <div className="queue-patient">
                      <strong>
                        {getAdminPatientName(appointment)}
                        {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                        {appointment.dependant && <span className="family-badge">Family ({appointment.dependant.relationship})</span>}
                        {renderPaymentBadge(appointment)}
                        {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
                        {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                      </strong>
                      <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                      {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                      {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
                    </div>
                    <span className={`status-badge status-${appointment.status.toLowerCase()}`}>
                      {appointment.status.replaceAll('_', ' ')}
                    </span>
                    <div className="queue-actions">
                      {renderVerifyPaymentAction(appointment)}
                      {appointment.status === 'PENDING' && (
                        <>
                          <button
                            type="button"
                            className="portal-primary-button"
                            disabled={doctorBusyId === appointment.id}
                            onClick={() => updateQueueStatus(appointment, 'CONFIRMED')}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="portal-danger-button"
                            disabled={doctorBusyId === appointment.id}
                            onClick={() => updateQueueStatus(appointment, 'CANCELLED')}
                          >
                            Cancel
                          </button>
                        </>
                      )}
                      {appointment.status === 'CONFIRMED' && (
                        <button
                          type="button"
                          className="portal-secondary-button"
                          disabled={doctorBusyId === appointment.id}
                          onClick={() => updateQueueStatus(appointment, 'IN_QUEUE')}
                        >
                          Check in
                        </button>
                      )}
                      {['CONFIRMED', 'IN_QUEUE'].includes(appointment.status) && (
                        <button
                          type="button"
                          className="portal-danger-button"
                          disabled={doctorBusyId === appointment.id}
                          onClick={() => updateQueueStatus(appointment, 'NO_SHOW')}
                        >
                          No-show
                        </button>
                      )}
                      <button
                        type="button"
                        className="portal-danger-button"
                        disabled={doctorBusyId === appointment.id}
                        onClick={() => deleteAppointment(appointment)}
                      >
                        Delete
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

          {upcomingQueue.length > 0 && (
            <section className="portal-card" id="admin-upcoming-queue" style={{ gridColumn: '1 / -1' }}>
              <div className="portal-section-heading">
                <div>
                  <h2>Upcoming OP bookings</h2>
                  <p>{upcomingQueue.length} upcoming appointment{upcomingQueue.length === 1 ? '' : 's'} scheduled for upcoming clinic days.</p>
                </div>
              </div>
              <div className="queue-list">
                {upcomingQueue.map(renderUpcomingBookingRow)}
              </div>
            </section>
          )}

          {completedVisits.length > 0 && (
            <section className="portal-card" style={{ gridColumn: '1 / -1' }}>
              <div className="portal-section-heading">
                <div>
                  <h2>Completed consultations today</h2>
                  <p>Post-consultation symptoms, medications, and treatment notes synced from doctors.</p>
                </div>
              </div>
              <div className="queue-list">
                {completedVisits.map((visit) => (
                  <article className={`queue-row${visit.isEmergency ? ' queue-row-emergency' : ''}`} key={visit.id}>
                    <div className="token-number">#{visit.tokenNumber}</div>
                    <div className="queue-patient">
                      <strong>
                        {getAdminPatientName(visit)}
                        {visit.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                        {visit.dependant && <span className="family-badge">Family ({visit.dependant.relationship})</span>}
                        {visit.patientGender ? ` · ${visit.patientGender}` : ''}
                        {visit.patientAge ? ` · Age ${visit.patientAge}` : ''}
                      </strong>
                      <span>{visit.specialty.name} · Dr. {visit.doctor.user.firstName} {visit.doctor.user.lastName}</span>
                      {visit.healthIssue && <small>Reported issue: {visit.healthIssue}</small>}
                      {visit.vitals && <small className="vitals-note">Vitals: {visit.vitals}</small>}
                    </div>
                    <span className="status-badge status-completed">COMPLETED</span>
                    <div className="queue-actions">
                      <button
                        type="button"
                        className="portal-danger-button"
                        disabled={doctorBusyId === visit.id}
                        onClick={() => deleteAppointment(visit)}
                      >
                        Delete
                      </button>
                    </div>
                    {visit.medicalHistory && (
                      <div className="queue-row-details">
                        <article className="history-record">
                          <strong>{visit.medicalHistory.diagnosis}</strong>
                          <span>Symptoms: {visit.medicalHistory.symptoms}</span>
                          <span>Medications: {visit.medicalHistory.prescriptions || 'None recorded'}</span>
                          {visit.medicalHistory.notes && <span>Treatment notes: {visit.medicalHistory.notes}</span>}
                        </article>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>
      )}

      {view === 'team' && (
        <div className="admin-grid">
          <div className="admin-column-stack">
            <section className="portal-card" id="admin-team">
              <div className="portal-section-heading"><div><h2>Team directory</h2><p>Manage doctor status, availability, and mapped specialties.</p></div></div>
              <div className="admin-list">
                {loading && users.length === 0 ? (
                  <>
                    <div className="portal-skeleton skeleton-row" aria-hidden="true" />
                    <div className="portal-skeleton skeleton-row" aria-hidden="true" />
                  </>
                ) : users.map((teamMember) => {
                  const rowBusy = teamMember.doctorProfile && doctorBusyId === teamMember.doctorProfile.id
                  const showForceDelete = teamMember.doctorProfile && forceDeleteDoctorId === teamMember.doctorProfile.id
                  return (
                    <div className="admin-list-row" key={teamMember.id}>
                      <div>
                        <strong>
                          {teamMember.firstName} {teamMember.lastName}
                          {' '}
                          <span className={`status-badge ${teamMember.isActive ? 'status-confirmed' : 'status-cancelled'}`}>
                            {teamMember.isActive ? 'Active' : 'Inactive'}
                          </span>
                        </strong>
                        <span>{teamMember.role}{teamMember.doctorProfile ? ` · ${teamMember.doctorProfile.specialty.name}` : ''}</span>
                        {teamMember.doctorProfile && (
                          <small>
                            Seen today: {teamMember.doctorProfile.patientsSeenToday ?? 0} · Avg visit: {teamMember.doctorProfile.averageConsultationMinutes} min
                          </small>
                        )}
                        {teamMember.doctorProfile?.schedules.map((schedule) => (
                          <small key={schedule.id}>{weekDays[schedule.dayOfWeek]} {new Date(schedule.startTime).toISOString().slice(11, 16)}–{new Date(schedule.endTime).toISOString().slice(11, 16)}</small>
                        ))}
                      </div>
                      {teamMember.doctorProfile && (
                        <div className="admin-row-actions">
                          <button type="button" className="portal-secondary-button" disabled={rowBusy} onClick={() => toggleAvailability(teamMember)}>
                            {teamMember.doctorProfile.isAvailable ? 'Set unavailable' : 'Set available'}
                          </button>
                          <button type="button" className="portal-secondary-button" disabled={rowBusy} onClick={() => toggleDoctorStatus(teamMember)}>
                            {teamMember.isActive ? 'Deactivate' : 'Activate'}
                          </button>
                          {showForceDelete ? (
                            <button type="button" className="portal-danger-button" disabled={rowBusy} onClick={() => deleteDoctor(teamMember, true)}>
                              Force remove &amp; records
                            </button>
                          ) : (
                            <button type="button" className="portal-danger-button" disabled={rowBusy} onClick={() => deleteDoctor(teamMember, false)}>
                              Delete
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                })}
                {!loading && users.length === 0 && <p className="portal-empty">No team accounts created yet.</p>}
              </div>
            </section>

            <section className="portal-card">
              <div className="portal-section-heading"><div><h2>Doctor schedules</h2><p>Set weekly work hours, breaks, and slot length.</p></div></div>
              {doctors.length === 0 ? <p className="portal-empty">Create an active doctor account before setting schedules.</p> : (
                <form className="portal-form" noValidate onSubmit={saveSchedule}>
                  <label htmlFor="schedule-doctor">
                    Doctor
                    <select
                      id="schedule-doctor"
                      name="doctorId"
                      value={selectedScheduleDoctorId}
                      onChange={(event) => {
                        setScheduleErrors({})
                        setSelectedScheduleDoctorIdState(event.target.value)
                        setScheduleDraft(null)
                      }}
                    >
                      {doctors.map((doctor) => <option key={doctor.doctorProfile.id} value={doctor.doctorProfile.id}>{doctor.firstName} {doctor.lastName}</option>)}
                    </select>
                  </label>
                  <label htmlFor="schedule-day">
                    Day of week
                    <select
                      id="schedule-day"
                      name="dayOfWeek"
                      value={selectedScheduleDayOfWeek}
                      onChange={(event) => {
                        setScheduleErrors({})
                        setSelectedScheduleDayOfWeek(Number(event.target.value))
                        setScheduleDraft(null)
                      }}
                    >
                      {weekDays.map((day, index) => <option key={day} value={index}>{day}</option>)}
                    </select>
                  </label>
                  <div className="portal-form-pair">
                    <label htmlFor="schedule-start">Start time<input id="schedule-start" name="startTime" type="time" value={scheduleForm.startTime} onChange={(event) => { setScheduleErrors((c) => ({ ...c, hours: undefined })); updateScheduleDraft({ startTime: event.target.value }) }} /></label>
                    <label htmlFor="schedule-end">End time<input id="schedule-end" name="endTime" type="time" value={scheduleForm.endTime} onChange={(event) => { setScheduleErrors((c) => ({ ...c, hours: undefined })); updateScheduleDraft({ endTime: event.target.value }) }} /></label>
                  </div>
                  {scheduleErrors.hours && <small className="field-error" role="alert">{scheduleErrors.hours}</small>}
                  <div className="portal-form-pair">
                    <label htmlFor="schedule-break-start">Break starts<input id="schedule-break-start" name="breakStart" type="time" value={scheduleForm.breakStart} onChange={(event) => { setScheduleErrors((c) => ({ ...c, break: undefined })); updateScheduleDraft({ breakStart: event.target.value }) }} /></label>
                    <label htmlFor="schedule-break-end">Break ends<input id="schedule-break-end" name="breakEnd" type="time" value={scheduleForm.breakEnd} onChange={(event) => { setScheduleErrors((c) => ({ ...c, break: undefined })); updateScheduleDraft({ breakEnd: event.target.value }) }} /></label>
                  </div>
                  {scheduleErrors.break && <small className="field-error" role="alert">{scheduleErrors.break}</small>}
                  <label htmlFor="schedule-slot-duration">
                    Slot length (minutes)
                    <input id="schedule-slot-duration" name="slotDurationMinutes" type="number" step="5" value={scheduleForm.slotDurationMinutes} onChange={(event) => { setScheduleErrors((c) => ({ ...c, slotDurationMinutes: undefined })); updateScheduleDraft({ slotDurationMinutes: event.target.value === '' ? '' : Number(event.target.value) }) }} />
                    {scheduleErrors.slotDurationMinutes && <small className="field-error" role="alert">{scheduleErrors.slotDurationMinutes}</small>}
                  </label>
                  <label htmlFor="schedule-avg-consultation">
                    Average consultation (minutes)
                    <input id="schedule-avg-consultation" name="averageConsultationMinutes" type="number" value={scheduleForm.averageConsultationMinutes} onChange={(event) => { setScheduleErrors((c) => ({ ...c, averageConsultationMinutes: undefined, submit: undefined })); updateScheduleDraft({ averageConsultationMinutes: event.target.value === '' ? '' : Number(event.target.value) }) }} />
                    {scheduleErrors.averageConsultationMinutes && <small className="field-error" role="alert">{scheduleErrors.averageConsultationMinutes}</small>}
                  </label>
                  {scheduleErrors.submit && <div className="portal-error" role="alert">{scheduleErrors.submit}</div>}
                  <button type="submit" className="portal-primary-button" disabled={busy}>Save schedule</button>
                </form>
              )}
            </section>
          </div>

          <section className="portal-card">
            <div className="portal-section-heading"><div><h2>Doctor onboarding</h2><p>New doctors receive default Mon–Sat (09:00–17:00) OP hours so they appear in WhatsApp &amp; Web booking right away.</p></div></div>
            <form className="portal-form" noValidate onSubmit={submitUser}>
              <div className="portal-form-pair">
                <label htmlFor="staff-first-name">
                  First name
                  <input
                    id="staff-first-name"
                    name="firstName"
                    autoComplete="given-name"
                    value={staffForm.firstName}
                    onChange={(event) => {
                      setStaffForm({ ...staffForm, firstName: event.target.value })
                      if (staffErrors.firstName) setStaffErrors((current) => ({ ...current, firstName: undefined }))
                    }}
                    maxLength={80}
                  />
                  {staffErrors.firstName && <small className="field-error" role="alert">{staffErrors.firstName}</small>}
                </label>
                <label htmlFor="staff-last-name">
                  Last name
                  <input
                    id="staff-last-name"
                    name="lastName"
                    autoComplete="family-name"
                    value={staffForm.lastName}
                    onChange={(event) => {
                      setStaffForm({ ...staffForm, lastName: event.target.value })
                      if (staffErrors.lastName) setStaffErrors((current) => ({ ...current, lastName: undefined }))
                    }}
                    maxLength={80}
                  />
                  {staffErrors.lastName && <small className="field-error" role="alert">{staffErrors.lastName}</small>}
                </label>
              </div>
              <label htmlFor="staff-email">
                Email
                <input
                  id="staff-email"
                  name="email"
                  type="email"
                  autoComplete="email"
                  value={staffForm.email}
                  onChange={(event) => {
                    setStaffForm({ ...staffForm, email: event.target.value })
                    if (staffErrors.email) setStaffErrors((current) => ({ ...current, email: undefined }))
                  }}
                  maxLength={254}
                />
                {staffErrors.email && <small className="field-error" role="alert">{staffErrors.email}</small>}
              </label>
              <label htmlFor="staff-phone">
                Phone
                <input
                  id="staff-phone"
                  name="phone"
                  type="tel"
                  autoComplete="tel"
                  value={staffForm.phone}
                  onChange={(event) => {
                    setStaffForm({ ...staffForm, phone: event.target.value })
                    if (staffErrors.phone) setStaffErrors((current) => ({ ...current, phone: undefined }))
                  }}
                  maxLength={16}
                  placeholder="+919876543210"
                />
                <small>Use international format with country code.</small>
                {staffErrors.phone && <small className="field-error" role="alert">{staffErrors.phone}</small>}
              </label>
              <label htmlFor="staff-password">
                Temporary password
                <input
                  id="staff-password"
                  name="password"
                  type="password"
                  value={staffForm.password}
                  onChange={(event) => {
                    setStaffForm({ ...staffForm, password: event.target.value })
                    if (staffErrors.password) setStaffErrors((current) => ({ ...current, password: undefined }))
                  }}
                  maxLength={128}
                  autoComplete="new-password"
                />
                {staffErrors.password && <small className="field-error" role="alert">{staffErrors.password}</small>}
              </label>
              <label htmlFor="staff-role">
                Role
                <select id="staff-role" name="role" value={staffForm.role} onChange={(event) => { setStaffErrors({}); setStaffForm({ ...staffForm, role: event.target.value }) }}>
                  <option value="DOCTOR">Doctor</option>
                  <option value="STAFF">Staff</option>
                </select>
              </label>
              {staffForm.role === 'DOCTOR' && (
                <label htmlFor="staff-specialty">
                  Specialty
                  <select
                    id="staff-specialty"
                    name="specialtyId"
                    value={staffForm.specialtyId || activeSpecialties[0]?.id || ''}
                    onChange={(event) => {
                      setStaffForm({ ...staffForm, specialtyId: event.target.value })
                      if (staffErrors.specialtyId) setStaffErrors((current) => ({ ...current, specialtyId: undefined }))
                    }}
                  >
                    <option value="">Select a specialty</option>
                    {activeSpecialties.map((specialty) => <option value={specialty.id} key={specialty.id}>{specialty.name}</option>)}
                  </select>
                  {staffErrors.specialtyId && <small className="field-error" role="alert">{staffErrors.specialtyId}</small>}
                </label>
              )}
              <button type="submit" className="portal-primary-button" disabled={busy || (staffForm.role === 'DOCTOR' && activeSpecialties.length === 0)}>
                {busy ? 'Creating account…' : (staffForm.role === 'DOCTOR' ? 'Create doctor account' : 'Create staff account')}
              </button>
            </form>
          </section>
        </div>
      )}

      {view === 'settings' && (
        <Suspense fallback={<div className="portal-skeleton skeleton-card" aria-hidden="true" />}>
          <AdminSettingsPanel
            users={users}
            specialties={specialties}
            loading={loading}
            busy={busy}
            onRefresh={() => refresh({ silent: true, forceAll: true })}
            onCreateSpecialty={createSpecialty}
            onToggleSpecialty={toggleSpecialty}
            onDemoCleanup={runDemoCleanup}
            onError={setError}
            onNotice={setNotice}
            onNavigate={onNavigate}
          />
        </Suspense>
      )}
    </div>
  )
}

export default AdminPortal
