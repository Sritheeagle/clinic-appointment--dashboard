function AppointmentCard({ appointment, onStatusChange }) {
  const { id, patient, initials, color, service, provider, time, duration, status } = appointment
  const isCompleted = status === 'Completed'

  return (
    <article className={`appointment-card${isCompleted ? ' appointment-completed' : ''}`}>
      <div className="appointment-time">
        <strong>{time}</strong>
        <span>{duration}</span>
      </div>
      <div className="appointment-patient">
        <div className={`patient-avatar avatar-${color}`}>{initials}</div>
        <div className="patient-details">
          <strong>{patient}</strong>
          <span>{service}</span>
        </div>
      </div>
      <div className="appointment-provider">
        <span className="provider-label">PROVIDER</span>
        <span className="provider-name"><span className="provider-avatar">{provider === 'Dr. James Wilson' ? 'JW' : 'SC'}</span>{provider}</span>
      </div>
      <div className="appointment-status">
        <span className={`status-badge status-${status.toLowerCase()}`}>
          <span className="status-dot" />{status}
        </span>
      </div>
      <div className="appointment-actions">
        {!isCompleted && (
          <button
            type="button"
            className={`action-button confirm-button${status === 'Confirmed' ? ' action-current' : ''}`}
            onClick={() => onStatusChange(id, 'Confirmed')}
            disabled={status === 'Confirmed'}
          >
            {status === 'Confirmed' ? 'Confirmed' : 'Confirm'}
          </button>
        )}
        <button
          type="button"
          className={`action-button complete-button${isCompleted ? ' action-current' : ''}`}
          onClick={() => onStatusChange(id, 'Completed')}
          disabled={isCompleted}
        >
          {isCompleted ? 'Completed' : 'Complete'}
        </button>
      </div>
    </article>
  )
}

export default AppointmentCard
