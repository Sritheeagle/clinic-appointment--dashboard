import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'

const weekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const emptyAnalytics = {
  activeSpecialties: 0,
  availableDoctors: 0,
  activeDoctors: 0,
  inactiveDoctors: 0,
  totalDoctors: 0,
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
  const [specialties, setSpecialties] = useState([])
  const [users, setUsers] = useState([])
  const [queueItems, setQueueItems] = useState([])
  const [completedVisits, setCompletedVisits] = useState([])
  const [analytics, setAnalytics] = useState(emptyAnalytics)
  const [specialtyName, setSpecialtyName] = useState('')
  const [specialtyDescription, setSpecialtyDescription] = useState('')
  const [specialtyErrors, setSpecialtyErrors] = useState({})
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
  const [loading, setLoading] = useState(true)

  const activeSpecialties = useMemo(() => specialties.filter((specialty) => specialty.isActive), [specialties])
  const doctors = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.isActive && user.doctorProfile),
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
      setAnalytics(analyticsData)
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
    refresh().catch((requestError) => {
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
  }, [refresh])

  useEffect(() => {
    setStaffForm((current) => ({
      ...current,
      specialtyId: activeSpecialties.some((specialty) => specialty.id === current.specialtyId)
        ? current.specialtyId
        : activeSpecialties[0]?.id || '',
    }))
  }, [activeSpecialties])

  useEffect(() => {
    if (scheduleForm.doctorId || doctors.length === 0) return
    const doctor = doctors[0]
    setScheduleForm((current) => ({
      ...current,
      doctorId: doctor.doctorProfile.id,
      ...scheduleValues(doctor, current.dayOfWeek),
    }))
  }, [doctors, scheduleForm.doctorId])

  async function submitSpecialty(event) {
    event.preventDefault()
    const nextErrors = {}
    if (specialtyName.trim().length < 2) {
      nextErrors.name = 'Enter a specialty name of at least 2 characters.'
    }
    setSpecialtyErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/specialties', {
        method: 'POST',
        body: JSON.stringify({ name: specialtyName.trim(), description: specialtyDescription.trim() || undefined }),
      })
      setSpecialtyName('')
      setSpecialtyDescription('')
      setSpecialtyErrors({})
      setNotice('Specialty added.')
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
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
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function submitUser(event) {
    event.preventDefault()
    const nextErrors = {}
    if (!staffForm.firstName.trim()) nextErrors.firstName = 'First name is required.'
    if (!staffForm.lastName.trim()) nextErrors.lastName = 'Last name is required.'
    if (!emailPattern.test(staffForm.email.trim())) nextErrors.email = 'Enter a valid email address.'

    const trimmedPhone = staffForm.phone.trim()
    if (staffForm.role === 'DOCTOR' && !trimmedPhone) {
      nextErrors.phone = 'Phone is required for doctor accounts.'
    } else if (trimmedPhone && !phonePattern.test(trimmedPhone)) {
      nextErrors.phone = 'Use international format with country code (e.g. +919876543210).'
    }

    if (staffForm.password.length < 12) {
      nextErrors.password = 'Password must be at least 12 characters.'
    }
    if (staffForm.role === 'DOCTOR' && !staffForm.specialtyId) {
      nextErrors.specialtyId = 'Select an active specialty.'
    }

    setStaffErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          ...staffForm,
          firstName: staffForm.firstName.trim(),
          lastName: staffForm.lastName.trim(),
          email: staffForm.email.trim(),
          phone: trimmedPhone || undefined,
          specialtyId: staffForm.role === 'DOCTOR' ? staffForm.specialtyId : undefined,
        }),
      })
      setStaffForm((current) => ({ ...current, email: '', password: '', firstName: '', lastName: '', phone: '' }))
      setStaffErrors({})
      setNotice('Account created. Share the temporary password securely with the new team member.')
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }

  async function saveSchedule(event) {
    event.preventDefault()
    const nextErrors = {}
    if (!scheduleForm.startTime || !scheduleForm.endTime) {
      nextErrors.hours = 'Start and end times are required.'
    } else if (scheduleForm.startTime >= scheduleForm.endTime) {
      nextErrors.hours = 'End time must be after start time.'
    }
    if ((scheduleForm.breakStart && !scheduleForm.breakEnd) || (!scheduleForm.breakStart && scheduleForm.breakEnd)) {
      nextErrors.break = 'Set both break start and break end, or leave both empty.'
    }
    if (scheduleForm.slotDurationMinutes < 5 || scheduleForm.slotDurationMinutes > 120) {
      nextErrors.slotDurationMinutes = 'Slot length must be between 5 and 120 minutes.'
    }
    if (scheduleForm.averageConsultationMinutes < 5 || scheduleForm.averageConsultationMinutes > 240) {
      nextErrors.averageConsultationMinutes = 'Average consultation must be between 5 and 240 minutes.'
    }

    setScheduleErrors(nextErrors)
    if (Object.keys(nextErrors).length > 0) return

    setBusy(true)
    setError('')
    setNotice('')
    try {
      const { doctorId, dayOfWeek, averageConsultationMinutes, ...schedule } = scheduleForm
      await Promise.all([
        api(`/api/admin/doctors/${doctorId}/schedule/${dayOfWeek}`, {
          method: 'PUT',
          body: JSON.stringify({
            ...schedule,
            breakStart: schedule.breakStart || null,
            breakEnd: schedule.breakEnd || null,
          }),
        }),
        api(`/api/admin/doctors/${doctorId}/average-consultation`, {
          method: 'PATCH',
          body: JSON.stringify({ averageConsultationMinutes }),
        }),
      ])
      setScheduleErrors({})
      setNotice('Doctor schedule saved.')
      await refresh()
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
      await refresh()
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
      await refresh()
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
      await refresh()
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
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setDoctorBusyId('')
    }
  }

  const activeQueueStatuses = ['PENDING', 'CONFIRMED', 'IN_QUEUE', 'IN_CONSULTATION']
  const appointmentCount = activeQueueStatuses.reduce(
    (sum, status) => sum + (analytics.appointmentsToday[status] ?? 0),
    0,
  )
  const headingCopy = {
    dashboard: {
      eyebrow: 'ADMINISTRATION',
      title: 'Clinic operations',
      description: 'Manage specialties, team accounts, schedules, and today\'s activity.',
    },
    queue: {
      eyebrow: 'LIVE QUEUE',
      title: 'Today\'s clinic queue',
      description: 'Monitor active appointments and manage patient check-ins across all doctors.',
    },
    team: {
      eyebrow: 'TEAM & SCHEDULES',
      title: 'Doctors, staff & schedules',
      description: 'Onboard practitioners, configure weekly hours, and manage doctor status.',
    },
    settings: {
      eyebrow: 'CLINIC SETTINGS',
      title: 'Departments & configuration',
      description: 'Manage active clinic specialties and view operational defaults.',
    },
  }[view] ?? {
    eyebrow: 'ADMINISTRATION',
    title: 'Clinic operations',
    description: 'Manage specialties, team accounts, schedules, and today\'s activity.',
  }

  const showSpecialties = view === 'dashboard' || view === 'settings'
  const showOnboarding = view === 'dashboard' || view === 'team'
  const showSchedules = view === 'dashboard' || view === 'team'
  const showTeam = view === 'dashboard' || view === 'team'
  const showActiveDoctors = view === 'dashboard' || view === 'queue'
  const showLiveQueue = view === 'queue'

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
              Back to overview
            </button>
          )}
          <button type="button" className="portal-secondary-button" disabled={loading} onClick={() => refresh().catch((requestError) => setError(requestError.message))}>
            {loading ? 'Refreshing…' : 'Refresh data'}
          </button>
        </div>
      </header>

      {error && <div className="portal-error" role="alert">{error}</div>}
      {notice && <div className="portal-success" role="status">{notice}</div>}

      {loading && specialties.length === 0 ? (
        <section className="admin-metrics" role="status" aria-label="Loading clinic metrics">
          <div className="portal-skeleton skeleton-card" aria-hidden="true" />
          <div className="portal-skeleton skeleton-card" aria-hidden="true" />
          <div className="portal-skeleton skeleton-card" aria-hidden="true" />
          <div className="portal-skeleton skeleton-card" aria-hidden="true" />
        </section>
      ) : (
        <section className="admin-metrics">
          <article className="portal-card metric-card"><span>Active specialties</span><strong>{analytics.activeSpecialties}</strong></article>
          <article className="portal-card metric-card"><span>Available doctors</span><strong>{analytics.availableDoctors}</strong></article>
          <article className="portal-card metric-card"><span>Active doctors</span><strong>{analytics.activeDoctors}</strong></article>
          <article className="portal-card metric-card"><span>Inactive doctors</span><strong>{analytics.inactiveDoctors}</strong></article>
          <article className="portal-card metric-card"><span>Appointments today</span><strong>{appointmentCount}</strong></article>
        </section>
      )}

      <div className="admin-grid">
        {showLiveQueue && (
          <section className="portal-card" id="admin-live-queue" style={{ gridColumn: '1 / -1' }}>
            <div className="portal-section-heading">
              <div>
                <h2>Active appointments today</h2>
                <p>{queueItems.length} active appointment{queueItems.length === 1 ? '' : 's'} in today&apos;s queue.</p>
              </div>
            </div>
            {queueItems.length === 0 ? (
              <p className="portal-empty">No active appointments in today&apos;s queue right now.</p>
            ) : (
              <div className="queue-list">
                {queueItems.map((appointment) => (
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
        )}

        {showLiveQueue && completedVisits.length > 0 && (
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

        {showSpecialties && (
        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Specialties</h2><p>Create or deactivate departments.</p></div></div>
          <form className="portal-form" noValidate onSubmit={submitSpecialty}>
            <label>
              Specialty name
              <input
                value={specialtyName}
                onChange={(event) => {
                  setSpecialtyName(event.target.value)
                  if (specialtyErrors.name) setSpecialtyErrors({})
                }}
                maxLength={80}
                placeholder="e.g. Dermatology"
              />
              {specialtyErrors.name && <small className="field-error" role="alert">{specialtyErrors.name}</small>}
            </label>
            <label>
              Description
              <input value={specialtyDescription} onChange={(event) => setSpecialtyDescription(event.target.value)} maxLength={500} placeholder="Optional" />
            </label>
            <button type="submit" className="portal-primary-button" disabled={busy}>Add specialty</button>
          </form>
          <div className="admin-list">
            {loading && specialties.length === 0 ? (
              <>
                <div className="portal-skeleton skeleton-row" aria-hidden="true" />
                <div className="portal-skeleton skeleton-row" aria-hidden="true" />
              </>
            ) : specialties.map((specialty) => (
              <div className="admin-list-row" key={specialty.id}>
                <div><strong>{specialty.name}</strong><span>{specialty.isActive ? 'Active' : 'Inactive'}</span></div>
                <button type="button" className="portal-secondary-button" onClick={() => toggleSpecialty(specialty)}>
                  {specialty.isActive ? 'Deactivate' : 'Activate'}
                </button>
              </div>
            ))}
            {!loading && specialties.length === 0 && <p className="portal-empty">Add the clinic&apos;s first specialty to begin.</p>}
          </div>
        </section>
        )}

        {showOnboarding && (
        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Doctor onboarding</h2><p>Create a doctor account and assign a specialty.</p></div></div>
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
        )}

        {showSchedules && (
        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Doctor schedules</h2><p>Set weekly work hours, breaks, and slot length.</p></div></div>
          {doctors.length === 0 ? <p className="portal-empty">Create an active doctor account before setting schedules.</p> : (
            <form className="portal-form" noValidate onSubmit={saveSchedule}>
              <label>
                Doctor
                <select value={scheduleForm.doctorId} onChange={(event) => {
                  const selectedDoctor = doctors.find((doctor) => doctor.doctorProfile.id === event.target.value)
                  setScheduleErrors({})
                  setScheduleForm({
                    ...scheduleForm,
                    doctorId: event.target.value,
                    ...scheduleValues(selectedDoctor, scheduleForm.dayOfWeek),
                  })
                }}>
                  {doctors.map((doctor) => <option key={doctor.doctorProfile.id} value={doctor.doctorProfile.id}>{doctor.firstName} {doctor.lastName}</option>)}
                </select>
              </label>
              <label>
                Day of week
                <select value={scheduleForm.dayOfWeek} onChange={(event) => {
                  const dayOfWeek = Number(event.target.value)
                  const selectedDoctor = doctors.find((doctor) => doctor.doctorProfile.id === scheduleForm.doctorId)
                  setScheduleErrors({})
                  setScheduleForm({
                    ...scheduleForm,
                    dayOfWeek,
                    ...scheduleValues(selectedDoctor, dayOfWeek),
                  })
                }}>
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
        )}

        {showTeam && (
        <section className="portal-card" id="admin-team">
          <div className="portal-section-heading"><div><h2>Team</h2><p>Manage doctor status, availability, and mapped specialties.</p></div></div>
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
                    {teamMember.doctorProfile && <small>Average visit: {teamMember.doctorProfile.averageConsultationMinutes} minutes</small>}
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
        )}

        {showActiveDoctors && (
        <section className="portal-card" id="admin-doctor-queue">
          <div className="portal-section-heading"><div><h2>Active doctors</h2><p>Specialty and current queue status for today.</p></div></div>
          <div className="admin-list">
            {doctors.map((doctor) => {
              const queue = doctor.doctorProfile.currentQueue
              return (
                <div className="admin-list-row" key={doctor.doctorProfile.id}>
                  <div>
                    <strong>{doctor.firstName} {doctor.lastName}</strong>
                    <span>{doctor.doctorProfile.specialty.name} · {doctor.doctorProfile.isAvailable ? 'Available' : 'Unavailable'}</span>
                    <small>
                      Today&apos;s queue: {queue?.confirmed ?? 0} confirmed · {queue?.inQueue ?? 0} waiting · {queue?.inConsultation ?? 0} in consultation
                    </small>
                  </div>
                </div>
              )
            })}
            {!loading && doctors.length === 0 && <p className="portal-empty">No active doctors are onboarded yet.</p>}
          </div>
        </section>
        )}

        {view === 'settings' && (
          <section className="portal-card">
            <div className="portal-section-heading"><div><h2>Portal settings</h2><p>Quick actions and operational configuration.</p></div></div>
            <div className="admin-list">
              <div className="admin-list-row">
                <div>
                  <strong>Administrator username</strong>
                  <span>Sign in with Admin@svt or admin@clinic.com</span>
                </div>
              </div>
              <div className="admin-list-row">
                <div>
                  <strong>Active clinic departments</strong>
                  <span>{analytics.activeSpecialties} active specialt{analytics.activeSpecialties === 1 ? 'y' : 'ies'}</span>
                </div>
                {onNavigate && (
                  <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/team')}>
                    Manage team
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

export default AdminPortal
