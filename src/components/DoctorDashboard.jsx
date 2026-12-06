import QueuePortal from './QueuePortal.jsx'

function DoctorDashboard({ user, view = 'dashboard', onNavigate }) {
  return <QueuePortal user={user} view={view} onNavigate={onNavigate} />
}

export default DoctorDashboard
