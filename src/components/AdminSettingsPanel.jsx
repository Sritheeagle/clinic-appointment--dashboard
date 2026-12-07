import { useCallback, useEffect, useState } from 'react'
import { api, getCachedApi } from '../api.js'

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const phonePattern = /^\+[1-9]\d{7,14}$/

function formatDateTime(value) {
  if (!value) return 'Never'
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value))
}

function AdminSettingsPanel({
  users,
  specialties,
  loading,
  busy,
  onRefresh,
  onCreateSpecialty,
  onToggleSpecialty,
  onDemoCleanup,
  onError,
  onNotice,
  onNavigate,
}) {
  const [resetRequests, setResetRequests] = useState(
    () => getCachedApi('/api/admin/password-reset-requests', 15_000)?.requests ?? [],
  )
  const [activeResetDoctorId, setActiveResetDoctorId] = useState('')
  const [resetPasswordValue, setResetPasswordValue] = useState('')
  const [editingCredentialId, setEditingCredentialId] = useState('')
  const [credentialForm, setCredentialForm] = useState({ email: '', username: '', phone: '' })
  const [actionBusyId, setActionBusyId] = useState('')
  const [specialtyName, setSpecialtyName] = useState('')
  const [specialtyDescription, setSpecialtyDescription] = useState('')
  const [specialtyErrors, setSpecialtyErrors] = useState({})

  const loadResetRequests = useCallback(async ({ force = false } = {}) => {
    try {
      const data = await api('/api/admin/password-reset-requests', force ? { force: true } : { cacheTtlMs: 10_000 })
      setResetRequests(data.requests ?? [])
    } catch (requestError) {
      onError(requestError.message)
    }
  }, [onError])

  useEffect(() => {
    void loadResetRequests()
  }, [loadResetRequests])

  const doctorAccounts = users.filter((member) => member.role === 'DOCTOR' && member.doctorProfile)
  const openRequests = resetRequests.filter((request) => request.status === 'OPEN')

  function startCredentialEdit(doctor) {
    onError('')
    onNotice('')
    setActiveResetDoctorId('')
    setEditingCredentialId(doctor.doctorProfile.id)
    setCredentialForm({
      email: doctor.email ?? '',
      username: doctor.username ?? '',
      phone: doctor.phone ?? '',
    })
  }

  function startPasswordReset(doctorId) {
    onError('')
    onNotice('')
    setEditingCredentialId('')
    setActiveResetDoctorId(doctorId)
    setResetPasswordValue('')
  }

  async function saveCredentials(event, doctor) {
    event.preventDefault()
    onError('')
    onNotice('')
    const trimmedEmail = credentialForm.email.trim().toLowerCase()
    const trimmedUsername = credentialForm.username.trim().toLowerCase()
    const trimmedPhone = credentialForm.phone.trim()

    if (!emailPattern.test(trimmedEmail)) {
      onError('Enter a valid email address for the doctor account.')
      return
    }
    if (trimmedUsername && trimmedUsername.length < 3) {
      onError('Username must be at least 3 characters.')
      return
    }
    if (trimmedPhone && !phonePattern.test(trimmedPhone)) {
      onError('Phone must use international format with country code (e.g. +919876543210).')
      return
    }

    setActionBusyId(doctor.doctorProfile.id)
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/credentials`, {
        method: 'PATCH',
        body: JSON.stringify({
          email: trimmedEmail,
          username: trimmedUsername || null,
          phone: trimmedPhone || null,
        }),
      })
      setEditingCredentialId('')
      onNotice(`Credentials updated for Dr. ${doctor.firstName} ${doctor.lastName}.`)
      await Promise.all([onRefresh(), loadResetRequests({ force: true })])
    } catch (requestError) {
      onError(requestError.message)
    } finally {
      setActionBusyId('')
    }
  }

  async function submitPasswordReset(event, doctor) {
    event.preventDefault()
    onError('')
    onNotice('')

    if (resetPasswordValue.length < 12) {
      onError('New password must be at least 12 characters.')
      return
    }

    setActionBusyId(doctor.doctorProfile.id)
    try {
      await api(`/api/admin/doctors/${doctor.doctorProfile.id}/password`, {
        method: 'PATCH',
        body: JSON.stringify({ password: resetPasswordValue }),
      })
      setActiveResetDoctorId('')
      setResetPasswordValue('')
      onNotice(`Password reset saved for Dr. ${doctor.firstName} ${doctor.lastName}. Open recovery alerts were resolved.`)
      await Promise.all([onRefresh(), loadResetRequests({ force: true })])
    } catch (requestError) {
      onError(requestError.message)
    } finally {
      setActionBusyId('')
    }
  }

  async function dismissResetRequest(requestId) {
    onError('')
    onNotice('')
    setActionBusyId(requestId)
    try {
      await api(`/api/admin/password-reset-requests/${requestId}/dismiss`, {
        method: 'PATCH',
      })
      onNotice('Password recovery request dismissed.')
      await Promise.all([onRefresh(), loadResetRequests({ force: true })])
    } catch (requestError) {
      onError(requestError.message)
    } finally {
      setActionBusyId('')
    }
  }

  async function handleSpecialtySubmit(event) {
    event.preventDefault()
    const trimmedName = specialtyName.trim()
    if (trimmedName.length < 2) {
      setSpecialtyErrors({ name: 'Enter a specialty name (at least 2 characters).' })
      return
    }
    setSpecialtyErrors({})
    const created = await onCreateSpecialty({
      name: trimmedName,
      description: specialtyDescription.trim() || undefined,
    })
    if (created) {
      setSpecialtyName('')
      setSpecialtyDescription('')
    }
  }

  return (
    <div className="admin-grid">
      <section className="portal-card" id="admin-recovery-requests" style={{ gridColumn: '1 / -1' }}>
        <div className="portal-section-heading">
          <div>
            <h2>Password recovery alerts</h2>
            <p>
              {openRequests.length > 0
                ? `${openRequests.length} practitioner recovery request${openRequests.length === 1 ? '' : 's'} waiting for admin reset.`
                : 'No open password recovery requests right now.'}
            </p>
          </div>
        </div>
        {openRequests.length > 0 ? (
          <div className="admin-list">
            {openRequests.map((request) => {
              const targetDoctor = doctorAccounts.find((doctor) => doctor.id === request.user.id)
              return (
                <div className="admin-list-row" key={request.id}>
                  <div>
                    <strong>
                      {request.user.firstName} {request.user.lastName}
                      {' '}
                      <span className="status-badge status-pending">RECOVERY OPEN</span>
                    </strong>
                    <span>
                      Identifier: {request.requestedIdentifier}
                      {request.user.doctorProfile?.specialty?.name ? ` · ${request.user.doctorProfile.specialty.name}` : ''}
                    </span>
                    <small>
                      Requested: {formatDateTime(request.createdAt)}
                      {request.note ? ` · Note: "${request.note}"` : ''}
                    </small>
                  </div>
                  <div className="admin-row-actions">
                    {targetDoctor && (
                      <button
                        type="button"
                        className="portal-primary-button"
                        disabled={actionBusyId === request.id || actionBusyId === targetDoctor.doctorProfile.id}
                        onClick={() => startPasswordReset(targetDoctor.doctorProfile.id)}
                      >
                        Reset password
                      </button>
                    )}
                    <button
                      type="button"
                      className="portal-secondary-button"
                      disabled={actionBusyId === request.id}
                      onClick={() => dismissResetRequest(request.id)}
                    >
                      Dismiss
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <p className="portal-empty">Doctors who click &ldquo;Forgot password?&rdquo; on the login screen appear here immediately.</p>
        )}
      </section>

      <section className="portal-card" id="admin-doctor-credentials" style={{ gridColumn: '1 / -1' }}>
        <div className="portal-section-heading">
          <div>
            <h2>Doctor credentials manager</h2>
            <p>Read, update, and monitor doctor login identifiers, activity timestamps, and direct password resets.</p>
          </div>
        </div>
        {loading && doctorAccounts.length === 0 ? (
          <div className="portal-skeleton skeleton-row" aria-hidden="true" />
        ) : doctorAccounts.length === 0 ? (
          <p className="portal-empty">No doctor accounts onboarded yet.</p>
        ) : (
          <div className="admin-list">
            {doctorAccounts.map((doctor) => {
              const doctorProfileId = doctor.doctorProfile.id
              const rowBusy = actionBusyId === doctorProfileId
              const isResetting = activeResetDoctorId === doctorProfileId
              const isEditingCredentials = editingCredentialId === doctorProfileId
              const hasOpenAlert = Boolean(doctor.openResetRequest) || openRequests.some((entry) => entry.userId === doctor.id)

              return (
                <div className="admin-credential-item" key={doctor.id}>
                  <div className="admin-list-row">
                    <div>
                      <strong>
                        Dr. {doctor.firstName} {doctor.lastName}
                        {' '}
                        <span className={`status-badge ${doctor.isActive ? 'status-confirmed' : 'status-cancelled'}`}>
                          {doctor.isActive ? 'Active' : 'Inactive'}
                        </span>
                        {hasOpenAlert && (
                          <>
                            {' '}
                            <span className="status-badge status-pending">Reset Requested</span>
                          </>
                        )}
                      </strong>
                      <span>
                        Email: {doctor.email}
                        {doctor.username ? ` · Username: ${doctor.username}` : ''}
                        {doctor.phone ? ` · Phone: ${doctor.phone}` : ''}
                      </span>
                      <small>
                        Specialty: {doctor.doctorProfile.specialty.name}
                        {' · '}Last sign-in: {formatDateTime(doctor.lastLoginAt)}
                        {' · '}Last password reset: {formatDateTime(doctor.passwordResetAt)}
                      </small>
                    </div>
                    <div className="admin-row-actions">
                      <button
                        type="button"
                        className="portal-secondary-button"
                        disabled={rowBusy}
                        onClick={() => (isEditingCredentials ? setEditingCredentialId('') : startCredentialEdit(doctor))}
                      >
                        {isEditingCredentials ? 'Close edit' : 'Edit credentials'}
                      </button>
                      <button
                        type="button"
                        className="portal-primary-button"
                        disabled={rowBusy}
                        onClick={() => (isResetting ? setActiveResetDoctorId('') : startPasswordReset(doctorProfileId))}
                      >
                        {isResetting ? 'Close reset' : 'Overwrite password'}
                      </button>
                    </div>
                  </div>

                  {isEditingCredentials && (
                    <form className="credential-inline-form" noValidate onSubmit={(event) => saveCredentials(event, doctor)}>
                      <label htmlFor={`cred-email-${doctorProfileId}`}>
                        Login email
                        <input
                          id={`cred-email-${doctorProfileId}`}
                          name="email"
                          type="email"
                          autoComplete="email"
                          required
                          maxLength={254}
                          value={credentialForm.email}
                          onChange={(event) => setCredentialForm((current) => ({ ...current, email: event.target.value }))}
                        />
                      </label>
                      <label htmlFor={`cred-username-${doctorProfileId}`}>
                        Username (optional)
                        <input
                          id={`cred-username-${doctorProfileId}`}
                          name="username"
                          type="text"
                          autoComplete="username"
                          maxLength={50}
                          placeholder="e.g. dr.rao"
                          value={credentialForm.username}
                          onChange={(event) => setCredentialForm((current) => ({ ...current, username: event.target.value }))}
                        />
                      </label>
                      <label htmlFor={`cred-phone-${doctorProfileId}`}>
                        Phone (international)
                        <input
                          id={`cred-phone-${doctorProfileId}`}
                          name="phone"
                          type="tel"
                          autoComplete="tel"
                          maxLength={16}
                          placeholder="+919876543210"
                          value={credentialForm.phone}
                          onChange={(event) => setCredentialForm((current) => ({ ...current, phone: event.target.value }))}
                        />
                      </label>
                      <div className="credential-inline-actions">
                        <button type="submit" className="portal-primary-button" disabled={rowBusy}>
                          {rowBusy ? 'Saving…' : 'Save credentials'}
                        </button>
                      </div>
                    </form>
                  )}

                  {isResetting && (
                    <form className="credential-inline-form" noValidate onSubmit={(event) => submitPasswordReset(event, doctor)}>
                      <label htmlFor={`reset-password-${doctorProfileId}`} style={{ gridColumn: '1 / -1' }}>
                        New temporary password for Dr. {doctor.firstName} {doctor.lastName} (minimum 12 characters)
                        <input
                          id={`reset-password-${doctorProfileId}`}
                          name="password"
                          type="password"
                          minLength={12}
                          maxLength={128}
                          required
                          autoComplete="new-password"
                          placeholder="Enter new doctor password (min 12 characters)"
                          value={resetPasswordValue}
                          onChange={(event) => setResetPasswordValue(event.target.value)}
                        />
                      </label>
                      <div className="credential-inline-actions">
                        <button type="submit" className="portal-primary-button" disabled={rowBusy}>
                          {rowBusy ? 'Updating password…' : 'Confirm password overwrite'}
                        </button>
                      </div>
                    </form>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </section>

      <section className="portal-card" id="admin-specialties">
        <div className="portal-section-heading"><div><h2>Departments &amp; specialties</h2><p>Create or deactivate clinic OP departments.</p></div></div>
        <form className="portal-form" noValidate onSubmit={handleSpecialtySubmit}>
          <label htmlFor="specialty-name">
            Specialty name
            <input
              id="specialty-name"
              name="specialtyName"
              autoComplete="off"
              value={specialtyName}
              onChange={(event) => {
                setSpecialtyName(event.target.value)
                if (specialtyErrors.name) setSpecialtyErrors({})
              }}
              maxLength={80}
              placeholder="e.g. Cardiology"
            />
            {specialtyErrors.name && <small className="field-error" role="alert">{specialtyErrors.name}</small>}
          </label>
          <label htmlFor="specialty-description">
            Description
            <input
              id="specialty-description"
              name="specialtyDescription"
              autoComplete="off"
              value={specialtyDescription}
              onChange={(event) => setSpecialtyDescription(event.target.value)}
              maxLength={500}
              placeholder="Optional"
            />
          </label>
          <button type="submit" className="portal-primary-button" disabled={busy}>Add specialty</button>
        </form>
        <div className="admin-list">
          {loading && specialties.length === 0 ? (
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
          ) : specialties.map((specialty) => (
            <div className="admin-list-row" key={specialty.id}>
              <div><strong>{specialty.name}</strong><span>{specialty.isActive ? 'Active' : 'Inactive'}</span></div>
              <button type="button" className="portal-secondary-button" onClick={() => onToggleSpecialty(specialty)}>
                {specialty.isActive ? 'Deactivate' : 'Activate'}
              </button>
            </div>
          ))}
        </div>
      </section>

      <section className="portal-card">
        <div className="portal-section-heading"><div><h2>Operations &amp; maintenance</h2><p>Keep clinic schedules and records organized.</p></div></div>
        <div className="admin-list">
          {onNavigate && (
            <div className="admin-list-row">
              <div>
                <strong>Team &amp; OP schedules</strong>
                <span>Onboard practitioners, configure weekly hours, and update consultation durations.</span>
              </div>
              <button type="button" className="portal-secondary-button" onClick={() => onNavigate('/admin/team')}>
                Open Team
              </button>
            </div>
          )}
          {onDemoCleanup && (
            <div className="admin-list-row">
              <div>
                <strong>Clear QA / demo records</strong>
                <span>Remove temporary verification doctors, test appointments, and synthetic test patients.</span>
              </div>
              <button type="button" className="portal-secondary-button" disabled={busy} onClick={onDemoCleanup}>
                Clean demo data
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

export default AdminSettingsPanel
