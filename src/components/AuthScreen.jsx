import { useState } from 'react'
import { api } from '../api.js'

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
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function selectPortal(nextPortal) {
    setError('')
    setMode('login')
    setPortal(nextPortal)
    onPortalSelect?.(nextPortal)
  }

  function updateField(event) {
    const { name, value, checked, type } = event.target
    setForm((current) => ({ ...current, [name]: type === 'checkbox' ? checked : value }))
  }

  async function submit(event) {
    event.preventDefault()
    setError('')
    setBusy(true)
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
          phone: form.phone.trim() || undefined,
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
            aria-selected={mode === 'login' && portal === 'doctor'}
            className={`auth-portal-tab${mode === 'login' && portal === 'doctor' ? ' active' : ''}`}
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

        <form className="portal-form auth-form" onSubmit={submit}>
          {mode === 'register' && (
            <>
              <label>
                First name
                <input name="firstName" autoComplete="given-name" required maxLength={80} value={form.firstName} onChange={updateField} />
              </label>
              <label>
                Last name
                <input name="lastName" autoComplete="family-name" required maxLength={80} value={form.lastName} onChange={updateField} />
              </label>
              <label>
                Phone
                <input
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
          <label>
            {mode === 'login' ? 'Email or username' : 'Email'}
            <input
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
          <label>
            Password
            <input name="password" type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'login' ? 1 : 12} maxLength={128} value={form.password} onChange={updateField} />
            {mode === 'register' && <small>Use at least 12 characters.</small>}
          </label>
          {mode === 'register' && (
            <label className="consent-row">
              <input name="whatsappConsent" type="checkbox" checked={form.whatsappConsent} onChange={updateField} />
              <span>I agree to receive appointment and queue updates by WhatsApp. These messages may include my specialty, doctor, appointment time, and token.</span>
            </label>
          )}
          {error && <div className="portal-error" role="alert">{error}</div>}
          <button className="portal-primary-button" type="submit" disabled={busy}>
            {busy ? (mode === 'login' ? 'Signing in…' : 'Creating account…') : mode === 'login' ? (portal === 'doctor' ? 'Sign in to Doctor Portal' : 'Sign in') : 'Create patient account'}
          </button>
        </form>

        <div className="auth-footer-links">
          <p className="auth-switch">
            {mode === 'login' ? 'New patient?' : 'Already registered?'}
            {' '}
            <button type="button" onClick={() => { setError(''); setMode(mode === 'login' ? 'register' : 'login') }}>
              {mode === 'login' ? 'Create an account' : 'Sign in'}
            </button>
          </p>
          {portal !== 'doctor' && (
            <p className="auth-switch">
              Are you a doctor?{' '}
              <a
                href="/doctor/login"
                onClick={(event) => {
                  event.preventDefault()
                  selectPortal('doctor')
                }}
              >
                Doctor Login
              </a>
            </p>
          )}
        </div>
      </section>
    </main>
  )
}

export default AuthScreen
