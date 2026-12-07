import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react'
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
  totalOpsToday: 0,
  openPasswordResetRequests: 0,
  appointmentsToday: {},
}
const phonePattern = /^\+[1-9]\d{7,14}$/
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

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
  const [analytics, setAnalytics] = useState(
    () => getCachedApi('/api/admin/analytics', 30_000) ?? emptyAnalytics,
  )
  const [queueFilter, setQueueFilter] = useState('all')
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
  const [scheduleForm, setScheduleForm] = useState({
    doctorId: '',
    dayOfWeek: 1,
    startTime: '09:00',
    endTime: '17:00',
    breakStart: '12:00',
    breakEnd: '13:00',
    slotDurationMinutes: 15,
    averageConsultationMinutes: 15,
  })
  const [scheduleErrors, setScheduleErrors] = useState({})
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [doctorBusyId, setDoctorBusyId] = useState('')
  const [loading, setLoading] = useState(() => !getCachedApi('/api/admin/analytics', 30_000))

  const activeSpecialties = useMemo(() => specialties.filter((specialty) => specialty.isActive), [specialties])
  const doctors = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.isActive && user.doctorProfile),
    [users],
  )
  const allDoctorAccounts = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.doctorProfile),
    [users],
  )

  const refresh = useCallback(async ({ silent = false } = {}) => {
    if (!silent) {
      setLoading(true)
    }
    try {
      const requests = [
        api('/api/admin/specialties'),
        api('/api/admin/users'),
        api('/api/admin/analytics'),
      ]
      if (view === 'queue') {
        requests.push(api('/api/queue/today'))
      }
      const [specialtyData, userData, analyticsData, queueData] = await Promise.all(requests)
      setSpecialties(specialtyData.specialties)
      setUsers(userData.users)
      setAnalytics({ ...emptyAnalytics, ...analyticsData })
      if (queueData) {
        setQueueItems(queueData.queue ?? [])
        setCompletedVisits(queueData.completedVisits ?? [])
      }
      if (silent) {
        setError('')
      }
    } finally {
      if (!silent) {
        setLoading(false)
      }
    }
  }, [view])

  useEffect(() => {
    let active = true
    const hasWarmCache = Boolean(getCachedApi('/api/admin/analytics', 10_000))
      && (view !== 'queue' || Boolean(getCachedApi('/api/queue/today', 10_000)))

    if (view === 'settings') {
      void loadAdminSettingsPanel()
    }

    refresh({ silent: hasWarmCache }).catch((requestError) => {
      if (active) setError(requestError.message)
    })

    const pollTimer = setInterval(() => {
      if (active && document.visibilityState === 'visible') {
        refresh({ silent: true }).catch(() => undefined)
      }
    }, 5_000)

    const onVisibilityChange = () => {
      if (active && document.visibilityState === 'visible') {
        refresh({ silent: true }).catch(() => undefined)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearInterval(pollTimer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh, view])

  const selectedScheduleDoctorId = doctors.some((doctor) => doctor.doctorProfile.id === scheduleForm.doctorId)
    ? scheduleForm.doctorId
    : (doctors[0]?.doctorProfile.id ?? '')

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
      await refresh({ silent: true })
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function submitUser(event) {
    event.preventDefault()
    const nextErrors = {}
    const trimmedFirst = staffForm.firstName.trim()
    const trimmedLast = staffForm.lastName.trim()
    const trimmedEmail = staffForm.email.trim()
    const trimmedPhone = staffForm.phone.trim()

    if (!trimmedFirst) nextErrors.firstName = 'Enter a first name.'
    if (!trimmedLast) nextErrors.lastName = 'Enter a last name.'
    if (!trimmedEmail || !emailPattern.test(trimmedEmail)) nextErrors.email = 'Enter a valid email address.'
    if (staffForm.role === 'DOCTOR' && !trimmedPhone) {
      nextErrors.phone = 'Enter an international phone number (e.g. +919876543210).'
    } else if (trimmedPhone && !phonePattern.test(trimmedPhone)) {
      nextErrors.phone = 'Phone must use international format with a country code (e.g. +919876543210).'
    }
    if (staffForm.password.length < 12) nextErrors.password = 'Password must be at least 12 characters.'
    if (staffForm.role === 'DOCTOR' && !staffForm.specialtyId) nextErrors.specialtyId = 'Select a specialty.'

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
          phone: trimmedPhone || undefined,
          specialtyId: staffForm.role === 'DOCTOR' ? staffForm.specialtyId : undefined,
        }),
      })
      setStaffForm({
        email: '',
        password: '',
        firstName: '',
        lastName: '',
        phone: '',
        role: 'DOCTOR',
        specialtyId: staffForm.specialtyId,
      })
      setNotice('Team account created.')
      await refresh({ silent: true })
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
      const { dayOfWeek, averageConsultationMinutes, ...schedule } = scheduleForm
      await Promise.all([
        api(`/api/admin/doctors/${selectedScheduleDoctorId}/schedule/${dayOfWeek}`, {
          method: 'PUT',
          body: JSON.stringify({
            startTime: schedule.startTime,
            endTime: schedule.endTime,
            slotDurationMinutes: schedule.slotDurationMinutes,
            breakStart: schedule.breakStart || null,
            breakEnd: schedule.breakEnd || null,
          }),
        }),
        api(`/api/admin/doctors/${selectedScheduleDoctorId}/average-consultation`, {
          method: 'PATCH',
          body: JSON.stringify({ averageConsultationMinutes }),
        }),
      ])
      setNotice('Doctor schedule saved.')
      await refresh({ silent: true })
    } catch (requestError) {
      setError(requestError.message)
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
      await refresh({ silent: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function toggleDoctorStatus(doctor) {
    setError('')
    setNotice('')
    setDoctorBusyId(doctor.doctorProfile.id)
    try {
      const nextActive = !doctor.isActive
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ isActive: nextActive }),
      })
      setNotice(`Dr. ${doctor.firstName} ${doctor.lastName} marked as ${nextActive ? 'active' : 'inactive'}.`)
      await refresh({ silent: true })
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  async function deleteDoctor(doctor) {
    setError('')
    setNotice('')
    setDoctorBusyId(doctor.doctorProfile.id)
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}`, {
        method: 'DELETE',
      })
      setNotice(`Dr. ${doctor.firstName} ${doctor.lastName} deleted.`)
      await refresh({ silent: true })
    } catch (requestError) {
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
      setNotice(`Token #${appointment.tokenNumber} updated to ${status.replaceAll('_', ' ').toLowerCase()}.`)
      await refresh({ silent: true })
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
  const totalOpsToday = analytics.totalOpsToday ?? (activeAppointmentCount + completedTodayCount)
  const filteredQueue = queueFilter === 'all'
    ? queueItems
    : queueItems.filter((appointment) => appointment.status === queueFilter)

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
    <div className="portal-page min-h-screen" id="overview">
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
          <button type="button" className="portal-secondary-button" disabled={loading} onClick={() => refresh().catch((requestError) => setError(requestError.message))}>
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>
      </header>

      {error && <div className="portal-error" role="alert">{error}</div>}
      {notice && <div className="portal-success" role="status">{notice}</div>}

      {analytics.openPasswordResetRequests > 0 && view !== 'settings' && (
        <div className="recovery-alert-banner" role="status">
          <div>
            <strong>
              {analytics.openPasswordResetRequests} doctor password recovery request
              {analytics.openPasswordResetRequests === 1 ? '' : 's'} waiting
            </strong>
            <span>Open Settings to overwrite the doctor&apos;s password directly.</span>
          </div>
          {onNavigate && (
            <button type="button" className="portal-primary-button" onClick={() => onNavigate('/admin/settings')}>
              Open Settings
            </button>
          )}
        </div>
      )}

      {loading && analytics.totalDoctors === 0 && specialties.length === 0 ? (
        <section className="admin-metrics" role="status" aria-label="Loading clinic metrics">
          <div className="portal-skeleton skeleton-card" aria-hidden="true" />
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
            <small>{activeAppointmentCount} active · {completedTodayCount} seen</small>
          </article>
          <article className="portal-card metric-card">
            <span>Available Doctors</span>
            <strong>{analytics.availableDoctors}</strong>
            <small>Accepting OP bookings</small>
          </article>
          <article className="portal-card metric-card">
            <span>Active Doctors</span>
            <strong>{analytics.activeDoctors}</strong>
            <small>{analytics.inactiveDoctors} inactive</small>
          </article>
          <article className="portal-card metric-card">
            <span>Appointments Today</span>
            <strong>{activeAppointmentCount}</strong>
            <small>In active queue</small>
          </article>
          <article className="portal-card metric-card">
            <span>Active Specialties</span>
            <strong>{analytics.activeSpecialties}</strong>
            <small>Active departments</small>
          </article>
        </section>
      )}

      {view === 'dashboard' && (
        <div className="admin-grid">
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
              <p className="portal-empty">No doctors are onboarded yet.</p>
            ) : (
              <div className="doctor-status-grid">
                {allDoctorAccounts.map((doctor) => {
                  const queue = doctor.doctorProfile.currentQueue
                  const seenToday = doctor.doctorProfile.patientsSeenToday ?? 0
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
                          <strong>{(queue?.confirmed ?? 0) + (queue?.inQueue ?? 0) + (queue?.inConsultation ?? 0)}</strong>
                        </div>
                      </div>
                      <small className="doctor-status-breakdown">
                        {queue?.confirmed ?? 0} confirmed · {queue?.inQueue ?? 0} waiting · {queue?.inConsultation ?? 0} in consultation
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
                        </div>
                      )}
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        </div>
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
              <p className="portal-empty">No active appointments match this view right now.</p>
            ) : (
              <div className="queue-list">
                {filteredQueue.map((appointment) => (
                  <article className="queue-row" key={appointment.id}>
                    <div className="token-number">#{appointment.tokenNumber}</div>
                    <div className="queue-patient">
                      <strong>{appointment.patient.firstName} {appointment.patient.lastName}{appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}</strong>
                      <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                      {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                    </div>
                    <span className={`status-badge status-${appointment.status.toLowerCase()}`}>
                      {appointment.status.replaceAll('_', ' ')}
                    </span>
                    <div className="queue-actions">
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
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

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
                  <article className="queue-row" key={visit.id}>
                    <div className="token-number">#{visit.tokenNumber}</div>
                    <div className="queue-patient">
                      <strong>{visit.patient.firstName} {visit.patient.lastName}{visit.patientAge ? ` · Age ${visit.patientAge}` : ''}</strong>
                      <span>{visit.specialty.name} · Dr. {visit.doctor.user.firstName} {visit.doctor.user.lastName}</span>
                      {visit.healthIssue && <small>Reported issue: {visit.healthIssue}</small>}
                    </div>
                    <span className="status-badge status-completed">COMPLETED</span>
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
                        <button type="button" className="portal-danger-button" disabled={rowBusy} onClick={() => deleteDoctor(teamMember)}>
                          Delete
                        </button>
                      </div>
                    )}
                  </div>
                )
              })}
              {!loading && users.length === 0 && <p className="portal-empty">No team accounts created yet.</p>}
            </div>
          </section>

          <section className="portal-card">
            <div className="portal-section-heading"><div><h2>Doctor onboarding</h2><p>Create a doctor or staff account and assign a specialty.</p></div></div>
            <form className="portal-form" noValidate onSubmit={submitUser}>
              <div className="portal-form-pair">
                <label>
                  First name
                  <input
                    value={staffForm.firstName}
                    onChange={(event) => {
                      setStaffForm({ ...staffForm, firstName: event.target.value })
                      if (staffErrors.firstName) setStaffErrors((current) => ({ ...current, firstName: undefined }))
                    }}
                    maxLength={80}
                  />
                  {staffErrors.firstName && <small className="field-error" role="alert">{staffErrors.firstName}</small>}
                </label>
                <label>
                  Last name
                  <input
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
              <label>
                Email
                <input
                  type="email"
                  value={staffForm.email}
                  onChange={(event) => {
                    setStaffForm({ ...staffForm, email: event.target.value })
                    if (staffErrors.email) setStaffErrors((current) => ({ ...current, email: undefined }))
                  }}
                  maxLength={254}
                />
                {staffErrors.email && <small className="field-error" role="alert">{staffErrors.email}</small>}
              </label>
              <label>
                Phone
                <input
                  type="tel"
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
              <label>
                Temporary password
                <input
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
              <label>
                Role
                <select value={staffForm.role} onChange={(event) => { setStaffErrors({}); setStaffForm({ ...staffForm, role: event.target.value }) }}>
                  <option value="DOCTOR">Doctor</option>
                  <option value="STAFF">Staff</option>
                </select>
              </label>
              {staffForm.role === 'DOCTOR' && (
                <label>
                  Specialty
                  <select
                    value={staffForm.specialtyId}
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
                {staffForm.role === 'DOCTOR' ? 'Create doctor account' : 'Create staff account'}
              </button>
            </form>
          </section>

          <section className="portal-card">
            <div className="portal-section-heading"><div><h2>Doctor schedules</h2><p>Set weekly work hours, breaks, and slot length.</p></div></div>
            {doctors.length === 0 ? <p className="portal-empty">Create an active doctor account before setting schedules.</p> : (
              <form className="portal-form" noValidate onSubmit={saveSchedule}>
                <label>
                  Doctor
                  <select
                    value={selectedScheduleDoctorId}
                    onChange={(event) => {
                      const selectedDoctor = doctors.find((doctor) => doctor.doctorProfile.id === event.target.value)
                      setScheduleErrors({})
                      setScheduleForm({
                        ...scheduleForm,
                        doctorId: event.target.value,
                        ...scheduleValues(selectedDoctor, scheduleForm.dayOfWeek),
                      })
                    }}
                  >
                    {doctors.map((doctor) => <option key={doctor.doctorProfile.id} value={doctor.doctorProfile.id}>{doctor.firstName} {doctor.lastName}</option>)}
                  </select>
                </label>
                <label>
                  Day of week
                  <select
                    value={scheduleForm.dayOfWeek}
                    onChange={(event) => {
                      const dayOfWeek = Number(event.target.value)
                      const selectedDoctor = doctors.find((doctor) => doctor.doctorProfile.id === selectedScheduleDoctorId)
                      setScheduleErrors({})
                      setScheduleForm({
                        ...scheduleForm,
                        dayOfWeek,
                        ...scheduleValues(selectedDoctor, dayOfWeek),
                      })
                    }}
                  >
                    {weekDays.map((day, index) => <option key={day} value={index}>{day}</option>)}
                  </select>
                </label>
                <div className="portal-form-pair">
                  <label>Start time<input type="time" value={scheduleForm.startTime} onChange={(event) => { setScheduleErrors((c) => ({ ...c, hours: undefined })); setScheduleForm({ ...scheduleForm, startTime: event.target.value }) }} /></label>
                  <label>End time<input type="time" value={scheduleForm.endTime} onChange={(event) => { setScheduleErrors((c) => ({ ...c, hours: undefined })); setScheduleForm({ ...scheduleForm, endTime: event.target.value }) }} /></label>
                </div>
                {scheduleErrors.hours && <small className="field-error" role="alert">{scheduleErrors.hours}</small>}
                <div className="portal-form-pair">
                  <label>Break starts<input type="time" value={scheduleForm.breakStart} onChange={(event) => { setScheduleErrors((c) => ({ ...c, break: undefined })); setScheduleForm({ ...scheduleForm, breakStart: event.target.value }) }} /></label>
                  <label>Break ends<input type="time" value={scheduleForm.breakEnd} onChange={(event) => { setScheduleErrors((c) => ({ ...c, break: undefined })); setScheduleForm({ ...scheduleForm, breakEnd: event.target.value }) }} /></label>
                </div>
                {scheduleErrors.break && <small className="field-error" role="alert">{scheduleErrors.break}</small>}
                <label>
                  Slot length (minutes)
                  <input type="number" step="5" value={scheduleForm.slotDurationMinutes} onChange={(event) => { setScheduleErrors((c) => ({ ...c, slotDurationMinutes: undefined })); setScheduleForm({ ...scheduleForm, slotDurationMinutes: Number(event.target.value) }) }} />
                  {scheduleErrors.slotDurationMinutes && <small className="field-error" role="alert">{scheduleErrors.slotDurationMinutes}</small>}
                </label>
                <label>
                  Average consultation (minutes)
                  <input type="number" value={scheduleForm.averageConsultationMinutes} onChange={(event) => { setScheduleErrors((c) => ({ ...c, averageConsultationMinutes: undefined })); setScheduleForm({ ...scheduleForm, averageConsultationMinutes: Number(event.target.value) }) }} />
                  {scheduleErrors.averageConsultationMinutes && <small className="field-error" role="alert">{scheduleErrors.averageConsultationMinutes}</small>}
                </label>
                <button type="submit" className="portal-primary-button" disabled={busy}>Save schedule</button>
              </form>
            )}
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
            onRefresh={() => refresh({ silent: true })}
            onCreateSpecialty={createSpecialty}
            onToggleSpecialty={toggleSpecialty}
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
