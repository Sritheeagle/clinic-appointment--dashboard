import { useEffect, useState } from 'react'
import { flushOfflineQueue, getLastSyncAt, getOfflineQueueCount, subscribeLastSyncAt, subscribeOfflineQueue } from '../api.js'
import { getSavedLanguage, setSavedLanguage, t } from '../i18n.js'

function Icon({ name }) {
  const paths = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    people: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>,
    settings: <><circle cx="12" cy="12" r="3" /><path d="m19.4 15 .1.1 1.4 1.1-1.4 2.4-1.7-.7a8 8 0 0 1-1.7 1l-.3 1.8h-2.8l-.3-1.8a8 8 0 0 1-1.7-1l-1.7.7-1.4-2.4 1.4-1.1a7 7 0 0 1 0-2l-1.4-1.1 1.4-2.4 1.7.7a8 8 0 0 1 1.7-1l.3-1.8h2.8l.3 1.8a8 8 0 0 1 1.7 1l1.7-.7 1.4 2.4-1.4 1.1a7 7 0 0 1 0 2Z" /></>,
    chevron: <path d="m9 18 6-6-6-6" />,
  }

  return (
    <svg
      aria-hidden="true"
      className="icon"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {paths[name]}
    </svg>
  )
}

function getNavigationForRole(role) {
  if (role === 'PATIENT') {
    return {
      sectionLabel: 'PATIENT CARE',
      settingsLabel: 'Preferences',
      homePath: '/appointments',
      settingsPath: '/appointments/settings',
      items: [
        { label: 'Overview & booking', icon: 'grid', path: '/appointments', matchPaths: ['/appointments', '/dashboard'] },
        { label: 'Visit history', icon: 'calendar', path: '/appointments/history', matchPaths: ['/appointments/history'] },
      ],
    }
  }

  if (role === 'ADMIN') {
    return {
      sectionLabel: 'OPERATIONS',
      settingsLabel: 'Admin Settings',
      homePath: '/admin/dashboard',
      settingsPath: '/admin/settings',
      items: [
        { label: 'Overview', icon: 'grid', path: '/admin/dashboard', matchPaths: ['/admin/dashboard'] },
        { label: 'Live queue', icon: 'calendar', path: '/admin/queue', matchPaths: ['/admin/queue'] },
        { label: 'Team & schedules', icon: 'people', path: '/admin/team', matchPaths: ['/admin/team'] },
      ],
    }
  }

  if (role === 'DOCTOR') {
    return {
      sectionLabel: 'CLINICAL WORKSPACE',
      settingsLabel: 'Doctor Settings',
      homePath: '/doctor/dashboard',
      settingsPath: '/doctor/settings',
      items: [
        { label: 'Dashboard', icon: 'grid', path: '/doctor/dashboard', matchPaths: ['/doctor/dashboard'] },
        { label: 'Live queue', icon: 'calendar', path: '/doctor/queue', matchPaths: ['/doctor/queue'] },
      ],
    }
  }

  return {
    sectionLabel: 'CLINIC DESK',
    settingsLabel: 'Settings',
    homePath: '/appointments',
    settingsPath: '/settings',
    items: [
      { label: 'Dashboard', icon: 'grid', path: '/appointments', matchPaths: ['/appointments'] },
      { label: 'Live queue', icon: 'calendar', path: '/queue', matchPaths: ['/queue'] },
    ],
  }
}

