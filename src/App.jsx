import { useEffect, useState } from 'react'
import Layout from './components/Layout.jsx'
import Dashboard from './components/Dashboard.jsx'
import './App.css'

const initialAppointments = [
  {
    id: 1,
    patient: 'Olivia Rhye',
    initials: 'OR',
    color: 'lavender',
    service: 'Dental cleaning',
    provider: 'Dr. James Wilson',
    time: '09:00 AM',
    duration: '30 min',
    status: 'Confirmed',
  },
  {
    id: 2,
    patient: 'Phoenix Baker',
    initials: 'PB',
    color: 'peach',
    service: 'Annual check-up',
    provider: 'Dr. Sophia Chen',
    time: '09:45 AM',
    duration: '45 min',
    status: 'Pending',
  },
  {
    id: 3,
    patient: 'Lana Steiner',
    initials: 'LS',
    color: 'blue',
    service: 'Dermatology consult',
    provider: 'Dr. James Wilson',
    time: '10:30 AM',
    duration: '30 min',
    status: 'Pending',
  },
  {
    id: 4,
    patient: 'Demi Wilkinson',
    initials: 'DW',
    color: 'rose',
    service: 'Follow-up visit',
    provider: 'Dr. Sophia Chen',
    time: '11:15 AM',
    duration: '20 min',
    status: 'Completed',
  },
  {
    id: 5,
    patient: 'Candice Wu',
    initials: 'CW',
    color: 'mint',
    service: 'Eye examination',
    provider: 'Dr. James Wilson',
    time: '01:00 PM',
    duration: '40 min',
    status: 'Confirmed',
  },
]

function getInitialAppointments() {
  const savedAppointments =
    window.localStorage.getItem('clinic_appointments') ??
    window.localStorage.getItem('clinic-appointments')
  return savedAppointments ? JSON.parse(savedAppointments) : initialAppointments
}

function App() {
  const [appointments, setAppointments] = useState(getInitialAppointments)

  useEffect(() => {
    window.localStorage.setItem('clinic_appointments', JSON.stringify(appointments))
  }, [appointments])

  const updateAppointmentStatus = (id, status) => {
    setAppointments((currentAppointments) =>
      currentAppointments.map((appointment) =>
        appointment.id === id ? { ...appointment, status } : appointment,
      ),
    )
  }

  return (
    <Layout>
      <Dashboard
        appointments={appointments}
        onStatusChange={updateAppointmentStatus}
      />
    </Layout>
  )
}

export default App
