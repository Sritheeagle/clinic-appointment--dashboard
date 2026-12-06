import { lazy, Suspense, useEffect, useState } from 'react'
import { ApiError, api } from './api.js'
import { getLandingPathForRole } from './auth-routing.js'
import Layout from './components/Layout.jsx'
import './App.css'

const AdminPortal = lazy(() => import('./components/AdminPortal.jsx'))
const AuthScreen = lazy(() => import('./components/AuthScreen.jsx'))
const PatientPortal = lazy(() => import('./components/PatientPortal.jsx'))
const QueuePortal = lazy(() => import('./components/QueuePortal.jsx'))

function LoadingView() {
  return <div className="auth-loading" role="status">Loading your workspace…</div>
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
    api('/api/auth/me')
      .then(({ user: sessionUser }) => {
        if (active) {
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
        <AuthScreen onAuthenticated={(authenticatedUser) => {
          setSessionError('')
          navigateToRoleHome(authenticatedUser)
          setUser(authenticatedUser)
        }} />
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