function Layout({ user, currentPath = '', onNavigate, onLogout, children }) {
  const [isOnline, setIsOnline] = useState(() => (typeof navigator !== 'undefined' ? navigator.onLine : true))
  const [queuedCount, setQueuedCount] = useState(() => getOfflineQueueCount())
  const [lastSyncAt, setLastSyncAt] = useState(() => getLastSyncAt())
  const [lang, setLang] = useState(() => getSavedLanguage())
  const [syncNotice, setSyncNotice] = useState('')
  const [syncing, setSyncing] = useState(false)

  useEffect(() => {
    const unsubscribeQueue = subscribeOfflineQueue(setQueuedCount)
    const unsubscribeSync = subscribeLastSyncAt(setLastSyncAt)
    const onOnline = () => {
      setIsOnline(true)
    }
    const onOffline = () => {
      setIsOnline(false)
      setSyncNotice('')
    }
    const onSynced = (event) => {
      const synced = event?.detail?.synced ?? 0
      if (synced > 0) {
        setSyncNotice(`Synced ${synced} offline action${synced === 1 ? '' : 's'} with clinic server.`)
      }
    }
    const onLangChange = (event) => setLang(event.detail || getSavedLanguage())

    window.addEventListener('online', onOnline)
    window.addEventListener('offline', onOffline)
    window.addEventListener('carepoint:synced', onSynced)
    window.addEventListener('carepoint:lang', onLangChange)

    return () => {
      unsubscribeQueue()
      unsubscribeSync()
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      window.removeEventListener('carepoint:synced', onSynced)
      window.removeEventListener('carepoint:lang', onLangChange)
    }
  }, [])

  async function manualSync() {
    setSyncing(true)
    try {
      await flushOfflineQueue()
    } finally {
      setSyncing(false)
    }
  }

  const fullName = `${user.firstName} ${user.lastName}`
  const initials = `${user.firstName[0]}${user.lastName[0]}`.toUpperCase()
  const roleLabel = {
    PATIENT: 'Patient',
    DOCTOR: 'Doctor',
    STAFF: 'Clinic staff',
    ADMIN: 'Clinic administrator',
  }[user.role]
  const { sectionLabel, settingsLabel, homePath, settingsPath, items } = getNavigationForRole(user.role)
  const settingsActive = currentPath === settingsPath
  const navigation = items.map((item, index) => ({
    ...item,
    active: item.matchPaths.includes(currentPath) || (!settingsActive && !items.some((entry) => entry.matchPaths.includes(currentPath)) && index === 0),
  }))
  const activeNavLabel = settingsActive
    ? settingsLabel
    : (navigation.find((item) => item.active)?.label ?? 'Dashboard')

  function navigateTo(event, path) {
    event.preventDefault()
    onNavigate?.(path)
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          className="brand"
          href={homePath}
          aria-label="Carepoint home"
          onClick={(event) => navigateTo(event, homePath)}
        >
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </span>
          <span>carepoint<span className="brand-period">.</span></span>
        </a>

        <div className="sidebar-label">{sectionLabel}</div>
        <nav className="primary-nav" aria-label="Main navigation">
          {navigation.map((item) => (
            <a
              className={`nav-link${item.active ? ' active' : ''}`}
              href={item.path}
              key={item.path}
              aria-label={item.label}
              aria-current={item.active ? 'page' : undefined}
              onClick={(event) => navigateTo(event, item.path)}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
            </a>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <div className="sidebar-label sidebar-config-label">CONFIGURATION</div>
          <a
            className={`nav-link${settingsActive ? ' active' : ''}`}
            href={settingsPath}
            aria-label={settingsLabel}
            aria-current={settingsActive ? 'page' : undefined}
            onClick={(event) => navigateTo(event, settingsPath)}
          >
            <Icon name="settings" />
            <span>{settingsLabel}</span>
          </a>
          <div className="sidebar-profile">
            <div className="profile-avatar">{initials}</div>
            <div className="profile-copy">
              <strong>{fullName}</strong>
              <span>{roleLabel}</span>
            </div>
          </div>
        </div>
      </aside>

      <main className="main-panel">
        <header className="topbar">
          <div className="topbar-left">
            <a
              className="brand mobile-topbar-brand"
              href={homePath}
              aria-label="Carepoint home"
              onClick={(event) => navigateTo(event, homePath)}
            >
              <span className="brand-mark" aria-hidden="true">
                <span />
                <span />
              </span>
              <span>carepoint<span className="brand-period">.</span></span>
            </a>
            <div className="breadcrumb">
              <span>{sectionLabel}</span>
              <Icon name="chevron" />
              <strong>{activeNavLabel}</strong>
            </div>
          </div>
          <div className="topbar-actions">
            {!isOnline ? (
              <span className="status-badge status-pending" role="status">Offline cache active</span>
            ) : lastSyncAt ? (
              <span className="portal-muted topbar-sync-label" style={{ fontSize: '0.78rem' }} title={`Last server sync: ${lastSyncAt}`}>
                {t('syncedAt', lang)}: {new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit' }).format(new Date(lastSyncAt))}
              </span>
            ) : null}
            <button
              type="button"
              className="portal-secondary-button"
              style={{ padding: '4px 10px', fontSize: '0.8rem' }}
              onClick={() => setLang(setSavedLanguage(lang === 'en' ? 'te' : 'en'))}
              title="Switch English / తెలుగు"
            >
              {lang === 'en' ? 'తెలుగు' : 'EN'}
            </button>
            <div className="topbar-user">
              <div className="profile-avatar">{initials}</div>
              <span>{fullName}</span>
            </div>
            <button type="button" className="topbar-signout" onClick={onLogout}>{t('signOut', lang)}</button>
          </div>
        </header>
        <nav className="mobile-portal-nav" aria-label="Mobile workspace navigation">
          {navigation.map((item) => (
            <a
              className={`mobile-nav-pill${item.active ? ' active' : ''}`}
              href={item.path}
              key={item.path}
              aria-current={item.active ? 'page' : undefined}
              onClick={(event) => navigateTo(event, item.path)}
            >
              {item.label}
            </a>
          ))}
          <a
            className={`mobile-nav-pill${settingsActive ? ' active' : ''}`}
            href={settingsPath}
            aria-current={settingsActive ? 'page' : undefined}
            onClick={(event) => navigateTo(event, settingsPath)}
          >
            {settingsLabel}
          </a>
        </nav>
        {(!isOnline || queuedCount > 0 || syncNotice) && (
          <div className={`offline-sync-banner${!isOnline ? ' is-offline' : ''}`} role="status">
            <span>
              {!isOnline
                ? `${t('offlineBanner', lang)}${queuedCount > 0 ? ` ${queuedCount} pending action${queuedCount === 1 ? '' : 's'} queued.` : ''}`
                : queuedCount > 0
                  ? `${queuedCount} offline action${queuedCount === 1 ? '' : 's'} ready to sync.`
                  : syncNotice}
            </span>
            <div className="offline-sync-actions">
              {isOnline && queuedCount > 0 && (
                <button type="button" className="portal-primary-button" disabled={syncing} onClick={manualSync}>
                  {syncing ? 'Syncing…' : 'Sync now'}
                </button>
              )}
              {syncNotice && isOnline && queuedCount === 0 && (
                <button type="button" className="portal-secondary-button" onClick={() => setSyncNotice('')}>
                  Dismiss
                </button>
              )}
            </div>
          </div>
        )}
        <div className="page-content">{children}</div>
      </main>
    </div>
  )
}

export default Layout
