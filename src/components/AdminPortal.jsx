import { useCallback, useEffect, useMemo, useState } from 'react'
import { api } from '../api.js'

const weekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const emptyAnalytics = { activeSpecialties: 0, availableDoctors: 0, appointmentsToday: {} }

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

function AdminPortal() {
  const [specialties, setSpecialties] = useState([])
  const [users, setUsers] = useState([])
  const [analytics, setAnalytics] = useState(emptyAnalytics)
  const [specialtyName, setSpecialtyName] = useState('')
  const [specialtyDescription, setSpecialtyDescription] = useState('')
  const [staffForm, setStaffForm] = useState({
    email: '',
    password: '',
    firstName: '',
    lastName: '',
    phone: '',
    role: 'DOCTOR',
    specialtyId: '',
  })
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
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [loading, setLoading] = useState(true)

  const activeSpecialties = useMemo(() => specialties.filter((specialty) => specialty.isActive), [specialties])
  const doctors = useMemo(
    () => users.filter((user) => user.role === 'DOCTOR' && user.isActive && user.doctorProfile),
    [users],
  )
  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const [specialtyData, userData, analyticsData] = await Promise.all([
        api('/api/admin/specialties'),
        api('/api/admin/users'),
        api('/api/admin/analytics'),
      ])
      setSpecialties(specialtyData.specialties)
      setUsers(userData.users)
      setAnalytics(analyticsData)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    refresh().catch((requestError) => setError(requestError.message))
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
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/specialties', {
        method: 'POST',
        body: JSON.stringify({ name: specialtyName, description: specialtyDescription || undefined }),
      })
      setSpecialtyName('')
      setSpecialtyDescription('')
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
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await api('/api/admin/users', {
        method: 'POST',
        body: JSON.stringify({
          ...staffForm,
          phone: staffForm.phone || undefined,
          specialtyId: staffForm.role === 'DOCTOR' ? staffForm.specialtyId : undefined,
        }),
      })
      setStaffForm((current) => ({ ...current, email: '', password: '', firstName: '', lastName: '', phone: '' }))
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
      setNotice('Doctor schedule saved.')
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }

  async function toggleAvailability(doctor) {
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/availability`, {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable: !doctor.doctorProfile.isAvailable }),
      })
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  const appointmentCount = Object.values(analytics.appointmentsToday).reduce((sum, count) => sum + count, 0)

  return (
    <div className="portal-page min-h-screen" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">ADMINISTRATION</p>
          <h1>Clinic operations</h1>
          <p>Manage specialties, team accounts, schedules, and today&apos;s activity.</p>
        </div>
        <button type="button" className="portal-secondary-button" disabled={loading} onClick={() => refresh().catch((requestError) => setError(requestError.message))}>
          {loading ? 'Loading data…' : 'Refresh data'}
        </button>
      </header>

      {error && <div className="portal-error" role="alert">{error}</div>}
      {notice && <div className="portal-success" role="status">{notice}</div>}
      {loading && <p className="portal-muted" role="status">Loading clinic data…</p>}

      <section className="admin-metrics">
        <article className="portal-card metric-card"><span>Active specialties</span><strong>{analytics.activeSpecialties}</strong></article>
        <article className="portal-card metric-card"><span>Available doctors</span><strong>{analytics.availableDoctors}</strong></article>
        <article className="portal-card metric-card"><span>Appointments today</span><strong>{appointmentCount}</strong></article>
      </section>

      <div className="admin-grid">
        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Specialties</h2><p>Create or deactivate departments.</p></div></div>
          <form className="portal-form" onSubmit={submitSpecialty}>
            <label>
              Specialty name
              <input value={specialtyName} onChange={(event) => setSpecialtyName(event.target.value)} required minLength={2} maxLength={80} placeholder="e.g. Dermatology" />
            </label>
            <label>
              Description
              <input value={specialtyDescription} onChange={(event) => setSpecialtyDescription(event.target.value)} maxLength={500} placeholder="Optional" />
            </label>
            <button type="submit" className="portal-primary-button" disabled={busy}>Add specialty</button>
          </form>
          <div className="admin-list">
            {specialties.map((specialty) => (
              <div className="admin-list-row" key={specialty.id}>
                <div><strong>{specialty.name}</strong><span>{specialty.isActive ? 'Active' : 'Inactive'}</span></div>
                <button type="button" className="portal-secondary-button" onClick={() => toggleSpecialty(specialty)}>
                  {specialty.isActive ? 'Deactivate' : 'Activate'}
                </button>
              </div>
            ))}
            {specialties.length === 0 && <p className="portal-empty">Add the clinic&apos;s first specialty to begin.</p>}
          </div>
        </section>

        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Doctor onboarding</h2><p>Create a doctor account and assign a specialty.</p></div></div>
          <form className="portal-form" onSubmit={submitUser}>
            <div className="portal-form-pair">
              <label>First name<input value={staffForm.firstName} onChange={(event) => setStaffForm({ ...staffForm, firstName: event.target.value })} required maxLength={80} /></label>
              <label>Last name<input value={staffForm.lastName} onChange={(event) => setStaffForm({ ...staffForm, lastName: event.target.value })} required maxLength={80} /></label>
            </div>
            <label>Email<input type="email" value={staffForm.email} onChange={(event) => setStaffForm({ ...staffForm, email: event.target.value })} required maxLength={254} /></label>
            <label>
              Phone
              <input
                type="tel"
                value={staffForm.phone}
                onChange={(event) => setStaffForm({ ...staffForm, phone: event.target.value })}
                required={staffForm.role === 'DOCTOR'}
                pattern="[+][1-9][0-9]{7,14}"
                maxLength={16}
                placeholder="+919876543210"
              />
              <small>Use international format with country code.</small>
            </label>
            <label>Temporary password<input type="password" value={staffForm.password} onChange={(event) => setStaffForm({ ...staffForm, password: event.target.value })} required minLength={12} maxLength={128} autoComplete="new-password" /></label>
            <label>
              Role
              <select value={staffForm.role} onChange={(event) => setStaffForm({ ...staffForm, role: event.target.value })}>
                <option value="DOCTOR">Doctor</option>
                <option value="STAFF">Staff</option>
              </select>
            </label>
            {staffForm.role === 'DOCTOR' && (
              <label>
                Specialty
                <select value={staffForm.specialtyId} onChange={(event) => setStaffForm({ ...staffForm, specialtyId: event.target.value })} required>
                  <option value="">Select a specialty</option>
                  {activeSpecialties.map((specialty) => <option value={specialty.id} key={specialty.id}>{specialty.name}</option>)}
                </select>
              </label>
            )}
            <button type="submit" className="portal-primary-button" disabled={busy || (staffForm.role === 'DOCTOR' && activeSpecialties.length === 0)}>
              {staffForm.role === 'DOCTOR' ? 'Create doctor account' : 'Create staff account'}
            </button>
          </form>
        </section>

        <section className="portal-card">
          <div className="portal-section-heading"><div><h2>Doctor schedules</h2><p>Set weekly work hours, breaks, and slot length.</p></div></div>
          {doctors.length === 0 ? <p className="portal-empty">Create a doctor account before setting schedules.</p> : (
            <form className="portal-form" onSubmit={saveSchedule}>
              <label>
                Doctor
                <select value={scheduleForm.doctorId} onChange={(event) => {
                  const selectedDoctor = doctors.find((doctor) => doctor.doctorProfile.id === event.target.value)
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
                <label>Start time<input type="time" value={scheduleForm.startTime} onChange={(event) => setScheduleForm({ ...scheduleForm, startTime: event.target.value })} required /></label>
                <label>End time<input type="time" value={scheduleForm.endTime} onChange={(event) => setScheduleForm({ ...scheduleForm, endTime: event.target.value })} required /></label>
              </div>
              <div className="portal-form-pair">
                <label>Break starts<input type="time" value={scheduleForm.breakStart} onChange={(event) => setScheduleForm({ ...scheduleForm, breakStart: event.target.value })} /></label>
                <label>Break ends<input type="time" value={scheduleForm.breakEnd} onChange={(event) => setScheduleForm({ ...scheduleForm, breakEnd: event.target.value })} /></label>
              </div>
              <label>Slot length (minutes)<input type="number" min="5" max="120" step="5" value={scheduleForm.slotDurationMinutes} onChange={(event) => setScheduleForm({ ...scheduleForm, slotDurationMinutes: Number(event.target.value) })} required /></label>
              <label>Average consultation (minutes)<input type="number" min="5" max="240" value={scheduleForm.averageConsultationMinutes} onChange={(event) => setScheduleForm({ ...scheduleForm, averageConsultationMinutes: Number(event.target.value) })} required /></label>
              <button type="submit" className="portal-primary-button" disabled={busy}>Save schedule</button>
            </form>
          )}
        </section>

        <section className="portal-card" id="admin-team">
          <div className="portal-section-heading"><div><h2>Team</h2><p>Doctor availability and mapped specialties.</p></div></div>
          <div className="admin-list">
            {users.map((teamMember) => (
              <div className="admin-list-row" key={teamMember.id}>
                <div>
                  <strong>{teamMember.firstName} {teamMember.lastName}</strong>
                  <span>{teamMember.role}{teamMember.doctorProfile ? ` · ${teamMember.doctorProfile.specialty.name}` : ''}</span>
                  {teamMember.doctorProfile && <small>Average visit: {teamMember.doctorProfile.averageConsultationMinutes} minutes</small>}
                  {teamMember.doctorProfile?.schedules.map((schedule) => (
                    <small key={schedule.id}>{weekDays[schedule.dayOfWeek]} {new Date(schedule.startTime).toISOString().slice(11, 16)}–{new Date(schedule.endTime).toISOString().slice(11, 16)}</small>
                  ))}
                </div>
                {teamMember.doctorProfile && (
                  <button type="button" className="portal-secondary-button" onClick={() => toggleAvailability(teamMember)}>
                    {teamMember.doctorProfile.isAvailable ? 'Set unavailable' : 'Set available'}
                  </button>
                )}
              </div>
            ))}
            {users.length === 0 && <p className="portal-empty">No team accounts created yet.</p>}
          </div>
        </section>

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
            {doctors.length === 0 && <p className="portal-empty">No active doctors are onboarded yet.</p>}
          </div>
        </section>
      </div>
    </div>
  )
}

export default AdminPortal
