import { useCallback, useEffect, useState } from 'react'
import { api, getCachedApi } from '../api.js'

const refreshIntervalMs = 5_000
const emptyRecord = {
  symptoms: '',
  diagnosis: '',
  prescriptions: '',
  notes: '',
  followUpDate: '',
}

function formatTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
}

function QueuePortal({ user, view = 'dashboard', onNavigate }) {
  const [queue, setQueue] = useState(() => getCachedApi('/api/queue/today', 15_000)?.queue ?? [])
  const [completedVisits, setCompletedVisits] = useState(() => getCachedApi('/api/queue/today', 15_000)?.completedVisits ?? [])
  const [upcomingQueue, setUpcomingQueue] = useState(() => getCachedApi('/api/queue/today', 15_000)?.upcomingQueue ?? [])
  const [doctor, setDoctor] = useState(() => (user.role === 'DOCTOR' ? getCachedApi('/api/doctors/me', 30_000)?.doctor ?? null : null))
  const [loading, setLoading] = useState(() => !getCachedApi('/api/queue/today', 15_000))
  const [queueFilter, setQueueFilter] = useState('all')
  const [timeZone, setTimeZone] = useState(() => getCachedApi('/api/queue/today', 15_000)?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [refreshedAt, setRefreshedAt] = useState(() => getCachedApi('/api/queue/today', 15_000)?.refreshedAt ?? '')
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [historyByPatientId, setHistoryByPatientId] = useState({})
  const [historyOpenPatientId, setHistoryOpenPatientId] = useState('')
  const [historyLoadingId, setHistoryLoadingId] = useState('')
  const [recordAppointment, setRecordAppointment] = useState(null)
  const [recordForm, setRecordForm] = useState(emptyRecord)
  const [recordBusy, setRecordBusy] = useState(false)
  const [returningPatientAlert, setReturningPatientAlert] = useState('')

  const refresh = useCallback(async () => {
    const data = await api('/api/queue/today')
    setQueue(data.queue)
    setCompletedVisits(data.completedVisits ?? [])
    setUpcomingQueue(data.upcomingQueue ?? [])
    setRefreshedAt(data.refreshedAt)
    setTimeZone(data.timeZone)
  }, [])

  useEffect(() => {
    let active = true
    let timer

    const initialRequests = [refresh()]
    if (user.role === 'DOCTOR') {
      initialRequests.push(
        api('/api/doctors/me').then((data) => {
          if (active) setDoctor(data.doctor)
        }),
      )
    }

    Promise.all(initialRequests)
      .catch((requestError) => {
        if (active) setError(requestError.message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    const pollQueue = async () => {
      if (active && document.visibilityState === 'visible') {
        try {
          await refresh()
        } catch (requestError) {
          if (active) setError(requestError.message)
        }
      }

      if (active) timer = setTimeout(pollQueue, refreshIntervalMs)
    }

    const onVisibilityChange = () => {
      if (active && document.visibilityState === 'visible') {
        refresh().catch(() => undefined)
      }
    }

    timer = setTimeout(pollQueue, refreshIntervalMs)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [refresh, user.role])

  async function changeStatus(appointment, status) {
    setBusyId(appointment.id)
    setError('')
    try {
      await api(`/api/appointments/${appointment.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      })
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function changeAvailability(event) {
    const isAvailable = event.target.checked
    try {
      const data = await api('/api/doctors/me/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable }),
      })
      setDoctor((current) => ({ ...current, ...data.doctor }))
    } catch (requestError) {
      setError(requestError.message)
      event.target.checked = !isAvailable
    }
  }

  async function toggleHistory(appointment) {
    const patientId = appointment.patient.id

    if (historyOpenPatientId === patientId) {
      setHistoryOpenPatientId('')
      return
    }

    setHistoryOpenPatientId(patientId)
    if (Object.hasOwn(historyByPatientId, patientId)) return

    setHistoryLoadingId(patientId)
    setError('')
    try {
      const data = await api(`/api/doctor/patient-history/${patientId}`)
      setHistoryByPatientId((current) => ({ ...current, [patientId]: data.records }))
    } catch (requestError) {
      setError(requestError.message)
      setHistoryOpenPatientId('')
    } finally {
      setHistoryLoadingId('')
    }
  }

  async function saveVisitRecord(event) {
    event.preventDefault()
    if (!recordAppointment) return

    setRecordBusy(true)
    setError('')
    try {
      const isEdit = recordAppointment.status === 'COMPLETED'
      const result = await api(
        isEdit ? `/api/doctor/records/${recordAppointment.id}` : '/api/doctor/records',
        {
          method: isEdit ? 'PUT' : 'POST',
          body: JSON.stringify({
            appointmentId: recordAppointment.id,
            ...recordForm,
            followUpDate: recordForm.followUpDate || null,
          }),
        },
      )
      setHistoryByPatientId((current) => {
        const updated = { ...current }
        delete updated[recordAppointment.patient.id]
        return updated
      })
      setRecordAppointment(null)
      setRecordForm(emptyRecord)
      setReturningPatientAlert(
        result.returningPatient
          ? 'Returning patient: a visit was recorded within the last 7 days.'
          : '',
      )
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setRecordBusy(false)
    }
  }

  const filteredQueue = queueFilter === 'all'
    ? queue
    : queue.filter((appointment) => appointment.status === queueFilter)
  const inConsultationCount = queue.filter((appointment) => appointment.status === 'IN_CONSULTATION').length

  if (view === 'settings') {
    const weekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    return (
      <div className="portal-page min-h-screen" id="settings">
        <header className="portal-heading">
          <div>
            <p className="eyebrow">{user.role === 'DOCTOR' ? 'DOCTOR SETTINGS' : 'STAFF SETTINGS'}</p>
            <h1>Workspace settings</h1>
            <p>Manage availability, inspect credentials, view OP hours, and export records.</p>
          </div>
          <div className="queue-heading-actions">
            {onNavigate && (
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => onNavigate(user.role === 'DOCTOR' ? '/doctor/dashboard' : '/appointments')}
              >
                Back to dashboard
              </button>
            )}
            {user.role === 'DOCTOR' && (
              <a className="portal-secondary-button" href="/api/doctor/export">Export records (CSV)</a>
            )}
          </div>
        </header>

        {error && <div className="portal-error" role="alert">{error}</div>}

        <div className="admin-grid">
          <section className="portal-card">
            <div className="portal-section-heading">
              <div>
                <h2>Account &amp; availability</h2>
                <p>{doctor ? `${doctor.specialty.name} · ${doctor.isAvailable ? 'Available for OPs' : 'Unavailable'}` : user.email}</p>
              </div>
              {doctor && (
                <label className="availability-toggle" htmlFor="doctor-settings-available">
                  <input id="doctor-settings-available" name="doctorAvailable" type="checkbox" checked={doctor.isAvailable} onChange={changeAvailability} />
                  Available for appointments
                </label>
              )}
            </div>
            <div className="admin-list">
              <div className="admin-list-row">
                <div>
                  <strong>Practitioner</strong>
                  <span>{user.firstName} {user.lastName}</span>
                </div>
              </div>
              <div className="admin-list-row">
                <div>
                  <strong>Login email</strong>
                  <span>{user.email}</span>
                  <small>Need a password reset? Use &ldquo;Forgot password?&rdquo; on the Doctor Login screen to alert the admin.</small>
                </div>
              </div>
            </div>
          </section>

          <section className="portal-card">
            <div className="portal-section-heading">
              <div>
                <h2>Assigned OP hours</h2>
                <p>Weekly clinic consultation windows set by administration.</p>
              </div>
            </div>
            {doctor && (
              <div className="admin-list">
                {doctor.schedules.length === 0 ? (
                  <p className="portal-empty">No weekly schedule configured yet. Contact your clinic administrator.</p>
                ) : doctor.schedules.map((schedule) => (
                  <div className="admin-list-row" key={schedule.dayOfWeek}>
                    <div>
                      <strong>{weekDays[schedule.dayOfWeek]}</strong>
                      <span>
                        {new Date(schedule.startTime).toISOString().slice(11, 16)}–{new Date(schedule.endTime).toISOString().slice(11, 16)}
                        {' · '}Slot: {schedule.slotDurationMinutes} min
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    )
  }

  return (
    <div className="portal-page min-h-screen" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">{user.role === 'DOCTOR' ? 'DOCTOR PORTAL' : 'STAFF PORTAL'}</p>
          <h1>{view === 'queue' ? 'Active patient queue' : 'Doctor dashboard'}</h1>
          <p>Queue updates refresh every 5 seconds. Status changes are saved immediately.</p>
        </div>
        <div className="queue-heading-actions">
          {user.role === 'DOCTOR' && (
            <a className="portal-secondary-button" href="/api/doctor/export">Export CSV</a>
          )}
          {doctor && (
            <label className="availability-toggle" htmlFor="doctor-dashboard-available">
              <input id="doctor-dashboard-available" name="doctorAvailable" type="checkbox" checked={doctor.isAvailable} onChange={changeAvailability} />
              Available for appointments
            </label>
          )}
        </div>
      </header>

      {error && <div className="portal-error" role="alert">{error}</div>}
      {returningPatientAlert && (
        <div className="portal-success" role="status">{returningPatientAlert}</div>
      )}

      <section className="doctor-kpis" aria-label="Doctor today summary">
        <article className="portal-card metric-card">
          <span>Active OP Queue</span>
          <strong>{queue.length + upcomingQueue.length}</strong>
          <small>
            {upcomingQueue.length > 0
              ? `${queue.length} today · ${upcomingQueue.length} upcoming`
              : 'Waiting & confirmed'}
          </small>
        </article>
        <article className="portal-card metric-card">
          <span>In Consultation</span>
          <strong>{inConsultationCount}</strong>
          <small>Active visits now</small>
        </article>
        <article className="portal-card metric-card metric-card-primary">
          <span>Patients Seen Today</span>
          <strong>{completedVisits.length}</strong>
          <small>Completed consultations</small>
        </article>
      </section>

      <section className="portal-card" id="appointments">
        <div className="portal-section-heading">
          <div>
            <h2>Today&apos;s OP queue</h2>
            <p>{filteredQueue.length} active appointment{filteredQueue.length === 1 ? '' : 's'} · Updated {refreshedAt ? formatTime(refreshedAt, timeZone) : '—'}</p>
          </div>
          <div className="queue-heading-actions">
            <div className="history-filter-tabs" role="group" aria-label="Filter queue status">
              {[
                { id: 'all', label: 'All' },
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
            <button type="button" className="portal-secondary-button" onClick={() => refresh().catch((requestError) => setError(requestError.message))}>
              Refresh
            </button>
          </div>
        </div>
        {loading ? (
          <div className="queue-list" role="status" aria-label="Loading queue">
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
          </div>
        ) : filteredQueue.length === 0 ? (
          <p className="portal-empty">There are no active appointments in today&apos;s queue.</p>
        ) : (
          <div className="queue-list">
            {filteredQueue.map((appointment) => {
              const status = appointment.status
              const canApprove = status === 'PENDING' && ['STAFF', 'ADMIN'].includes(user.role)
              const canCancelPending = status === 'PENDING' && ['STAFF', 'ADMIN'].includes(user.role)
              const canCheckIn = status === 'CONFIRMED'
              const canStart = status === 'IN_QUEUE' && user.role === 'DOCTOR'
              const canComplete = status === 'IN_CONSULTATION' && user.role === 'DOCTOR'
              const canNoShow = ['CONFIRMED', 'IN_QUEUE'].includes(status)
              const name = `${appointment.patient.firstName} ${appointment.patient.lastName}`
              const patientHistory = historyByPatientId[appointment.patient.id]

              return (
                <article className="queue-row" key={appointment.id}>
                  <div className="token-number">#{appointment.tokenNumber}</div>
                  <div className="queue-patient">
                    <strong>{name}{appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}</strong>
                    <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                    {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                  </div>
                  <div className="queue-time">
                    <strong>{formatTime(appointment.startTime, timeZone)}</strong>
                    {!['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(status) && (
                      <span>{appointment.waitMinutes === null ? 'Scheduled' : `${appointment.waitMinutes} min estimated wait`}</span>
                    )}
                  </div>
                  <span className={`status-badge status-${status.toLowerCase()}`}>{status.replaceAll('_', ' ')}</span>
                  <div className="queue-actions">
                    {user.role === 'DOCTOR' && (
                      <button
                        type="button"
                        className="portal-secondary-button"
                        aria-expanded={historyOpenPatientId === appointment.patient.id}
                        disabled={historyLoadingId === appointment.patient.id}
                        onClick={() => toggleHistory(appointment)}
                      >
                        {historyLoadingId === appointment.patient.id
                          ? 'Loading…'
                          : historyOpenPatientId === appointment.patient.id ? 'Hide history' : 'View history'}
                      </button>
                    )}
                    {canApprove && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'CONFIRMED')}>Approve</button>}
                    {canCancelPending && <button type="button" className="portal-danger-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'CANCELLED')}>Cancel</button>}
                    {canCheckIn && <button type="button" className="portal-secondary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'IN_QUEUE')}>Check in</button>}
                    {canStart && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'IN_CONSULTATION')}>Start visit</button>}
                    {canComplete && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => { setError(''); setRecordForm(emptyRecord); setRecordAppointment(appointment) }}>Record &amp; complete</button>}
                    {canNoShow && <button type="button" className="portal-danger-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'NO_SHOW')}>No-show</button>}
                  </div>
                  {historyOpenPatientId === appointment.patient.id && (
                    <div className="queue-row-details">
                      <h3>Medical history</h3>
                      {patientHistory?.length ? patientHistory.map((record) => (
                        <article className="history-record" key={record.id}>
                          <strong>{formatDate(record.appointment.appointmentDate)} · {record.diagnosis}</strong>
                          <span>Symptoms: {record.symptoms}</span>
                          <span>Prescriptions: {record.prescriptions || 'None recorded'}</span>
                          {record.notes && <span>Notes: {record.notes}</span>}
                          <span>Follow-up: {record.followUpDate ? formatDate(record.followUpDate) : 'Not scheduled'}</span>
                          <small>Dr. {record.doctor.user.firstName} {record.doctor.user.lastName}</small>
                        </article>
                      )) : (
                        <p className="portal-empty">
                          {historyLoadingId === appointment.patient.id ? 'Loading records…' : 'No previous visit records.'}
                        </p>
                      )}
                    </div>
                  )}
                  {recordAppointment?.id === appointment.id && (
                    <form className="visit-record-form" onSubmit={saveVisitRecord}>
                      <div>
                        <h3>Visit record for {name}</h3>
                        <p>
                          {recordAppointment.status === 'COMPLETED'
                            ? 'Update symptoms, medications, and treatment notes. Changes sync to patient and admin views.'
                            : 'Saving this record will complete the appointment.'}
                        </p>
                      </div>
                      <label htmlFor={`visit-symptoms-${appointment.id}`}>
                        Symptoms
                        <textarea id={`visit-symptoms-${appointment.id}`} name="symptoms" required maxLength={4000} value={recordForm.symptoms} onChange={(event) => setRecordForm((current) => ({ ...current, symptoms: event.target.value }))} />
                      </label>
                      <label htmlFor={`visit-diagnosis-${appointment.id}`}>
                        Diagnosis
                        <textarea id={`visit-diagnosis-${appointment.id}`} name="diagnosis" required maxLength={4000} value={recordForm.diagnosis} onChange={(event) => setRecordForm((current) => ({ ...current, diagnosis: event.target.value }))} />
                      </label>
                      <label htmlFor={`visit-prescriptions-${appointment.id}`}>
                        Medications / prescriptions
                        <textarea id={`visit-prescriptions-${appointment.id}`} name="prescriptions" maxLength={4000} value={recordForm.prescriptions} onChange={(event) => setRecordForm((current) => ({ ...current, prescriptions: event.target.value }))} />
                      </label>
                      <label htmlFor={`visit-notes-${appointment.id}`}>
                        Treatment notes
                        <textarea id={`visit-notes-${appointment.id}`} name="notes" maxLength={4000} value={recordForm.notes} onChange={(event) => setRecordForm((current) => ({ ...current, notes: event.target.value }))} />
                      </label>
                      <label htmlFor={`visit-followup-${appointment.id}`}>
                        Follow-up date
                        <input id={`visit-followup-${appointment.id}`} name="followUpDate" type="date" value={recordForm.followUpDate} onChange={(event) => setRecordForm((current) => ({ ...current, followUpDate: event.target.value }))} />
                      </label>
                      <div className="visit-record-actions">
                        <button type="button" className="portal-secondary-button" disabled={recordBusy} onClick={() => setRecordAppointment(null)}>Cancel</button>
                        <button type="submit" className="portal-primary-button" disabled={recordBusy}>
                          {recordBusy ? 'Saving…' : recordAppointment.status === 'COMPLETED' ? 'Update visit notes' : 'Save record & complete'}
                        </button>
                      </div>
                    </form>
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>

      {upcomingQueue.length > 0 && (
        <section className="portal-card" id="upcoming-appointments">
          <div className="portal-section-heading">
            <div>
              <h2>Upcoming OP bookings</h2>
              <p>{upcomingQueue.length} confirmed or pending appointment{upcomingQueue.length === 1 ? '' : 's'} scheduled for upcoming days.</p>
            </div>
          </div>
          <div className="queue-list">
            {upcomingQueue.map((appointment) => {
              const name = `${appointment.patient.firstName} ${appointment.patient.lastName}`
              return (
                <article className="queue-row" key={appointment.id}>
                  <div className="token-number">#{appointment.tokenNumber}</div>
                  <div className="queue-patient">
                    <strong>{name}{appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}</strong>
                    <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                    {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                  </div>
                  <div className="queue-time">
                    <strong>{formatDate(appointment.appointmentDate)} · {formatTime(appointment.startTime, timeZone)}</strong>
                    <span>Scheduled</span>
                  </div>
                  <span className={`status-badge status-${appointment.status.toLowerCase()}`}>{appointment.status.replaceAll('_', ' ')}</span>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {completedVisits.length > 0 && (
        <section className="portal-card">
          <div className="portal-section-heading">
            <div>
              <h2>Completed visits today</h2>
              <p>Review or update post-consultation symptoms, medications, and treatment notes.</p>
            </div>
          </div>
          <div className="queue-list">
            {completedVisits.map((visit) => {
              const name = `${visit.patient.firstName} ${visit.patient.lastName}`
              const existingRecord = visit.medicalHistory

              return (
                <article className="queue-row" key={visit.id}>
                  <div className="token-number">#{visit.tokenNumber}</div>
                  <div className="queue-patient">
                    <strong>{name}{visit.patientAge ? ` · Age ${visit.patientAge}` : ''}</strong>
                    <span>{visit.specialty.name} · {formatTime(visit.startTime, timeZone)}</span>
                    {visit.healthIssue && <small>Reported issue: {visit.healthIssue}</small>}
                  </div>
                  <span className="status-badge status-completed">COMPLETED</span>
                  <div className="queue-actions">
                    {user.role === 'DOCTOR' && (
                      <button
                        type="button"
                        className="portal-secondary-button"
                        onClick={() => {
                          setError('')
                          setRecordAppointment(visit)
                          setRecordForm({
                            symptoms: existingRecord?.symptoms ?? visit.healthIssue ?? '',
                            diagnosis: existingRecord?.diagnosis ?? '',
                            prescriptions: existingRecord?.prescriptions ?? '',
                            notes: existingRecord?.notes ?? '',
                            followUpDate: existingRecord?.followUpDate
                              ? new Date(existingRecord.followUpDate).toISOString().slice(0, 10)
                              : '',
                          })
                        }}
                      >
                        {existingRecord ? 'Update visit notes' : 'Add visit notes'}
                      </button>
                    )}
                  </div>
                  {existingRecord && (
                    <div className="queue-row-details">
                      <article className="history-record">
                        <strong>{existingRecord.diagnosis}</strong>
                        <span>Symptoms: {existingRecord.symptoms}</span>
                        <span>Medications: {existingRecord.prescriptions || 'None recorded'}</span>
                        {existingRecord.notes && <span>Treatment notes: {existingRecord.notes}</span>}
                        <span>Follow-up: {existingRecord.followUpDate ? formatDate(existingRecord.followUpDate) : 'Not scheduled'}</span>
                      </article>
                    </div>
                  )}
                  {recordAppointment?.id === visit.id && (
                    <form className="visit-record-form" onSubmit={saveVisitRecord}>
                      <div>
                        <h3>Update visit notes for {name}</h3>
                        <p>Updates sync immediately to the patient history and clinic admin views.</p>
                      </div>
                      <label htmlFor={`completed-symptoms-${visit.id}`}>
                        Symptoms
                        <textarea id={`completed-symptoms-${visit.id}`} name="symptoms" required maxLength={4000} value={recordForm.symptoms} onChange={(event) => setRecordForm((current) => ({ ...current, symptoms: event.target.value }))} />
                      </label>
                      <label htmlFor={`completed-diagnosis-${visit.id}`}>
                        Diagnosis
                        <textarea id={`completed-diagnosis-${visit.id}`} name="diagnosis" required maxLength={4000} value={recordForm.diagnosis} onChange={(event) => setRecordForm((current) => ({ ...current, diagnosis: event.target.value }))} />
                      </label>
                      <label htmlFor={`completed-prescriptions-${visit.id}`}>
                        Medications / prescriptions
                        <textarea id={`completed-prescriptions-${visit.id}`} name="prescriptions" maxLength={4000} value={recordForm.prescriptions} onChange={(event) => setRecordForm((current) => ({ ...current, prescriptions: event.target.value }))} />
                      </label>
                      <label htmlFor={`completed-notes-${visit.id}`}>
                        Treatment notes
                        <textarea id={`completed-notes-${visit.id}`} name="notes" maxLength={4000} value={recordForm.notes} onChange={(event) => setRecordForm((current) => ({ ...current, notes: event.target.value }))} />
                      </label>
                      <label htmlFor={`completed-followup-${visit.id}`}>
                        Follow-up date
                        <input id={`completed-followup-${visit.id}`} name="followUpDate" type="date" value={recordForm.followUpDate} onChange={(event) => setRecordForm((current) => ({ ...current, followUpDate: event.target.value }))} />
                      </label>
                      <div className="visit-record-actions">
                        <button type="button" className="portal-secondary-button" disabled={recordBusy} onClick={() => setRecordAppointment(null)}>Cancel</button>
                        <button type="submit" className="portal-primary-button" disabled={recordBusy}>
                          {recordBusy ? 'Saving…' : 'Update visit notes'}
                        </button>
                      </div>
                    </form>
                  )}
                </article>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )
}

export default QueuePortal
