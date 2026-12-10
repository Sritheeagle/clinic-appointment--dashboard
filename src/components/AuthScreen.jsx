import { useEffect, useState } from 'react'
import { api } from '../api.js'

function normalizePhoneInput(raw) {
  const cleaned = String(raw || '').trim().replace(/[\s()-]+/g, '')
  if (!cleaned) return ''
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`
  return cleaned
}

const portalDescriptions = {
  patient: {
    eyebrow: 'CLINIC APPOINTMENTS',
    title: 'Welcome back',
    description: 'Sign in to manage appointments, or register as a patient to book a visit.',
  },
  doctor: {
    eyebrow: 'DOCTOR PORTAL',
    title: 'Doctor sign in',
    description: 'Sign in with your clinic doctor credentials to open your live consultation queue.',
  },
  admin: {
    eyebrow: 'STAFF & ADMIN PORTAL',
    title: 'Clinic staff sign in',
    description: 'Sign in with your administrator or clinic staff credentials.',
  },
}

function AuthScreen({ initialPortal = 'patient', onAuthenticated, onSignInIntent, onPortalSelect }) {
  const [mode, setMode] = useState('login')
  const [portal, setPortal] = useState(initialPortal)
  const [form, setForm] = useState({
    email: '',
    password: '',
    firstName: '',
    lastName: '',
    phone: '',
    whatsappConsent: false,
  })
  const [recoveryForm, setRecoveryForm] = useState({ identifier: '', note: '' })
  const [recoverySuccess, setRecoverySuccess] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [slowConnect, setSlowConnect] = useState(false)

  useEffect(() => {
    setPortal(initialPortal)
    setMode('login')
    setError('')
    setRecoverySuccess('')
  }, [initialPortal])

  useEffect(() => {
    if (!busy) {
      setSlowConnect(false)
      return undefined
    }
    const timer = setTimeout(() => setSlowConnect(true), 2500)
    return () => clearTimeout(timer)
  }, [busy])

  function selectPortal(nextPortal) {
    setError('')
    setRecoverySuccess('')
    setMode('login')
    setPortal(nextPortal)
    onPortalSelect?.(nextPortal)
  }

  function updateField(event) {
    const { name, value, checked, type } = event.target
    setForm((current) => ({ ...current, [name]: type === 'checkbox' ? checked : value }))
  }

  function openForgotPassword() {
    setError('')
    setRecoverySuccess('')
    setRecoveryForm({ identifier: form.email.trim(), note: '' })
    setMode('forgot')
  }

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setError('')
    setRecoverySuccess('')
    setBusy(true)

    if (mode === 'forgot') {
      try {
        const result = await api('/api/auth/forgot-password', {
          method: 'POST',
          body: JSON.stringify({
            identifier: recoveryForm.identifier,
            note: recoveryForm.note.trim() || undefined,
          }),
        })
        setRecoverySuccess(
          result.message || 'Password recovery request sent to the clinic administrator.',
        )
      } catch (requestError) {
        setError(requestError.message)
      } finally {
        setBusy(false)
      }
      return
    }

    onSignInIntent?.(form.email, portal)

    try {
      const path = mode === 'login' ? '/api/auth/login' : '/api/auth/register'
      const payload = mode === 'login'
        ? { email: form.email, password: form.password }
        : {
          email: form.email,
          password: form.password,
          firstName: form.firstName,
          lastName: form.lastName,
          phone: normalizePhoneInput(form.phone) || undefined,
          whatsappConsent: form.whatsappConsent,
        }
      const data = await api(path, {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      onAuthenticated(data.user)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusy(false)
    }
  }

  const copy = mode === 'register'
    ? {
      eyebrow: 'PATIENT REGISTRATION',
      title: 'Create your patient account',
      description: 'Register as a patient to book a visit and follow your live token.',
    }
    : mode === 'forgot'
      ? {
        eyebrow: 'PASSWORD RECOVERY',
        title: 'Notify clinic administrator',
        description: 'Submit your registered doctor email or username so an administrator can reset your password in Settings.',
      }
      : portalDescriptions[portal] ?? portalDescriptions.patient

  return (
    <main className="auth-page">
      <section className="auth-card">
        <div className="brand auth-brand">
          <span className="brand-mark" aria-hidden="true"><span /><span /></span>
          <span>carepoint<span className="brand-period">.</span></span>
        </div>

        <div className="auth-portal-tabs" role="tablist" aria-label="Select sign in portal">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login' && portal === 'patient'}
            className={`auth-portal-tab${mode === 'login' && portal === 'patient' ? ' active' : ''}`}
            onClick={() => selectPortal('patient')}
          >
            Patient Login
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={(mode === 'login' || mode === 'forgot') && portal === 'doctor'}
            className={`auth-portal-tab${(mode === 'login' || mode === 'forgot') && portal === 'doctor' ? ' active' : ''}`}
            onClick={() => selectPortal('doctor')}
          >
            Doctor Login
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'login' && portal === 'admin'}
            className={`auth-portal-tab${mode === 'login' && portal === 'admin' ? ' active' : ''}`}
            onClick={() => selectPortal('admin')}
          >
            Admin / Staff
          </button>
        </div>

        <p className="eyebrow">{copy.eyebrow}</p>
        <h1>{copy.title}</h1>
        <p className="auth-description">{copy.description}</p>

        {mode === 'forgot' ? (
          <form className="portal-form auth-form" onSubmit={submit}>
            <label htmlFor="forgot-identifier">
              Doctor email or username
              <input
                id="forgot-identifier"
                name="identifier"
                type="text"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck="false"
                required
                maxLength={254}
                placeholder="doctor@clinic.com"
                value={recoveryForm.identifier}
                onChange={(event) => setRecoveryForm((current) => ({ ...current, identifier: event.target.value }))}
              />
            </label>
            <label htmlFor="forgot-note">
              Note for administrator (optional)
              <input
                id="forgot-note"
                name="note"
                type="text"
                autoComplete="off"
                maxLength={500}
                placeholder="e.g. Unable to sign in before morning OP"
                value={recoveryForm.note}
                onChange={(event) => setRecoveryForm((current) => ({ ...current, note: event.target.value }))}
              />
            </label>
            {error && <div className="portal-error" role="alert">{error}</div>}
            {recoverySuccess && <div className="portal-success" role="status">{recoverySuccess}</div>}
            <button className="portal-primary-button" type="submit" disabled={busy}>
              {busy ? 'Sending request…' : 'Notify Administrator'}
            </button>
            <button
              type="button"
              className="portal-secondary-button"
              onClick={() => {
                setError('')
                setRecoverySuccess('')
                setMode('login')
              }}
            >
              Back to sign in
            </button>
          </form>
        ) : (
          <form className="portal-form auth-form" onSubmit={submit}>
            {mode === 'register' && (
              <>
                <label htmlFor="auth-first-name">
                  First name
                  <input id="auth-first-name" name="firstName" autoComplete="given-name" required maxLength={80} value={form.firstName} onChange={updateField} />
                </label>
                <label htmlFor="auth-last-name">
                  Last name
                  <input id="auth-last-name" name="lastName" autoComplete="family-name" required maxLength={80} value={form.lastName} onChange={updateField} />
                </label>
                <label htmlFor="auth-phone">
                  Phone
                  <input
                    id="auth-phone"
                    name="phone"
                    type="tel"
                    autoComplete="tel"
                    pattern="[+][1-9][0-9]{7,14}"
                    maxLength={16}
                    required={form.whatsappConsent}
                    aria-describedby="phone-help"
                    value={form.phone}
                    onChange={updateField}
                  />
                  <small id="phone-help">
                    Use international format with country code (for example, +919876543210). Required if you opt in to WhatsApp.
                  </small>
                </label>
              </>
            )}
            <label htmlFor="auth-email">
              {mode === 'login' ? 'Email or username' : 'Email'}
              <input
                id="auth-email"
                name="email"
                type={mode === 'login' ? 'text' : 'email'}
                autoComplete={mode === 'login' ? 'username' : 'email'}
                autoCapitalize="none"
                spellCheck="false"
                required
                maxLength={254}
                value={form.email}
                onChange={updateField}
              />
            </label>
            <label htmlFor="auth-password">
              Password
              <input
                id="auth-password"
                name="password"
                type="password"
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                required
                minLength={mode === 'login' ? 1 : 12}
                maxLength={128}
                value={form.password}
                onChange={updateField}
              />
              {mode === 'register' && <small>Use at least 12 characters.</small>}
            </label>
            {mode === 'login' && (portal === 'doctor' || portal === 'admin') && (
              <div className="forgot-link-row">
                <button type="button" className="portal-secondary-button" onClick={openForgotPassword}>
                  Forgot password? Notify admin
                </button>
              </div>
            )}
            {mode === 'register' && (
              <label className="consent-row" htmlFor="auth-whatsapp-consent">
                <input id="auth-whatsapp-consent" name="whatsappConsent" type="checkbox" checked={form.whatsappConsent} onChange={updateField} />
                <span>I agree to receive appointment and queue updates by WhatsApp. These messages may include my specialty, doctor, appointment time, and token.</span>
              </label>
            )}
            {error && <div className="portal-error" role="alert">{error}</div>}
            {slowConnect && (
              <div className="portal-success" role="status">
                Waking clinic server… first request can take up to 30 seconds on free hosting.
              </div>
            )}
            <button className="portal-primary-button" type="submit" disabled={busy}>
              {busy ? (mode === 'login' ? 'Signing in…' : 'Creating account…') : mode === 'login' ? (portal === 'doctor' ? 'Sign in to Doctor Portal' : 'Sign in') : 'Create patient account'}
            </button>
          </form>
        )}

        <div className="auth-footer-links">
          {(portal === 'patient' || mode === 'register') ? (
            <div className="auth-switch-row">
              <span>{mode === 'login' ? 'New patient?' : 'Already registered?'}</span>
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => {
                  setError('')
                  setRecoverySuccess('')
                  setMode(mode === 'login' ? 'register' : 'login')
                }}
              >
                {mode === 'login' ? 'Create an account' : 'Back to sign in'}
              </button>
            </div>
          ) : (
            <div className="auth-switch-row">
              <span>Booking an OP visit?</span>
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => selectPortal('patient')}
              >
                Patient Login
              </button>
            </div>
          )}
          {portal === 'patient' && (
            <div className="auth-switch-row">
              <span>Medical practitioner?</span>
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => selectPortal('doctor')}
              >
                Doctor Login
              </button>
            </div>
          )}
        </div>
      </section>
    </main>
  )
}

export default AuthScreen
