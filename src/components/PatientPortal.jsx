import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'

const activeStatuses = ['IN_CONSULTATION', 'IN_QUEUE', 'CONFIRMED']

function localDateKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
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

function PatientPortal({ user, view = 'dashboard', onNavigate, onUserUpdate }) {
  const today = useMemo(() => localDateKey(new Date()), [])
  const [date, setDate] = useState(today)
  const [specialties, setSpecialties] = useState([])
  const [loadingSpecialties, setLoadingSpecialties] = useState(true)
  const [loadingAppointments, setLoadingAppointments] = useState(true)
  const [specialtyId, setSpecialtyId] = useState('')
  const [doctors, setDoctors] = useState([])
  const [appointments, setAppointments] = useState([])
  const [historyFilter, setHistoryFilter] = useState('all')
  const [timeZone, setTimeZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [selectedSlot, setSelectedSlot] = useState(null)
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [busy, setBusy] = useState(false)
  const [cancellingId, setCancellingId] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(() => Date.now())

  const refreshAppointments = useCallback(async () => {
    const data = await api('/api/appointments')
    setAppointments(data.appointments)
    setTimeZone(data.timeZone)
  }, [])

  useEffect(() => {
    let active = true
    const specialtiesRequest = api('/api/specialties')
      .then(({ specialties: availableSpecialties }) => {
        if (!active) return
        setSpecialties(availableSpecialties)
        setSpecialtyId((current) => current || availableSpecialties[0]?.id || '')
      })
      .finally(() => {
        if (active) setLoadingSpecialties(false)
      })
    const appointmentsRequest = refreshAppointments()
      .finally(() => {
        if (active) setLoadingAppointments(false)
      })

    Promise.all([specialtiesRequest, appointmentsRequest]).catch((requestError) => {
      if (active) setError(requestError.message)
    })

    return () => { active = false }
  }, [refreshAppointments])

  useEffect(() => {
    if (view !== 'dashboard' || !specialtyId || !date) {
      setDoctors([])
      return
    }

    let active = true
    setLoadingSlots(true)
    setError('')
    api(`/api/slots?specialtyId=${encodeURIComponent(specialtyId)}&date=${encodeURIComponent(date)}`)
      .then(({ doctors: availableDoctors, timeZone: clinicTimeZone }) => {
        if (active) {
          setDoctors(availableDoctors)
          setTimeZone(clinicTimeZone)
        }
      })
      .catch((requestError) => {
        if (active) setError(requestError.message)
      })
      .finally(() => {
        if (active) setLoadingSlots(false)
      })

    return () => { active = false }
  }, [date, specialtyId, view])

  useEffect(() => {
    let active = true
    const timer = setInterval(() => {
      if (active && document.visibilityState === 'visible') {
        refreshAppointments().catch((requestError) => {
          if (active) setError(requestError.message)
        })
      }
    }, 10_000)

    const onVisibilityChange = () => {
      if (active && document.visibilityState === 'visible') {
        refreshAppointments().catch(() => undefined)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refreshAppointments])

  const activeTokenAppointment = useMemo(() => {
    const activeList = appointments.filter((entry) => activeStatuses.includes(entry.status))
    if (activeList.length === 0) return null

    const priority = { IN_CONSULTATION: 0, IN_QUEUE: 1, CONFIRMED: 2 }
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

  async function bookAppointment() {
    if (!selectedSlot) return

    setBusy(true)
    setError('')
    setNotice('')
    try {
      const result = await api('/api/appointments', {
        method: 'POST',
        body: JSON.stringify({
          specialtyId,
          doctorId: selectedSlot.doctorId,
          appointmentDate: date,
          startTime: selectedSlot.startTime,
        }),
      })
      setSelectedSlot(null)
      setNotice(result.notificationQueued
        ? 'Appointment booked. Your WhatsApp confirmation is queued.'
        : 'Appointment booked. WhatsApp updates are not enabled for this account or clinic.')
      const [, slots] = await Promise.all([
        refreshAppointments(),
        api(`/api/slots?specialtyId=${encodeURIComponent(specialtyId)}&date=${encodeURIComponent(date)}`),
      ])
      setDoctors(slots.doctors)
      setTimeZone(slots.timeZone)
    } catch (requestError) {
      setError(requestError.message)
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

  const selectedSpecialty = specialties.find((specialty) => specialty.id === specialtyId)

  if (view === 'settings') {
    return (
      <div className="portal-page min-h-screen" id="settings">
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
      <div className="portal-page min-h-screen" id="appointments">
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
                  <article className="patient-appointment" key={appointment.id}>
                    <div className="token-number">#{appointment.tokenNumber}</div>
                    <div className="patient-appointment-main">
                      <strong>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</strong>
                      <span>
                        {new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium' }).format(new Date(appointment.appointmentDate))}
                        {' · '}
                        {formatTime(appointment.startTime, timeZone)}
                        {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                      </span>
                      {appointment.healthIssue && <small>Reported issue: {appointment.healthIssue}</small>}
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
                        <button
                          type="button"
                          className="portal-danger-button"
                          disabled={cancellingId === appointment.id}
                          onClick={() => cancelAppointment(appointment)}
                        >
                          {cancellingId === appointment.id ? 'Cancelling…' : 'Cancel'}
                        </button>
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

  return (
    <div className="portal-page min-h-screen" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">PATIENT PORTAL</p>
          <h1>Welcome, {user.firstName}</h1>
          <p>Find a specialist, reserve a time, and follow your live token.</p>
        </div>
        <button
          type="button"
          className="portal-secondary-button"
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
                <strong>#{activeTokenAppointment.tokenNumber}</strong>
                <small>{activeTokenAppointment.specialty.name} · Dr. {activeTokenAppointment.doctor.user.firstName} {activeTokenAppointment.doctor.user.lastName}</small>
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
          </>
        ) : (
          <div className="token-tracker-empty">
            <p className="portal-empty">No active token right now. Book a slot below to receive your live queue token.</p>
          </div>
        )}
      </section>

      <section className="portal-card" id="appointments">
        <div className="portal-section-heading">
          <div>
            <h2>Book an appointment</h2>
            <p>Choose a specialty and date to see available doctors and slots.</p>
          </div>
        </div>
        <div className="portal-form portal-booking-filters">
          <fieldset className="portal-specialty-picker">
            <legend>Specialty</legend>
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
                  className={`specialty-choice${specialtyId === specialty.id ? ' selected' : ''}`}
                  key={specialty.id}
                  aria-pressed={specialtyId === specialty.id}
                  onClick={() => { setSelectedSlot(null); setSpecialtyId(specialty.id) }}
                >
                  {specialty.name}
                </button>
              ))}
            </div>
          </fieldset>
          <label htmlFor="patient-appointment-date">
            Appointment date
            <input id="patient-appointment-date" name="appointmentDate" type="date" min={today} value={date} onChange={(event) => { setSelectedSlot(null); setDate(event.target.value) }} />
          </label>
        </div>
        {loadingSlots && doctors.length === 0 && (
          <div className="doctor-slot-grid" role="status" aria-label="Checking availability">
            <div className="portal-skeleton skeleton-card" aria-hidden="true" />
            <div className="portal-skeleton skeleton-card" aria-hidden="true" />
          </div>
        )}
        {!loadingSpecialties && !loadingSlots && specialtyId && doctors.length === 0 && (
          <p className="portal-empty">No doctors have available schedules for this specialty and date.</p>
        )}
        <div className="doctor-slot-grid">
          {doctors.map((doctor) => (
            <article className="doctor-slot-card" key={doctor.doctorId}>
              <div>
                <span className="doctor-specialty">{doctor.specialty}</span>
                <h3>{doctor.doctorName}</h3>
              </div>
              <div className="slot-buttons">
                {doctor.availableSlots.length ? doctor.availableSlots.map((slot) => (
                  <button
                    className={`slot-button${selectedSlot?.startTime === slot.startTime ? ' selected' : ''}`}
                    key={slot.startTime}
                    type="button"
                    onClick={() => setSelectedSlot({ ...slot, doctorId: doctor.doctorId, doctorName: doctor.doctorName })}
                  >
                    {formatTime(slot.startTime, timeZone)}
                  </button>
                )) : <span className="portal-muted">No slots left</span>}
              </div>
            </article>
          ))}
        </div>
        {selectedSlot && (
          <div className="booking-confirm-panel">
            <div>
              <strong>Confirm your visit</strong>
              <span>{selectedSlot.doctorName} · {selectedSpecialty?.name} · {formatTime(selectedSlot.startTime, timeZone)}</span>
            </div>
            <button type="button" className="portal-primary-button" disabled={busy} onClick={bookAppointment}>
              {busy ? 'Booking…' : 'Confirm booking'}
            </button>
          </div>
        )}
        {notice && <div className="portal-success" role="status">{notice}</div>}
        {error && <div className="portal-error" role="alert">{error}</div>}
      </section>
    </div>
  )
}

export default PatientPortal
