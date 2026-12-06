import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'

function localDateKey(date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function formatTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
}

function PatientPortal({ user, onUserUpdate }) {
  const today = useMemo(() => localDateKey(new Date()), [])
  const [date, setDate] = useState(today)
  const [specialties, setSpecialties] = useState([])
  const [loadingSpecialties, setLoadingSpecialties] = useState(true)
  const [loadingAppointments, setLoadingAppointments] = useState(true)
  const [specialtyId, setSpecialtyId] = useState('')
  const [doctors, setDoctors] = useState([])
  const [appointments, setAppointments] = useState([])
  const [timeZone, setTimeZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [selectedSlot, setSelectedSlot] = useState(null)
  const [loadingSlots, setLoadingSlots] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(Date.now())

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
    if (!specialtyId || !date) {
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
  }, [date, specialtyId])

  useEffect(() => {
    let active = true
    const timer = setInterval(() => {
      if (active) {
        setNow(Date.now())
        refreshAppointments().catch((requestError) => {
          if (active) setError(requestError.message)
        })
      }
    }, 15_000)

    return () => {
      active = false
      clearInterval(timer)
    }
  }, [refreshAppointments])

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
      await refreshAppointments()
      const slots = await api(`/api/slots?specialtyId=${encodeURIComponent(specialtyId)}&date=${encodeURIComponent(date)}`)
      setDoctors(slots.doctors)
      setTimeZone(slots.timeZone)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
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

  return (
    <div className="portal-page min-h-screen" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">PATIENT PORTAL</p>
          <h1>Welcome, {user.firstName}</h1>
          <p>Find a specialist, reserve a time, and follow your live queue.</p>
        </div>
      </header>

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
          <label>
            Appointment date
            <input type="date" min={today} value={date} onChange={(event) => { setSelectedSlot(null); setDate(event.target.value) }} />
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

      <section className="portal-card">
        <div className="portal-section-heading">
          <div>
            <h2>Your appointments</h2>
            <p>Queue information refreshes automatically every 15 seconds.</p>
          </div>
          <label className="consent-setting">
            <input type="checkbox" checked={user.whatsappConsent} onChange={updateConsent} />
            WhatsApp appointment updates
          </label>
        </div>
        {loadingAppointments ? (
          <div className="patient-appointment-list" role="status" aria-label="Loading appointments">
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
          </div>
        ) : appointments.length === 0 ? (
          <p className="portal-empty">You don&apos;t have any appointments yet.</p>
        ) : (
          <div className="patient-appointment-list">
            {appointments.map((appointment) => {
              const waitMinutes = appointment.estimatedStartTime
                ? Math.max(0, Math.ceil((new Date(appointment.estimatedStartTime).getTime() - now) / 60_000))
                : null

              return (
                <article className="patient-appointment" key={appointment.id}>
                  <div className="token-number">#{appointment.tokenNumber}</div>
                  <div className="patient-appointment-main">
                    <strong>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</strong>
                    <span>{new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium' }).format(new Date(appointment.appointmentDate))} · {formatTime(appointment.startTime, timeZone)}</span>
                  </div>
                  <div className="patient-appointment-status">
                    <span className={`status-badge status-${appointment.status.toLowerCase()}`}>{appointment.status.replaceAll('_', ' ')}</span>
                    {waitMinutes !== null && <span>Est. wait: {waitMinutes} min</span>}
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

export default PatientPortal
