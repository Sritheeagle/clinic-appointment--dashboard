import { lazy, Suspense, useEffect, useState } from 'react'
import { ApiError, api, invalidateApiCache, setUnauthorizedHandler } from './api.js'
import { getLandingPathForRole } from './auth-routing.js'
import AuthScreen from './components/AuthScreen.jsx'
import Layout from './components/Layout.jsx'
import './App.css'

const loadAdminPortal = () => import('./components/AdminPortal.jsx')
const loadDoctorDashboard = () => import('./components/DoctorDashboard.jsx')
const loadPatientPortal = () => import('./components/PatientPortal.jsx')
const loadPublicPayPage = () => import('./components/PublicPayPage.jsx')
const loadQueuePortal = () => import('./components/QueuePortal.jsx')

const AdminPortal = lazy(loadAdminPortal)
const DoctorDashboard = lazy(loadDoctorDashboard)
const PatientPortal = lazy(loadPatientPortal)
const PublicPayPage = lazy(loadPublicPayPage)
const QueuePortal = lazy(loadQueuePortal)

function prefetchDashboardData(role, path = '') {
  if (role === 'ADMIN') {
    if (path === '/admin/queue') {
      void api('/api/queue/today').catch(() => undefined)
      return
    }
    if (path === '/admin/team' || path === '/admin/settings') {
      void api('/api/admin/users').catch(() => undefined)
      void api('/api/admin/specialties', { cacheTtlMs: 60_000 }).catch(() => undefined)
      return
    }
    void api('/api/admin/analytics').catch(() => undefined)
    void api('/api/admin/users').catch(() => undefined)
    void api('/api/queue/today').catch(() => undefined)
    return
  }

  if (role === 'DOCTOR') {
    void api('/api/queue/today').catch(() => undefined)
    void api('/api/doctors/me', { cacheTtlMs: 30_000 }).catch(() => undefined)
    return
  }

  if (role === 'STAFF') {
    void api('/api/queue/today').catch(() => undefined)
    return
  }

  void api('/api/specialties', { cacheTtlMs: 60_000 }).catch(() => undefined)
  void api('/api/appointments').catch(() => undefined)
}

function preloadDashboardChunk(role, path = '') {
  prefetchDashboardData(role, path)
  if (role === 'ADMIN') return loadAdminPortal()
  if (role === 'DOCTOR') return loadDoctorDashboard()
  if (role === 'STAFF') return loadQueuePortal()
  return loadPatientPortal()
}

const sessionStorageKey = 'carepoint_session_user'

function readStoredSessionUser() {
  try {
    const raw = window.localStorage.getItem(sessionStorageKey)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (
      parsed
      && typeof parsed.id === 'string'
      && typeof parsed.firstName === 'string'
      && typeof parsed.lastName === 'string'
      && typeof parsed.role === 'string'
    ) {
      return parsed
    }
  } catch {
    return null
  }
  return null
}

function writeStoredSessionUser(sessionUser) {
  try {
    if (!sessionUser) {
      window.localStorage.removeItem(sessionStorageKey)
      return
    }
    window.localStorage.setItem(sessionStorageKey, JSON.stringify({
      id: sessionUser.id,
      email: sessionUser.email,
      firstName: sessionUser.firstName,
      lastName: sessionUser.lastName,
      role: sessionUser.role,
      whatsappConsent: Boolean(sessionUser.whatsappConsent),
    }))
  } catch {
    // Ignore storage quota or private mode restrictions.
  }
}

function LoadingView({ label = 'Loading Carepoint…' }) {
  return (
    <div className="auth-loading" role="status" aria-label={label}>
      <div className="portal-skeleton skeleton-chip" />
      <p style={{ margin: '8px 0 12px', color: 'var(--ink-soft, #4b5563)', fontSize: '0.92rem' }}>{label}</p>
      <div className="portal-skeleton skeleton-card" />
    </div>
  )
}

