function Icon({ name }) {
  const paths = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="3" width="7" height="7" rx="1.5" /><rect x="14" y="14" width="7" height="7" rx="1.5" /><rect x="3" y="14" width="7" height="7" rx="1.5" /></>,
    calendar: <><rect x="3" y="5" width="18" height="16" rx="2" /><path d="M16 3v4M8 3v4M3 10h18" /></>,
    people: <><path d="M16 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle cx="10" cy="7" r="4" /><path d="M20 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75" /></>,
    chart: <><path d="M3 3v18h18" /><path d="m19 9-5 5-4-4-5 5" /></>,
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

function Layout({ user, currentPath = '', onNavigate, onLogout, children }) {
  const fullName = `${user.firstName} ${user.lastName}`
  const initials = `${user.firstName[0]}${user.lastName[0]}`.toUpperCase()
  const roleLabel = {
    PATIENT: 'Patient',
    DOCTOR: 'Doctor',
    STAFF: 'Clinic staff',
    ADMIN: 'Clinic administrator',
  }[user.role]
  const isPatientHistory = user.role === 'PATIENT' && currentPath === '/appointments/history'
  const navigation = user.role === 'PATIENT'
    ? [
      { label: 'Dashboard', icon: 'grid', href: '/appointments', path: '/appointments', active: !isPatientHistory },
      { label: 'Appointments', icon: 'calendar', href: '/appointments/history', path: '/appointments/history', active: isPatientHistory },
    ]
    : [
      { label: 'Dashboard', icon: 'grid', href: '#overview', active: true },
      { label: 'Live queue', icon: 'calendar', href: '#appointments' },
      ...(user.role === 'ADMIN' ? [{ label: 'Team & schedules', icon: 'people', href: '#admin-team' }] : []),
    ]
  const activeNavLabel = navigation.find((item) => item.active)?.label ?? 'Dashboard'

  function handleNavClick(event, item) {
    if (item.path && onNavigate) {
      event.preventDefault()
      onNavigate(item.path)
    }
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          className="brand"
          href={user.role === 'PATIENT' ? '/appointments' : '#overview'}
          aria-label="Carepoint home"
          onClick={(event) => {
            if (user.role === 'PATIENT' && onNavigate) {
              event.preventDefault()
              onNavigate('/appointments')
            }
          }}
        >
          <span className="brand-mark" aria-hidden="true">
            <span />
            <span />
          </span>
          <span>carepoint<span className="brand-period">.</span></span>
        </a>

        <div className="sidebar-label">WORKSPACE</div>
        <nav className="primary-nav" aria-label="Main navigation">
          {navigation.map((item) => (
            <a
              className={`nav-link${item.active ? ' active' : ''}`}
              href={item.href}
              key={item.label}
              aria-label={item.label}
              aria-current={item.active ? 'page' : undefined}
              onClick={(event) => handleNavClick(event, item)}
            >
              <Icon name={item.icon} />
              <span>{item.label}</span>
            </a>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <a className="nav-link" href="#settings" aria-label="Settings">
            <Icon name="settings" />
            <span>Settings</span>
          </a>
          <div className="sidebar-help">
            <div className="help-orb">?</div>
            <div>
              <strong>Need a hand?</strong>
              <span>Visit our help center</span>
            </div>
            <Icon name="chevron" />
          </div>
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
          <div className="breadcrumb"><span>Workspace</span><Icon name="chevron" /><strong>{activeNavLabel}</strong></div>
          <div className="topbar-actions">
            <div className="topbar-user">
              <div className="profile-avatar">{initials}</div>
              <span>{fullName}</span>
            </div>
            <button type="button" className="topbar-signout" onClick={onLogout}>Sign out</button>
          </div>
        </header>
        <div className="page-content">{children}</div>
      </main>
    </div>
  )
}

export default Layout
