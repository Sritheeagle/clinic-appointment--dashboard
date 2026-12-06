import { useState } from 'react'
import AppointmentCard from './AppointmentCard.jsx'

const filters = ['All visits', 'Upcoming', 'Completed']

function Dashboard({ appointments, onStatusChange }) {
  const [filter, setFilter] = useState('All visits')
  const confirmedCount = appointments.filter((appointment) => appointment.status === 'Confirmed').length
  const completedCount = appointments.filter((appointment) => appointment.status === 'Completed').length
  const upcomingCount = appointments.filter((appointment) => appointment.status !== 'Completed').length
  const nextAppointment = appointments.find((appointment) => appointment.status !== 'Completed')
  const visibleAppointments = appointments.filter((appointment) => {
    if (filter === 'Upcoming') return appointment.status !== 'Completed'
    if (filter === 'Completed') return appointment.status === 'Completed'
    return true
  })

  return (
    <div className="dashboard" id="overview">
      <section className="welcome-row">
        <div>
          <div className="eyebrow"><span className="eyebrow-dot" /> SUNDAY, DECEMBER 6, 2026</div>
          <h1>Good morning, James <span className="wave" role="img" aria-label="wave">✦</span></h1>
          <p className="welcome-copy">Here&apos;s what&apos;s happening at your clinic today.</p>
        </div>
        <button type="button" className="date-picker">
          <span className="date-icon"><span /><span /></span>
          Today, Dec 6
          <span className="date-caret">⌄</span>
        </button>
      </section>

      <section className="stats-grid" aria-label="Appointment statistics">
        <article className="stat-card stat-card-primary">
          <div className="stat-top">
            <span className="stat-label">Total appointments</span>
            <span className="stat-icon stat-icon-green"><span className="calendar-small" /></span>
          </div>
          <div className="stat-value">{appointments.length}<span className="stat-unit">visits</span></div>
          <div className="stat-foot"><span className="trend-up">↗ 12%</span><span>vs. last week</span></div>
          <div className="stat-sparkline" aria-hidden="true"><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /><i /></div>
        </article>
        <article className="stat-card">
          <div className="stat-top">
            <span className="stat-label">Upcoming visits</span>
            <span className="stat-icon stat-icon-blue"><span className="clock-small" /></span>
          </div>
          <div className="stat-value">{upcomingCount}<span className="stat-unit">visits</span></div>
          <div className="stat-foot"><span className="stat-dot blue-dot" />{nextAppointment ? <>Next one at <strong>{nextAppointment.time}</strong></> : 'No visits remaining'}</div>
          <div className="stat-bar"><span style={{ width: `${appointments.length ? (upcomingCount / appointments.length) * 100 : 0}%` }} /></div>
        </article>
        <article className="stat-card">
          <div className="stat-top">
            <span className="stat-label">Confirmed</span>
            <span className="stat-icon stat-icon-yellow"><span className="check-small">✓</span></span>
          </div>
          <div className="stat-value">{confirmedCount}<span className="stat-unit">visits</span></div>
          <div className="stat-foot"><span className="stat-dot yellow-dot" />Ready for today</div>
          <div className="mini-avatars" aria-label={`${confirmedCount} confirmed appointments`}>
            {appointments.filter((appointment) => appointment.status === 'Confirmed').slice(0, 3).map((appointment) => (
              <span className={`mini-avatar avatar-${appointment.color}`} key={appointment.id}>{appointment.initials}</span>
            ))}
            {confirmedCount > 3 && <span className="avatar-overflow">+{confirmedCount - 3}</span>}
          </div>
        </article>
        <article className="stat-card">
          <div className="stat-top">
            <span className="stat-label">Completed</span>
            <span className="stat-icon stat-icon-purple"><span className="check-small">✓</span></span>
          </div>
          <div className="stat-value">{completedCount}<span className="stat-unit">visits</span></div>
          <div className="stat-foot"><span className="stat-dot purple-dot" />Great work today</div>
          <div className="stat-bar completed-bar"><span style={{ width: `${appointments.length ? (completedCount / appointments.length) * 100 : 0}%` }} /></div>
        </article>
      </section>

      <section className="appointments-section" id="appointments">
        <div className="section-heading">
          <div>
            <div className="section-title-row">
              <h2>Today&apos;s appointments</h2>
              <span className="appointment-total">{appointments.length}</span>
            </div>
            <p>Keep track of your patient visits and schedule.</p>
          </div>
          <button type="button" className="view-calendar">
            <span className="calendar-button-icon">▦</span> View calendar
          </button>
        </div>

        <div className="appointment-toolbar">
          <div className="filter-tabs" role="group" aria-label="Filter appointments">
            {filters.map((item) => (
              <button
                type="button"
                aria-pressed={filter === item}
                className={`filter-tab${filter === item ? ' selected' : ''}`}
                key={item}
                onClick={() => setFilter(item)}
              >
                {item}
                {item === 'Upcoming' && <span className="filter-count">{upcomingCount}</span>}
                {item === 'Completed' && <span className="filter-count">{completedCount}</span>}
              </button>
            ))}
          </div>
          <button type="button" className="sort-button">
            <span className="sort-icon">↕</span> Sort by: <strong>Time</strong>
          </button>
        </div>

        <div className="appointment-list">
          {visibleAppointments.length > 0 ? visibleAppointments.map((appointment) => (
            <AppointmentCard
              appointment={appointment}
              key={appointment.id}
              onStatusChange={onStatusChange}
            />
          )) : (
            <div className="empty-state">
              <span className="empty-check">✓</span>
              <strong>All caught up</strong>
              <span>No appointments in this list right now.</span>
            </div>
          )}
        </div>
        <div className="list-footer">
          <span>Showing <strong>{visibleAppointments.length}</strong> of <strong>{appointments.length}</strong> appointments</span>
          <button type="button" className="load-more">View all appointments <span>→</span></button>
        </div>
      </section>
    </div>
  )
}

export default Dashboard
