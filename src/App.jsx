import { lazy, Suspense, useEffect, useState } from 'react'
import { ApiError, api } from './api.js'
import { getLandingPathForRole } from './auth-routing.js'
import Layout from './components/Layout.jsx'
import './App.css'

const loadAdminPortal = () => import('./components/AdminPortal.jsx')
const loadAuthScreen = () => import('./components/AuthScreen.jsx')
const loadPatientPortal = () => import('./components/PatientPortal.jsx')
const loadQueuePortal = () => import('./components/QueuePortal.jsx')

const AdminPortal = lazy(loadAdminPortal)
const AuthScreen = lazy(loadAuthScreen)
const PatientPortal = lazy(loadPatientPortal)
const QueuePortal = lazy(loadQueuePortal)

function preloadDashboardChunk(role) {
  if (role === 'ADMIN') return loadAdminPortal()
  if (role === 'DOCTOR' || role === 'STAFF') return loadQueuePortal()
  return loadPatientPortal()
}

function LoadingView() {
  return (
    <div className="auth-loading" role="status" aria-label="Loading workspace">
      <div className="portal-skeleton skeleton-chip" />
      <span>Loading your workspace…</span>
    </div>
  )
}

function navigateToRoleHome(authenticatedUser) {
  const path = getLandingPathForRole(authenticatedUser.role)

  if (window.location.pathname !== path) {
    window.history.replaceState(null, '', path)
  }
}

function App() {
  const [user, setUser] = useState(null)
  const [checkingSession, setCheckingSession] = useState(true)
  const [sessionError, setSessionError] = useState('')

  useEffect(() => {
    let active = true
    const path = window.location.pathname
    if (path.startsWith('/admin')) {
      void loadAdminPortal()
    } else if (path.startsWith('/doctor') || path.startsWith('/queue')) {
      void loadQueuePortal()
    } else if (path.startsWith('/appointments')) {
      void loadPatientPortal()
    }

    api('/api/auth/me')
      .then(({ user: sessionUser }) => {
        if (active) {
          void preloadDashboardChunk(sessionUser.role)
          navigateToRoleHome(sessionUser)
          setUser(sessionUser)
        }
      })
      .catch((error) => {
        if (!active) return
        if (!(error instanceof ApiError) || error.status !== 401) {
          setSessionError(error.message)
        }
      })
      .finally(() => {
        if (active) setCheckingSession(false)
      })

    return () => { active = false }
  }, [])

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' })
      setUser(null)
      setSessionError('')
      window.history.replaceState(null, '', '/')
    } catch (error) {
      setSessionError(error.message)
    }
  }

  if (checkingSession) {
    return <main className="auth-page"><div className="auth-loading">Checking your secure session…</div></main>
  }

  if (!user) {
    return (
      <Suspense fallback={<main className="auth-page"><LoadingView /></main>}>
        {sessionError && <div className="portal-error session-error" role="alert">{sessionError}</div>}
        <AuthScreen
          onSignInIntent={(identifier) => {
            const normalized = String(identifier || '').trim().toLowerCase()
            if (normalized.includes('admin')) {
              void loadAdminPortal()
            } else {
              void loadPatientPortal()
            }
          }}
          onAuthenticated={(authenticatedUser) => {
            setSessionError('')
            void preloadDashboardChunk(authenticatedUser.role)
            navigateToRoleHome(authenticatedUser)
            setUser(authenticatedUser)
          }}
        />
      </Suspense>
    )
  }

  const portal = {
    PATIENT: <PatientPortal user={user} onUserUpdate={(updates) => setUser((current) => ({ ...current, ...updates }))} />,
    DOCTOR: <QueuePortal user={user} />,
    STAFF: <QueuePortal user={user} />,
    ADMIN: <AdminPortal />,
  }[user.role]

  return (
    <Layout user={user} onLogout={logout}>
      {sessionError && <div className="portal-error session-error" role="alert">{sessionError}</div>}
      <Suspense fallback={<LoadingView />}>{portal}</Suspense>
    </Layout>
  )
}

export default App