const allowedPathsByRole = {
  PATIENT: ['/appointments', '/appointments/history', '/appointments/settings', '/dashboard'],
  ADMIN: ['/admin/dashboard', '/admin/queue', '/admin/team', '/admin/settings'],
  DOCTOR: ['/doctor/dashboard', '/doctor/queue', '/doctor/settings'],
  STAFF: ['/appointments', '/queue', '/settings'],
}

function getAuthenticatedPath(role, currentPath) {
  const allowed = allowedPathsByRole[role] ?? []
  if (allowed.includes(currentPath)) {
    return currentPath
  }
  return getLandingPathForRole(role)
}

function App() {
  const [user, setUser] = useState(() => readStoredSessionUser())
  const [currentPath, setCurrentPath] = useState(() => window.location.pathname)
  const [sessionError, setSessionError] = useState('')

  function navigate(path, { replace = false } = {}) {
    if (window.location.pathname !== path) {
      if (replace) {
        window.history.replaceState(null, '', path)
      } else {
        window.history.pushState(null, '', path)
      }
    }
    setCurrentPath(path)
    window.scrollTo({ top: 0, behavior: 'smooth' })
  }

  function navigateToRoleHome(authenticatedUser) {
    const path = getAuthenticatedPath(authenticatedUser.role, window.location.pathname)
    navigate(path, { replace: true })
    return path
  }

  useEffect(() => {
    setUnauthorizedHandler(() => {
      invalidateApiCache()
      writeStoredSessionUser(null)
      setUser(null)
      setSessionError('Your session expired or was signed out. Please sign in again.')
    })
    return () => setUnauthorizedHandler(null)
  }, [])

  useEffect(() => {
    const onPopState = () => setCurrentPath(window.location.pathname)
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  useEffect(() => {
    const pageTitle = currentPath.startsWith('/admin')
      ? 'Admin Operations | Carepoint Clinic'
      : currentPath.startsWith('/doctor')
        ? 'Doctor Portal | Carepoint Clinic'
        : currentPath.startsWith('/queue')
          ? 'Live Clinic Queue | Carepoint Clinic'
          : currentPath.startsWith('/pay/')
            ? 'OP Payment Checkout | Carepoint Clinic'
            : currentPath.startsWith('/appointments') || currentPath === '/dashboard'
              ? 'Patient OP Portal | Carepoint Clinic'
              : 'Carepoint Clinic | Online OP Booking & Live Queue'
    document.title = pageTitle
  }, [currentPath])

  useEffect(() => {
    let active = true
    const storedUser = readStoredSessionUser()
    const path = window.location.pathname
    const isPublicPayRoute = /^\/pay\/[0-9a-f-]{36}$/i.test(path)
    if (storedUser && !isPublicPayRoute) {
      const targetPath = getAuthenticatedPath(storedUser.role, path)
      void preloadDashboardChunk(storedUser.role, targetPath)
      api('/api/auth/me')
        .then(({ user: sessionUser }) => {
          if (!active) return
          writeStoredSessionUser(sessionUser)
          const resolvedPath = getAuthenticatedPath(sessionUser.role, window.location.pathname)
          void preloadDashboardChunk(sessionUser.role, resolvedPath)
          if (window.location.pathname !== resolvedPath) {
            window.history.replaceState(null, '', resolvedPath)
          }
          setCurrentPath(resolvedPath)
          setUser(sessionUser)
        })
        .catch((error) => {
          if (!active) return
          if (error instanceof ApiError && error.status === 401) {
            writeStoredSessionUser(null)
            setUser(null)
          }
        })
    } else if (isPublicPayRoute) {
      void loadPublicPayPage()
    } else {
      if (path.startsWith('/admin')) {
        void loadAdminPortal()
      } else if (path.startsWith('/doctor')) {
        void loadDoctorDashboard()
      } else if (path.startsWith('/queue')) {
        void loadQueuePortal()
      } else if (path.startsWith('/appointments') || path === '/dashboard') {
        void loadPatientPortal()
      }

      api('/api/auth/session')
        .then(({ user: sessionUser }) => {
          if (!active || !sessionUser) return
          writeStoredSessionUser(sessionUser)
          const targetPath = getAuthenticatedPath(sessionUser.role, window.location.pathname)
          void preloadDashboardChunk(sessionUser.role, targetPath)
          if (window.location.pathname !== targetPath) {
            window.history.replaceState(null, '', targetPath)
          }
          setCurrentPath(targetPath)
          setUser(sessionUser)
        })
        .catch(() => undefined)
    }

    return () => { active = false }
  }, [])

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' })
      writeStoredSessionUser(null)
      setUser(null)
      setSessionError('')
      navigate('/', { replace: true })
    } catch (error) {
      setSessionError(error.message)
    }
  }

  const publicPayMatch = currentPath.match(/^\/pay\/([0-9a-f-]{36})$/i)
  if (publicPayMatch) {
    const sig = new URLSearchParams(window.location.search).get('sig') ?? ''
    return (
      <Suspense fallback={<main className="auth-page"><LoadingView /></main>}>
        <PublicPayPage appointmentId={publicPayMatch[1]} sig={sig} onNavigate={navigate} />
      </Suspense>
    )
  }

  if (!user) {
    const initialPortal = currentPath.startsWith('/doctor')
      ? 'doctor'
      : currentPath.startsWith('/admin')
        ? 'admin'
        : 'patient'

    return (
      <Suspense fallback={<main className="auth-page"><LoadingView /></main>}>
        {sessionError && <div className="portal-error session-error" role="alert">{sessionError}</div>}
        <AuthScreen
          initialPortal={initialPortal}
          onPortalSelect={(portal) => {
            if (portal === 'doctor') {
              void loadDoctorDashboard()
              navigate('/doctor/login', { replace: true })
            } else if (portal === 'admin') {
              void loadAdminPortal()
              navigate('/admin/login', { replace: true })
            } else {
              void loadPatientPortal()
              if (window.location.pathname !== '/') {
                navigate('/', { replace: true })
              }
            }
          }}
          onSignInIntent={(identifier, portal) => {
            const normalized = String(identifier || '').trim().toLowerCase()
            if (portal === 'doctor') {
              void loadDoctorDashboard()
            } else if (portal === 'admin' || normalized.includes('admin')) {
              void loadAdminPortal()
            } else {
              void loadPatientPortal()
            }
          }}
          onAuthenticated={(authenticatedUser) => {
            setSessionError('')
            writeStoredSessionUser(authenticatedUser)
            const targetPath = navigateToRoleHome(authenticatedUser)
            void preloadDashboardChunk(authenticatedUser.role, targetPath)
            setUser(authenticatedUser)
          }}
        />
      </Suspense>
    )
  }

  const patientView = currentPath === '/appointments/history'
    ? 'history'
    : currentPath === '/appointments/settings'
      ? 'settings'
      : 'dashboard'
  const adminView = currentPath === '/admin/queue'
    ? 'queue'
    : currentPath === '/admin/team'
      ? 'team'
      : currentPath === '/admin/settings'
        ? 'settings'
        : 'dashboard'
  const doctorView = currentPath === '/doctor/queue'
    ? 'queue'
    : currentPath === '/doctor/settings'
      ? 'settings'
      : 'dashboard'
  const staffView = currentPath === '/queue'
    ? 'queue'
    : currentPath === '/settings'
      ? 'settings'
      : 'dashboard'
  const portal = {
    PATIENT: (
      <PatientPortal
        user={user}
        view={patientView}
        onNavigate={(path) => navigate(path)}
        onUserUpdate={(updates) => setUser((current) => ({ ...current, ...updates }))}
      />
    ),
    DOCTOR: <DoctorDashboard user={user} view={doctorView} onNavigate={(path) => navigate(path)} />,
    STAFF: <QueuePortal user={user} view={staffView} onNavigate={(path) => navigate(path)} />,
    ADMIN: <AdminPortal view={adminView} onNavigate={(path) => navigate(path)} />,
  }[user.role]

  return (
    <Layout user={user} currentPath={currentPath} onNavigate={(path) => navigate(path)} onLogout={logout}>
      {sessionError && <div className="portal-error session-error" role="alert">{sessionError}</div>}
      <Suspense fallback={<LoadingView />}>{portal}</Suspense>
    </Layout>
  )
}

export default App
