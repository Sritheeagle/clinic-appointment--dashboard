import { useCallback, useEffect, useRef, useState } from 'react'
import { api, getCachedApi } from '../api.js'
import { getSavedLanguage, t } from '../i18n.js'

const refreshIntervalMs = 5_000
const customTemplatesStorageKey = 'clinic_custom_rx_templates'
const defaultPrescriptionTemplates = [
  {
    id: 'viral-fever',
    name: 'Viral Fever / Cold',
    symptoms: 'Fever, body ache, sore throat',
    diagnosis: 'Acute viral upper respiratory infection',
    prescriptions: 'Tab Paracetamol 500mg - 1 tab SOS/TID after food x 3 days\nTab Cetirizine 10mg - 1 tab at night x 5 days',
    notes: 'Oral hydration and rest; review if fever persists past 3 days.',
  },
  {
    id: 'dental-pain',
    name: 'Dental Pain / Caries',
    symptoms: 'Toothache and sensitivity to hot/cold',
    diagnosis: 'Dental caries',
    prescriptions: 'Tab Ibuprofen 400mg - 1 tab BID after food x 3 days\nCap Amoxicillin 500mg - 1 cap TID x 5 days',
    notes: 'Warm saline gargle twice daily; follow up for dental restoration.',
  },
  {
    id: 'skin-allergy',
    name: 'Allergic Dermatitis',
    symptoms: 'Itching and localized skin rash',
    diagnosis: 'Allergic contact dermatitis',
    prescriptions: 'Tab Levocetirizine 5mg - 1 tab HS x 5 days\nMometasone 0.1% cream - apply thin layer OD x 7 days',
    notes: 'Avoid harsh soaps or topical irritants.',
  },
  {
    id: 'acidity',
    name: 'Gastritis / Acidity',
    symptoms: 'Epigastric burning and nausea after meals',
    diagnosis: 'Acute gastritis',
    prescriptions: 'Cap Pantoprazole 40mg - 1 cap before breakfast x 7 days\nSyrup Mucaine Gel - 10ml TID before meals',
    notes: 'Avoid spicy and oily foods.',
  },
]

function loadCustomTemplates() {
  try {
    const saved = window.localStorage.getItem(customTemplatesStorageKey)
    const parsed = saved ? JSON.parse(saved) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

const emptyRecord = {
  symptoms: '',
  diagnosis: '',
  prescriptions: '',
  notes: '',
  followUpDate: '',
}

function formatTime(value, timeZone) {
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(value))
}

function formatDate(value) {
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeZone: 'UTC' }).format(new Date(value))
}

function getPatientDisplayName(appointment) {
  if (appointment.dependant?.fullName) return appointment.dependant.fullName
  return `${appointment.patient.firstName} ${appointment.patient.lastName}`.trim()
}

function QueuePortal({ user, view = 'dashboard', onNavigate }) {
  const [queue, setQueue] = useState(() => getCachedApi('/api/queue/today', 15_000)?.queue ?? [])
  const [pendingHolds, setPendingHolds] = useState(() => getCachedApi('/api/queue/today', 15_000)?.pendingHolds ?? [])
  const [doctorSessions, setDoctorSessions] = useState(() => getCachedApi('/api/queue/today', 15_000)?.doctorSessions ?? {})
  const [completedVisits, setCompletedVisits] = useState(() => getCachedApi('/api/queue/today', 15_000)?.completedVisits ?? [])
  const [upcomingQueue, setUpcomingQueue] = useState(() => getCachedApi('/api/queue/today', 15_000)?.upcomingQueue ?? [])
  const [helpDeskTickets, setHelpDeskTickets] = useState([])
  const [resolvingTicketId, setResolvingTicketId] = useState('')
  const [doctor, setDoctor] = useState(() => (user.role === 'DOCTOR' ? getCachedApi('/api/doctors/me', 30_000)?.doctor ?? null : null))
  const [loading, setLoading] = useState(() => !getCachedApi('/api/queue/today', 15_000))
  const [queueFilter, setQueueFilter] = useState('all')
  const [timeZone, setTimeZone] = useState(() => getCachedApi('/api/queue/today', 15_000)?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone)
  const [refreshedAt, setRefreshedAt] = useState(() => getCachedApi('/api/queue/today', 15_000)?.refreshedAt ?? '')
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [historyByPatientId, setHistoryByPatientId] = useState({})
  const [historyOpenPatientId, setHistoryOpenPatientId] = useState('')
  const [historyLoadingId, setHistoryLoadingId] = useState('')
  const [recordAppointment, setRecordAppointment] = useState(null)
  const [recordForm, setRecordForm] = useState(emptyRecord)
  const [recordBusy, setRecordBusy] = useState(false)
  const [returningPatientAlert, setReturningPatientAlert] = useState('')
  const [callingNext, setCallingNext] = useState(false)
  const [callNextNotice, setCallNextNotice] = useState('')
  const [sessionBusy, setSessionBusy] = useState(false)
  const [lang, setLang] = useState(() => getSavedLanguage())
  const [elapsedTickMs, setElapsedTickMs] = useState(() => Date.now())
  const [walkInOpen, setWalkInOpen] = useState(false)
  const [doctorsCatalog, setDoctorsCatalog] = useState([])
  const [patientQuery, setPatientQuery] = useState('')
  const [patientMatches, setPatientMatches] = useState([])
  const [selectedPatient, setSelectedPatient] = useState(null)
  const [walkInForm, setWalkInForm] = useState(() => ({
    firstName: '',
    lastName: '',
    phone: '',
    gender: 'Female',
    age: '30',
    doctorId: '',
    date: new Date().toISOString().slice(0, 10),
    slotTime: '',
    walkInMode: 'RESERVED_SLOT',
    source: 'WALKIN',
    paymentMethod: 'CASH',
    amountInr: '',
    waiverReason: '',
    healthIssue: '',
  }))
  const [walkInSlots, setWalkInSlots] = useState([])
  const [walkInBusy, setWalkInBusy] = useState(false)
  const [receiptData, setReceiptData] = useState(null)
  const [outageSheet, setOutageSheet] = useState(null)
  const [customTemplates, setCustomTemplates] = useState(() => loadCustomTemplates())
  const [templateNameDraft, setTemplateNameDraft] = useState('')
  const [dictationField, setDictationField] = useState('symptoms')
  const [isDictating, setIsDictating] = useState(false)
  const [dictationStatus, setDictationStatus] = useState('')
  const recognitionRef = useRef(null)
  const lastRefreshAtRef = useRef(0)
  const hasQueueDataRef = useRef(Boolean(getCachedApi('/api/queue/today', 15_000)))

  const prescriptionTemplates = [...defaultPrescriptionTemplates, ...customTemplates]

  useEffect(() => {
    const onLang = (event) => setLang(event.detail === 'te' ? 'te' : 'en')
    window.addEventListener('carepoint:lang', onLang)
    const tickTimer = setInterval(() => setElapsedTickMs(Date.now()), 15_000)
    return () => {
      window.removeEventListener('carepoint:lang', onLang)
      clearInterval(tickTimer)
    }
  }, [])

  const refresh = useCallback(async ({ usePrefetchCache = false } = {}) => {
    const requests = [
      api('/api/queue/today', usePrefetchCache ? { cacheTtlMs: 4_000 } : undefined),
      user.role === 'STAFF'
        ? api('/api/help-desk').catch(() => ({ tickets: [] }))
        : Promise.resolve(null),
      ['STAFF', 'ADMIN'].includes(user.role)
        ? api('/api/specialties', { cacheTtlMs: 30_000 }).catch(() => null)
        : Promise.resolve(null),
    ]
    const [data, helpDeskData, specialtiesData] = await Promise.all(requests)
    hasQueueDataRef.current = true
    setQueue(data.queue)
    setPendingHolds(data.pendingHolds ?? [])
    setDoctorSessions(data.doctorSessions ?? {})
    setCompletedVisits(data.completedVisits ?? [])
    setUpcomingQueue(data.upcomingQueue ?? [])
    if (helpDeskData?.tickets) {
      setHelpDeskTickets(helpDeskData.tickets)
    }
    if (specialtiesData?.specialties?.length) {
      const dateKey = new Date().toISOString().slice(0, 10)
      const slotGroups = await Promise.all(
        specialtiesData.specialties.map((spec) =>
          api(`/api/slots?specialtyId=${encodeURIComponent(spec.id)}&date=${encodeURIComponent(dateKey)}`)
            .then((res) => (res.doctors ?? []).map((doc) => ({
              id: doc.doctorId,
              specialtyId: spec.id,
              specialtyName: spec.name,
              user: { firstName: doc.doctorName?.replace(/^Dr\.\s*/i, '') || 'Doctor', lastName: '' },
              availableSlots: doc.availableSlots ?? [],
            })))
            .catch(() => []),
        ),
      )
      const flattened = slotGroups.flat()
      setDoctorsCatalog(flattened)
      setWalkInForm((current) => {
        if (current.doctorId || flattened.length === 0) return current
        return {
          ...current,
          doctorId: flattened[0].id,
          slotTime: flattened[0].availableSlots[0]?.startTime ?? '',
        }
      })
      setWalkInSlots(flattened[0]?.availableSlots ?? [])
    }
    setRefreshedAt(data.refreshedAt)
    setTimeZone(data.timeZone)
    lastRefreshAtRef.current = Date.now()
  }, [user.role])

  useEffect(() => {
    let active = true
    let timer

    const initialRequests = []
    if (view !== 'settings' || !hasQueueDataRef.current) {
      initialRequests.push(refresh({ usePrefetchCache: true }))
    }
    if (user.role === 'DOCTOR') {
      initialRequests.push(
        api('/api/doctors/me', { force: true }).then((data) => {
          if (active) setDoctor(data.doctor)
        }),
      )
    }

    Promise.all(initialRequests)
      .catch((requestError) => {
        if (active) setError(requestError.message)
      })
      .finally(() => {
        if (active) setLoading(false)
      })

    if (view === 'settings') {
      return () => {
        active = false
        if (recognitionRef.current) {
          recognitionRef.current.stop()
          recognitionRef.current = null
        }
      }
    }

    const pollQueue = async () => {
      if (active && document.visibilityState === 'visible') {
        try {
          await refresh()
        } catch (requestError) {
          if (active) setError(requestError.message)
        }
      }

      if (active) timer = setTimeout(pollQueue, refreshIntervalMs)
    }

    const onVisibilityChange = () => {
      if (
        active
        && document.visibilityState === 'visible'
        && Date.now() - lastRefreshAtRef.current >= 3_000
      ) {
        refresh().catch(() => undefined)
      }
    }

    timer = setTimeout(pollQueue, refreshIntervalMs)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (recognitionRef.current) {
        recognitionRef.current.stop()
        recognitionRef.current = null
      }
    }
  }, [refresh, user.role, view])

  async function callNextPatient() {
    setCallingNext(true)
    setError('')
    setCallNextNotice('')
    try {
      const result = await api('/api/doctor/call-next', { method: 'POST' })
      const called = result.appointment
      const patientLabel = getPatientDisplayName(called)
      const emergencyPrefix = called.isEmergency ? '[EMERGENCY] ' : ''
      setCallNextNotice(
        result.whatsappSent
          ? `${emergencyPrefix}Called Token #${called.tokenNumber} (${patientLabel}) — WhatsApp room alert sent.`
          : `${emergencyPrefix}Called Token #${called.tokenNumber} (${patientLabel}) — moved to waiting queue${result.whatsappError ? ` (WhatsApp note: ${result.whatsappError})` : ''}.`,
      )
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setCallingNext(false)
    }
  }

  async function resolveHelpDeskTicket(ticketId) {
    setResolvingTicketId(ticketId)
    setError('')
    try {
      await api(`/api/help-desk/${ticketId}/resolve`, { method: 'PATCH' })
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setResolvingTicketId('')
    }
  }

  function applyPrescriptionTemplate(template) {
    setRecordForm((current) => ({
      ...current,
      symptoms: template.symptoms || current.symptoms,
      diagnosis: template.diagnosis || current.diagnosis,
      prescriptions: template.prescriptions || current.prescriptions,
      notes: template.notes || current.notes,
    }))
    setDictationStatus(`Applied "${template.name}" template.`)
  }

  function saveCustomPrescriptionTemplate() {
    const cleanName = templateNameDraft.trim() || recordForm.diagnosis.trim()
    if (!cleanName) {
      setDictationStatus('Enter a template name or diagnosis before saving a custom template.')
      return
    }
    const nextTemplate = {
      id: `custom-${Date.now()}`,
      name: cleanName.slice(0, 48),
      symptoms: recordForm.symptoms,
      diagnosis: recordForm.diagnosis,
      prescriptions: recordForm.prescriptions,
      notes: recordForm.notes,
    }
    const updated = [...customTemplates.filter((entry) => entry.name.toLowerCase() !== nextTemplate.name.toLowerCase()), nextTemplate]
    setCustomTemplates(updated)
    setTemplateNameDraft('')
    try {
      window.localStorage.setItem(customTemplatesStorageKey, JSON.stringify(updated))
    } catch {
      // Ignore storage quota errors cleanly
    }
    setDictationStatus(`Saved custom template "${nextTemplate.name}".`)
  }

  function toggleVoiceDictation() {
    if (isDictating && recognitionRef.current) {
      recognitionRef.current.stop()
      setIsDictating(false)
      setDictationStatus('Voice dictation stopped.')
      return
    }

    const SpeechRecognitionCtor = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SpeechRecognitionCtor) {
      setDictationStatus('Voice dictation is unavailable in this browser; please type directly.')
      return
    }

    const recognition = new SpeechRecognitionCtor()
    recognition.lang = 'en-IN'
    recognition.continuous = true
    recognition.interimResults = false

    recognition.onresult = (event) => {
      const parts = []
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        if (event.results[i].isFinal) {
          parts.push(event.results[i][0].transcript.trim())
        }
      }
      const transcript = parts.join(' ').trim()
      if (transcript) {
        setRecordForm((current) => ({
          ...current,
          [dictationField]: current[dictationField] ? `${current[dictationField]} ${transcript}` : transcript,
        }))
        setDictationStatus(`Added voice text to ${dictationField}.`)
      }
    }

    recognition.onerror = (event) => {
      setIsDictating(false)
      setDictationStatus(`Voice dictation error: ${event.error || 'microphone unavailable'}.`)
    }

    recognition.onend = () => {
      setIsDictating(false)
      recognitionRef.current = null
    }

    recognitionRef.current = recognition
    recognition.start()
    setIsDictating(true)
    setDictationStatus(`Listening for ${dictationField}…`)
  }

  async function changeDoctorSession(nextStatus) {
    setSessionBusy(true)
    setError('')
    try {
      await api('/api/doctor/session/status', {
        method: 'POST',
        body: JSON.stringify({ status: nextStatus }),
      })
      setCallNextNotice(`Doctor session marked ${nextStatus}.`)
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setSessionBusy(false)
    }
  }

  async function skipPatient(appointment) {
    setBusyId(appointment.id)
    setError('')
    try {
      const result = await api(`/api/appointments/${appointment.id}/skip`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Skipped during active OP call' }),
      })
      setCallNextNotice(`Skipped #${appointment.tokenNumber} (${getPatientDisplayName(appointment)}) — grace window active until ${result.graceExpiresAt ? formatTime(result.graceExpiresAt, timeZone) : 'clinic threshold'}.`)
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function requeuePatient(appointment) {
    setBusyId(appointment.id)
    setError('')
    try {
      const result = await api(`/api/appointments/${appointment.id}/requeue`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'Patient returned to clinic' }),
      })
      setCallNextNotice(
        result.withinGrace
          ? `Requeued #${appointment.tokenNumber} within grace period.`
          : `Requeued #${appointment.tokenNumber} fairly behind checked-in waiting patients.`,
      )
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function searchWalkInPatients(queryText) {
    setPatientQuery(queryText)
    if (queryText.trim().length < 2) {
      setPatientMatches([])
      return
    }
    try {
      const res = await api(`/api/reception/patients/search?q=${encodeURIComponent(queryText.trim())}`)
      const combined = [
        ...(res.profiles ?? []).map((p) => ({
          id: p.id,
          patientProfileId: p.id,
          userId: p.accountUserId ?? null,
          fullName: p.fullName,
          firstName: p.fullName?.split(/\s+/)[0] || p.fullName,
          lastName: p.fullName?.split(/\s+/).slice(1).join(' ') || '',
          phone: p.contactPhone ?? '',
        })),
        ...(res.accounts ?? []).map((a) => ({
          id: a.userId,
          patientProfileId: null,
          userId: a.userId,
          fullName: a.fullName,
          firstName: a.fullName?.split(/\s+/)[0] || a.fullName,
          lastName: a.fullName?.split(/\s+/).slice(1).join(' ') || '',
          phone: a.phone ?? '',
        })),
      ]
      setPatientMatches(combined)
    } catch {
      setPatientMatches([])
    }
  }

  async function loadWalkInSlots(doctorId, date) {
    const docEntry = doctorsCatalog.find((d) => d.id === doctorId)
    if (!docEntry?.specialtyId || !date) {
      setWalkInSlots([])
      return
    }
    try {
      const data = await api(`/api/slots?specialtyId=${encodeURIComponent(docEntry.specialtyId)}&date=${encodeURIComponent(date)}`)
      const matchedDoc = (data.doctors ?? []).find((d) => d.doctorId === doctorId)
      const available = matchedDoc?.availableSlots ?? []
      setWalkInSlots(available)
      setWalkInForm((current) => ({ ...current, slotTime: available[0]?.startTime ?? '' }))
    } catch {
      setWalkInSlots([])
    }
  }

  async function submitWalkInBooking(event) {
    event.preventDefault()
    setWalkInBusy(true)
    setError('')
    try {
      const fullName = selectedPatient?.fullName
        || `${walkInForm.firstName.trim()} ${walkInForm.lastName.trim()}`.trim()
      if (!selectedPatient && !walkInForm.firstName.trim()) {
        throw new Error('Enter patient first name or select an existing patient.')
      }
      const docEntry = doctorsCatalog.find((d) => d.id === walkInForm.doctorId) ?? doctorsCatalog[0]
      if (!docEntry?.specialtyId) {
        throw new Error('Select a doctor before creating a walk-in OP.')
      }

      const useDedicatedWalkInQueue = walkInForm.source === 'WALKIN' && walkInForm.walkInMode === 'WALKIN_QUEUE'
      const selectedSlot = useDedicatedWalkInQueue
        ? undefined
        : (walkInForm.slotTime || walkInSlots[0]?.startTime)
      if (!useDedicatedWalkInQueue && !selectedSlot) {
        throw new Error('No open scheduled slot on this date. Switch to Dedicated Walk-In Queue or pick another date.')
      }
      const booking = await api('/api/reception/bookings', {
        method: 'POST',
        body: JSON.stringify({
          ...(selectedPatient?.userId ? { patientUserId: selectedPatient.userId } : {}),
          ...(selectedPatient?.patientProfileId ? { patientProfileId: selectedPatient.patientProfileId } : {}),
          fullName,
          ...(walkInForm.phone.trim() ? { contactPhone: walkInForm.phone.trim() } : {}),
          gender: walkInForm.gender,
          age: Number(walkInForm.age) || 30,
          specialtyId: docEntry.specialtyId,
          doctorId: docEntry.id,
          appointmentDate: walkInForm.date,
          ...(selectedSlot ? { startTime: selectedSlot } : {}),
          source: walkInForm.source === 'PHONE' ? 'PHONE' : 'WALKIN',
          ...(walkInForm.source === 'WALKIN' ? { walkInMode: walkInForm.walkInMode } : {}),
          paymentMethod: walkInForm.paymentMethod,
          waiverReason: walkInForm.waiverReason || undefined,
          healthIssue: walkInForm.healthIssue || 'Walk-in OP consultation',
          idempotencyKey: `desk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        }),
      })
      setCallNextNotice(`Desk booking created: Token #${booking.appointment.tokenNumber ?? 'HOLD'} (${booking.appointment.status}).`)
      setWalkInOpen(false)
      setSelectedPatient(null)
      setPatientQuery('')
      setPatientMatches([])
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setWalkInBusy(false)
    }
  }

  async function collectDeskPayment(appointment, method = 'CASH') {
    setBusyId(appointment.id)
    setError('')
    try {
      const res = await api(`/api/reception/payments/${appointment.id}/collect`, {
        method: 'POST',
        body: JSON.stringify({ method }),
      })
      setCallNextNotice(`Recorded ${method.replaceAll('_', ' ')} — Token #${res.appointment.tokenNumber} confirmed (Receipt: ${res.payment.receiptNumber}).`)
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function openReceipt(appointmentId) {
    setBusyId(appointmentId)
    setError('')
    try {
      const data = await api(`/api/reception/receipt/${appointmentId}`)
      setReceiptData(data.receipt)
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function loadOutageSheet() {
    setError('')
    try {
      const data = await api('/api/reception/outage-sheet')
      setOutageSheet(data)
    } catch (requestError) {
      setError(requestError.message)
    }
  }

  async function changeStatus(appointment, status) {
    setBusyId(appointment.id)
    setError('')
    try {
      await api(`/api/appointments/${appointment.id}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      })
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setBusyId('')
    }
  }

  async function changeAvailability(event) {
    const isAvailable = event.target.checked
    try {
      const data = await api('/api/doctors/me/availability', {
        method: 'PATCH',
        body: JSON.stringify({ isAvailable }),
      })
      setDoctor((current) => ({ ...current, ...data.doctor }))
    } catch (requestError) {
      setError(requestError.message)
      event.target.checked = !isAvailable
    }
  }

  async function toggleHistory(appointment) {
    const patientId = appointment.patient.id

    if (historyOpenPatientId === patientId) {
      setHistoryOpenPatientId('')
      return
    }

    setHistoryOpenPatientId(patientId)
    if (Object.hasOwn(historyByPatientId, patientId)) return

    setHistoryLoadingId(patientId)
    setError('')
    try {
      const data = await api(`/api/doctor/patient-history/${patientId}`)
      setHistoryByPatientId((current) => ({ ...current, [patientId]: data.records }))
    } catch (requestError) {
      setError(requestError.message)
      setHistoryOpenPatientId('')
    } finally {
      setHistoryLoadingId('')
    }
  }

  async function saveVisitRecord(event) {
    event.preventDefault()
    if (!recordAppointment) return

    setRecordBusy(true)
    setError('')
    try {
      const isEdit = recordAppointment.status === 'COMPLETED'
      const result = await api(
        isEdit ? `/api/doctor/records/${recordAppointment.id}` : '/api/doctor/records',
        {
          method: isEdit ? 'PUT' : 'POST',
          body: JSON.stringify({
            appointmentId: recordAppointment.id,
            ...recordForm,
            followUpDate: recordForm.followUpDate || null,
          }),
        },
      )
      setHistoryByPatientId((current) => {
        const updated = { ...current }
        delete updated[recordAppointment.patient.id]
        return updated
      })
      setRecordAppointment(null)
      setRecordForm(emptyRecord)
      setDictationStatus('')
      if (recognitionRef.current) {
        recognitionRef.current.stop()
        recognitionRef.current = null
      }
      setIsDictating(false)
      setReturningPatientAlert(
        result.returningPatient
          ? 'Returning patient: a visit was recorded within the last 7 days.'
          : '',
      )
      await refresh()
    } catch (requestError) {
      setError(requestError.message)
    } finally {
      setRecordBusy(false)
    }
  }

  const filteredQueue = queueFilter === 'all'
    ? queue
    : queue.filter((appointment) => appointment.status === queueFilter)
  const inConsultationCount = queue.filter((appointment) => appointment.status === 'IN_CONSULTATION').length

  if (view === 'settings') {
    const weekDays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    return (
      <div className="portal-page" id="settings">
        <header className="portal-heading">
          <div>
            <p className="eyebrow">{user.role === 'DOCTOR' ? 'DOCTOR SETTINGS' : 'STAFF SETTINGS'}</p>
            <h1>Workspace settings</h1>
            <p>Manage availability, inspect credentials, view OP hours, and export records.</p>
          </div>
          <div className="queue-heading-actions">
            {onNavigate && (
              <button
                type="button"
                className="portal-secondary-button"
                onClick={() => onNavigate(user.role === 'DOCTOR' ? '/doctor/dashboard' : '/appointments')}
              >
                Back to dashboard
              </button>
            )}
            {user.role === 'DOCTOR' && (
              <a className="portal-secondary-button" href="/api/doctor/export">Export records (CSV)</a>
            )}
          </div>
        </header>

        {error && <div className="portal-error" role="alert">{error}</div>}

        <div className="admin-grid">
          <section className="portal-card">
            <div className="portal-section-heading">
              <div>
                <h2>Account &amp; availability</h2>
                <p>{doctor ? `${doctor.specialty.name} · ${doctor.isAvailable ? 'Available for OPs' : 'Unavailable'}` : user.email}</p>
              </div>
              {doctor && (
                <label className="availability-toggle" htmlFor="doctor-settings-available">
                  <input id="doctor-settings-available" name="doctorAvailable" type="checkbox" checked={doctor.isAvailable} onChange={changeAvailability} />
                  Available for appointments
                </label>
              )}
            </div>
            <div className="admin-list">
              <div className="admin-list-row">
                <div>
                  <strong>Practitioner</strong>
                  <span>{user.firstName} {user.lastName}</span>
                </div>
              </div>
              <div className="admin-list-row">
                <div>
                  <strong>Login email</strong>
                  <span>{user.email}</span>
                  <small>Need a password reset? Use &ldquo;Forgot password?&rdquo; on the Doctor Login screen to alert the admin.</small>
                </div>
              </div>
            </div>
          </section>

          <section className="portal-card">
            <div className="portal-section-heading">
              <div>
                <h2>Assigned OP hours</h2>
                <p>Weekly clinic consultation windows set by administration.</p>
              </div>
            </div>
            {doctor && (
              <div className="admin-list">
                {doctor.schedules.length === 0 ? (
                  <p className="portal-empty">No weekly schedule configured yet. Contact your clinic administrator.</p>
                ) : doctor.schedules.map((schedule) => (
                  <div className="admin-list-row" key={schedule.dayOfWeek}>
                    <div>
                      <strong>{weekDays[schedule.dayOfWeek]}</strong>
                      <span>
                        {new Date(schedule.startTime).toISOString().slice(11, 16)}–{new Date(schedule.endTime).toISOString().slice(11, 16)}
                        {' · '}Slot: {schedule.slotDurationMinutes} min
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>
    )
  }

  return (
    <div className="portal-page" id="overview">
      <header className="portal-heading">
        <div>
          <p className="eyebrow">{user.role === 'DOCTOR' ? 'DOCTOR PORTAL' : 'RECEPTION & STAFF PORTAL'}</p>
          <h1>{view === 'queue' ? 'Active patient queue' : user.role === 'DOCTOR' ? 'Doctor dashboard' : 'Reception & Queue Desk'}</h1>
          <p>Queue updates refresh every 5 seconds. Status changes are saved immediately.</p>
        </div>
        <div className="queue-heading-actions">
          {user.role === 'DOCTOR' && (
            <>
              <button
                type="button"
                className="portal-primary-button"
                disabled={callingNext || inConsultationCount > 0 || !queue.some((entry) => ['CONFIRMED', 'IN_QUEUE'].includes(entry.status))}
                onClick={callNextPatient}
              >
                {callingNext ? 'Calling next…' : 'Call Next Patient'}
              </button>
              <a className="portal-secondary-button" href="/api/doctor/export">Export to Excel/CSV</a>
            </>
          )}
          {['STAFF', 'ADMIN'].includes(user.role) && (
            <>
              <button
                type="button"
                className="portal-primary-button"
                onClick={() => {
                  const next = !walkInOpen
                  setWalkInOpen(next)
                  if (next && walkInForm.doctorId) {
                    loadWalkInSlots(walkInForm.doctorId, walkInForm.date)
                  }
                }}
              >
                {walkInOpen ? 'Close Desk Booking' : t('walkInBooking', lang)}
              </button>
              <button
                type="button"
                className="portal-secondary-button"
                onClick={loadOutageSheet}
              >
                {t('outageSheet', lang)}
              </button>
            </>
          )}
          {doctor && (
            <label className="availability-toggle" htmlFor="doctor-dashboard-available">
              <input id="doctor-dashboard-available" name="doctorAvailable" type="checkbox" checked={doctor.isAvailable} onChange={changeAvailability} />
              Available for appointments
            </label>
          )}
        </div>
      </header>

      {user.role === 'DOCTOR' && doctor && (() => {
        const sessionInfo = doctorSessions[doctor.id]
        const sessionStatus = sessionInfo?.status ?? 'NOT_STARTED'
        const activeConsult = queue.find((entry) => entry.status === 'IN_CONSULTATION')
        const nextEligible = queue.find((entry) => ['CONFIRMED', 'IN_QUEUE'].includes(entry.status))
        return (
          <section className="portal-card session-attendance-bar" aria-label="Doctor session status & next up">
            <div className="portal-section-heading">
              <div>
                <h2>
                  Session: <span className={`status-badge status-${sessionStatus === 'ONLINE' ? 'confirmed' : sessionStatus === 'CANCELLED' ? 'cancelled' : 'pending'}`}>{sessionStatus.replaceAll('_', ' ')}</span>
                  {sessionInfo?.delayMinutes > 0 && <span className="delay-pill">+{sessionInfo.delayMinutes}m delay</span>}
                </h2>
                <p>
                  {sessionInfo?.actualStartAt
                    ? `Started at ${formatTime(sessionInfo.actualStartAt, timeZone)}`
                    : sessionInfo?.scheduledStartAt
                      ? `Scheduled for ${formatTime(sessionInfo.scheduledStartAt, timeZone)} — mark Online when ready`
                      : 'Start your session online so waiting ETAs sync across dashboards.'}
                </p>
              </div>
              <div className="queue-actions">
                <button type="button" className="portal-primary-button" disabled={sessionBusy || sessionStatus === 'ONLINE'} onClick={() => changeDoctorSession('ONLINE')}>Start / Online</button>
                <button type="button" className="portal-secondary-button" disabled={sessionBusy || sessionStatus === 'PAUSED'} onClick={() => changeDoctorSession('PAUSED')}>Pause</button>
                <button type="button" className="portal-secondary-button" disabled={sessionBusy || sessionStatus === 'OFFLINE'} onClick={() => changeDoctorSession('OFFLINE')}>Offline</button>
              </div>
            </div>
            <div className="now-next-strip">
              <div className="now-next-box">
                <small>NOW IN CONSULTATION</small>
                <strong>{activeConsult ? `#${activeConsult.tokenNumber} ${getPatientDisplayName(activeConsult)}` : 'None'}</strong>
                {activeConsult?.consultationStartedAt && (
                  <span>{Math.max(1, Math.round((elapsedTickMs - new Date(activeConsult.consultationStartedAt).getTime()) / 60000))} min elapsed</span>
                )}
              </div>
              <div className="now-next-box">
                <small>NEXT ELIGIBLE</small>
                <strong>{nextEligible ? `#${nextEligible.tokenNumber} ${getPatientDisplayName(nextEligible)}` : 'Queue clear'}</strong>
                {nextEligible && <span>{nextEligible.status.replaceAll('_', ' ')} · {nextEligible.source || 'WEB'}</span>}
              </div>
            </div>
          </section>
        )
      })()}

      {walkInOpen && ['STAFF', 'ADMIN'].includes(user.role) && (
        <section className="portal-card" aria-label="Reception walk-in booking">
          <div className="portal-section-heading">
            <div>
              <h2>{t('walkInBooking', lang)}</h2>
              <p>Register walk-in or phone OP without requiring patient email or smartphone.</p>
            </div>
          </div>
          <form className="record-form" onSubmit={submitWalkInBooking}>
            <div className="patient-search-box">
              <label htmlFor="walkin-search">
                Search existing patient (name or phone)
                <input
                  id="walkin-search"
                  type="text"
                  value={patientQuery}
                  placeholder="Type name or phone number..."
                  onChange={(event) => searchWalkInPatients(event.target.value)}
                />
              </label>
              {patientMatches.length > 0 && (
                <div className="patient-match-list">
                  {patientMatches.map((match) => (
                    <button
                      key={match.id}
                      type="button"
                      className={`specialty-choice${selectedPatient?.id === match.id ? ' selected' : ''}`}
                      onClick={() => {
                        setSelectedPatient(match)
                        setWalkInForm((curr) => ({
                          ...curr,
                          firstName: match.firstName,
                          lastName: match.lastName,
                          phone: match.phone || '',
                        }))
                      }}
                    >
                      {match.fullName} {match.phone ? `(${match.phone})` : '(No phone)'}
                    </button>
                  ))}
                </div>
              )}
              {selectedPatient && (
                <p className="portal-success">
                  Selected: <strong>{selectedPatient.fullName}</strong>{' '}
                  <button type="button" className="portal-secondary-button" onClick={() => setSelectedPatient(null)}>Clear</button>
                </p>
              )}
            </div>

            {!selectedPatient && (
              <div className="form-row-grid">
                <label>
                  First name
                  <input type="text" required value={walkInForm.firstName} onChange={(e) => setWalkInForm((c) => ({ ...c, firstName: e.target.value }))} />
                </label>
                <label>
                  Last name
                  <input type="text" value={walkInForm.lastName} onChange={(e) => setWalkInForm((c) => ({ ...c, lastName: e.target.value }))} />
                </label>
                <label>
                  Phone (optional)
                  <input type="text" placeholder="+91..." value={walkInForm.phone} onChange={(e) => setWalkInForm((c) => ({ ...c, phone: e.target.value }))} />
                </label>
                <label>
                  Age
                  <input type="number" min="1" max="120" value={walkInForm.age} onChange={(e) => setWalkInForm((c) => ({ ...c, age: e.target.value }))} />
                </label>
              </div>
            )}

            <div className="form-row-grid">
              <label>
                Doctor
                <select
                  value={walkInForm.doctorId}
                  onChange={(e) => {
                    const nextDoc = e.target.value
                    setWalkInForm((c) => ({ ...c, doctorId: nextDoc }))
                    loadWalkInSlots(nextDoc, walkInForm.date)
                  }}
                >
                  {doctorsCatalog.map((doc) => (
                    <option key={doc.id} value={doc.id}>Dr. {doc.user.firstName} {doc.user.lastName} ({doc.specialtyName})</option>
                  ))}
                </select>
              </label>
              <label>
                Date
                <input
                  type="date"
                  value={walkInForm.date}
                  onChange={(e) => {
                    const nextDate = e.target.value
                    setWalkInForm((c) => ({ ...c, date: nextDate }))
                    loadWalkInSlots(walkInForm.doctorId, nextDate)
                  }}
                />
              </label>
              <label>
                Channel &amp; Slot Mode
                <select
                  value={walkInForm.source === 'PHONE' ? 'PHONE' : walkInForm.walkInMode}
                  onChange={(e) => {
                    const v = e.target.value
                    if (v === 'PHONE') {
                      setWalkInForm((c) => ({ ...c, source: 'PHONE', walkInMode: 'RESERVED_SLOT' }))
                    } else {
                      setWalkInForm((c) => ({ ...c, source: 'WALKIN', walkInMode: v }))
                    }
                  }}
                >
                  <option value="RESERVED_SLOT">Walk-in — Reserve Next Open Slot</option>
                  <option value="WALKIN_QUEUE">Walk-in — Dedicated Walk-in Queue (Separate Cap)</option>
                  <option value="PHONE">Phone Call — Reserve Open Slot</option>
                </select>
              </label>
              <label>
                Payment Mode
                <select value={walkInForm.paymentMethod} onChange={(e) => setWalkInForm((c) => ({ ...c, paymentMethod: e.target.value }))}>
                  <option value="CASH">Cash Collected (Issue Token)</option>
                  <option value="PAY_AT_CLINIC">Pay at Clinic Hold</option>
                  <option value="WAIVED">Authorized Fee Waiver</option>
                </select>
              </label>
              <label>
                {walkInForm.source === 'WALKIN' && walkInForm.walkInMode === 'WALKIN_QUEUE'
                  ? 'Dedicated Walk-In Queue'
                  : `Next Available Slots (${walkInSlots.length} open)`}
                {walkInForm.source === 'WALKIN' && walkInForm.walkInMode === 'WALKIN_QUEUE' ? (
                  <input type="text" readOnly value="Joins clinic walk-in queue without taking a reserved slot" />
                ) : (
                  <select value={walkInForm.slotTime} onChange={(e) => setWalkInForm((c) => ({ ...c, slotTime: e.target.value, walkInMode: 'RESERVED_SLOT' }))}>
                    {walkInSlots.length === 0 ? (
                      <option value="">No scheduled slots remaining — use Dedicated Walk-in Queue</option>
                    ) : walkInSlots.map((slot, idx) => (
                      <option key={slot.startTime} value={slot.startTime}>
                        {formatTime(slot.startTime, timeZone)}{idx === 0 ? ' (Next available)' : ''}
                      </option>
                    ))}
                  </select>
                )}
              </label>
              <label>
                Brief issue / notes
                <input type="text" placeholder="Fever / Checkup" value={walkInForm.healthIssue} onChange={(e) => setWalkInForm((c) => ({ ...c, healthIssue: e.target.value }))} />
              </label>
            </div>

            {walkInForm.paymentMethod === 'WAIVED' && (
              <label>
                Waiver Reason
                <input type="text" required placeholder="Staff / Senior / Follow-up waiver" value={walkInForm.waiverReason} onChange={(e) => setWalkInForm((c) => ({ ...c, waiverReason: e.target.value }))} />
              </label>
            )}

            <div className="queue-actions">
              <button type="submit" className="portal-primary-button" disabled={walkInBusy}>
                {walkInBusy ? 'Creating OP Token…' : 'Create Desk Booking'}
              </button>
            </div>
          </form>
        </section>
      )}

      {receiptData && (
        <section className="portal-card receipt-print-card" role="dialog" aria-label="OP Token and Receipt">
          <div className="portal-section-heading">
            <div>
              <h2>{receiptData.clinicName} — OP Token Receipt</h2>
              <p>Receipt #{receiptData.receiptNumber} · Issued {formatTime(receiptData.issuedAt, timeZone)}</p>
            </div>
            <div className="queue-actions">
              <button type="button" className="portal-primary-button" onClick={() => window.print()}>{t('printReceipt', lang)}</button>
              <button type="button" className="portal-secondary-button" onClick={() => setReceiptData(null)}>Close</button>
            </div>
          </div>
          <div className="receipt-grid">
            <div><strong>Token Number:</strong> #{receiptData.tokenNumber ?? 'PENDING'}</div>
            <div><strong>Patient:</strong> {receiptData.patientName}</div>
            <div><strong>Doctor:</strong> {receiptData.doctorName} ({receiptData.specialty})</div>
            <div><strong>Appointment Time:</strong> {formatDate(receiptData.appointmentDate)} · {formatTime(receiptData.startTime, timeZone)}</div>
            <div><strong>Method:</strong> {receiptData.paymentMethod}</div>
            <div><strong>Amount Paid:</strong> INR {(Number(receiptData.amountPaise || 0) / 100).toFixed(2)}</div>
            <div><strong>Booking Status:</strong> {receiptData.bookingStatus}</div>
            <div><strong>Source:</strong> {receiptData.source}</div>
          </div>
        </section>
      )}

      {outageSheet && (
        <section className="portal-card receipt-print-card" aria-label="Outage fallback sheet">
          <div className="portal-section-heading">
            <div>
              <h2>Paper-First Outage Roster Sheet ({outageSheet.date})</h2>
              <p>Keep pre-numbered emergency tokens ready if connectivity drops; never record card details on paper.</p>
            </div>
            <div className="queue-actions">
              <button type="button" className="portal-primary-button" onClick={() => window.print()}>Print Roster</button>
              <button type="button" className="portal-secondary-button" onClick={() => setOutageSheet(null)}>Close</button>
            </div>
          </div>
          <p className="portal-muted">Emergency guidance: {t('emergencyGuidance', lang)}</p>
          <div className="admin-list">
            {(outageSheet.roster ?? []).map((row) => (
              <div className="admin-list-row" key={row.appointmentId}>
                <div>
                  <strong>#{row.tokenNumber ?? 'HOLD'} · {row.patientName}</strong>
                  <span>{row.doctorName} · {formatTime(row.startTime, timeZone)} · {row.status} · {row.paymentStatus}</span>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {error && <div className="portal-error" role="alert">{error}</div>}
      {callNextNotice && (
        <div className="portal-success" role="status">{callNextNotice}</div>
      )}
      {returningPatientAlert && (
        <div className="portal-success" role="status">{returningPatientAlert}</div>
      )}
      {queue.some((entry) => entry.isEmergency) && (
        <div className="emergency-alert-banner" role="alert">
          <div>
            <strong>EMERGENCY OP ALERT</strong>
            <span>
              {queue.filter((entry) => entry.isEmergency).map((entry) => (
                `#${entry.tokenNumber} ${getPatientDisplayName(entry)}${entry.vitals ? ` (${entry.vitals})` : ''}`
              )).join(' · ')}
            </span>
          </div>
          <span className="status-badge status-emergency">PRIORITY QUEUE</span>
        </div>
      )}
      {helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').length > 0 && (
        <div className="helpdesk-alert-banner" role="status">
          <div>
            <strong>WhatsApp Help Desk Escalations ({helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').length})</strong>
            <div className="helpdesk-ticket-list">
              {helpDeskTickets.filter((ticket) => ticket.status === 'OPEN').map((ticket) => (
                <div className="helpdesk-ticket-item" key={ticket.id}>
                  <span>
                    <strong>{ticket.patientName || ticket.phone}</strong> ({ticket.phone})
                    {ticket.lastMessage ? ` — "${ticket.lastMessage}"` : ''}
                  </span>
                  <button
                    type="button"
                    className="portal-secondary-button"
                    disabled={resolvingTicketId === ticket.id}
                    onClick={() => resolveHelpDeskTicket(ticket.id)}
                  >
                    {resolvingTicketId === ticket.id ? 'Resolving…' : 'Mark Resolved'}
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      <section className="doctor-kpis" aria-label="Doctor today summary">
        <article className="portal-card metric-card">
          <span>Active OP Queue</span>
          <strong>{queue.length + upcomingQueue.length}</strong>
          <small>
            {upcomingQueue.length > 0
              ? `${queue.length} today · ${upcomingQueue.length} upcoming`
              : 'Waiting & confirmed'}
          </small>
        </article>
        <article className="portal-card metric-card">
          <span>In Consultation</span>
          <strong>{inConsultationCount}</strong>
          <small>Active visits now</small>
        </article>
        <article className="portal-card metric-card metric-card-primary">
          <span>Patients Seen Today</span>
          <strong>{completedVisits.length}</strong>
          <small>Completed consultations</small>
        </article>
      </section>

      <section className="portal-card" id="appointments">
        <div className="portal-section-heading">
          <div>
            <h2>Today&apos;s OP queue</h2>
            <p>{filteredQueue.length} active appointment{filteredQueue.length === 1 ? '' : 's'} · Updated {refreshedAt ? formatTime(refreshedAt, timeZone) : '—'}</p>
          </div>
          <div className="queue-heading-actions">
            <div className="history-filter-tabs" role="group" aria-label="Filter queue status">
              {[
                { id: 'all', label: 'All' },
                { id: 'CONFIRMED', label: 'Confirmed' },
                { id: 'IN_QUEUE', label: 'Waiting' },
                { id: 'SKIPPED', label: 'Skipped' },
                { id: 'IN_CONSULTATION', label: 'In consultation' },
              ].map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`specialty-choice${queueFilter === tab.id ? ' selected' : ''}`}
                  onClick={() => setQueueFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <button type="button" className="portal-secondary-button" onClick={() => refresh().catch((requestError) => setError(requestError.message))}>
              Refresh
            </button>
          </div>
        </div>
        {loading ? (
          <div className="queue-list" role="status" aria-label="Loading queue">
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
            <div className="portal-skeleton skeleton-row" aria-hidden="true" />
          </div>
        ) : filteredQueue.length === 0 ? (
          <p className="portal-empty">There are no active appointments in today&apos;s queue.</p>
        ) : (
          <div className="queue-list">
            {filteredQueue.map((appointment) => {
              const status = appointment.status
              const canApprove = status === 'PENDING' && ['STAFF', 'ADMIN'].includes(user.role)
              const canCancelPending = status === 'PENDING' && ['STAFF', 'ADMIN'].includes(user.role)
              const canCheckIn = status === 'CONFIRMED'
              const canStart = status === 'IN_QUEUE' && user.role === 'DOCTOR'
              const canComplete = status === 'IN_CONSULTATION' && user.role === 'DOCTOR'
              const canSkip = ['CONFIRMED', 'IN_QUEUE'].includes(status)
              const canRequeue = status === 'SKIPPED'
              const canNoShow = ['CONFIRMED', 'IN_QUEUE', 'SKIPPED'].includes(status)
              const canCollectCash = ['STAFF', 'ADMIN'].includes(user.role) && ['PENDING', 'PAY_AT_CLINIC'].includes(appointment.paymentStatus)
              const canPrintReceipt = ['STAFF', 'ADMIN'].includes(user.role) && ['CAPTURED', 'CASH_COLLECTED', 'WAIVED'].includes(appointment.paymentStatus)
              const name = getPatientDisplayName(appointment)
              const patientHistory = historyByPatientId[appointment.patient.id]

              return (
                <article className={`queue-row${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
                  <div className="token-number">{appointment.tokenNumber ? `#${appointment.tokenNumber}` : 'HOLD'}</div>
                  <div className="queue-patient">
                    <strong>
                      {name}
                      {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                      {appointment.dependant && <span className="family-badge">Family ({appointment.dependant.relationship})</span>}
                      {appointment.source && <span className="source-badge">{appointment.source}</span>}
                      {appointment.paymentStatus === 'CAPTURED' && <span className="status-badge status-confirmed">Online Paid</span>}
                      {appointment.paymentStatus === 'CASH_COLLECTED' && <span className="status-badge status-confirmed">Cash Paid</span>}
                      {appointment.paymentStatus === 'WAIVED' && <span className="status-badge status-confirmed">Fee Waived</span>}
                      {appointment.paymentStatus === 'PAY_AT_CLINIC' && <span className="status-badge status-pending">Pay at Clinic</span>}
                      {appointment.paymentStatus === 'MISMATCH_REVIEW' && <span className="status-badge status-cancelled">Mismatch Review</span>}
                      {appointment.paymentStatus === 'PENDING' && <span className="status-badge status-pending">Fee Pending</span>}
                      {appointment.paymentStatus === 'FAILED' && <span className="status-badge status-cancelled">Fee Failed</span>}
                      {appointment.skipCount > 0 && <span className="family-badge">Skipped x{appointment.skipCount}</span>}
                      {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
                      {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                    </strong>
                    <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                    {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                    {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
                  </div>
                  <div className="queue-time">
                    <strong>{formatTime(appointment.startTime, timeZone)}</strong>
                    {!['COMPLETED', 'CANCELLED', 'NO_SHOW'].includes(status) && (
                      <span>
                        {status === 'IN_CONSULTATION'
                          ? `${Math.max(1, Math.round((elapsedTickMs - new Date(appointment.consultationStartedAt || appointment.startTime).getTime()) / 60000))} min active`
                          : appointment.etaRangeMin != null && appointment.etaRangeMax != null
                            ? `~${appointment.etaRangeMin}–${appointment.etaRangeMax} min wait`
                            : appointment.waitMinutes === null ? 'Scheduled' : `${appointment.waitMinutes} min estimated wait`}
                      </span>
                    )}
                  </div>
                  <span className={`status-badge status-${status.toLowerCase()}`}>{status.replaceAll('_', ' ')}</span>
                  <div className="queue-actions">
                    {user.role === 'DOCTOR' && (
                      <button
                        type="button"
                        className="portal-secondary-button"
                        aria-expanded={historyOpenPatientId === appointment.patient.id}
                        disabled={historyLoadingId === appointment.patient.id}
                        onClick={() => toggleHistory(appointment)}
                      >
                        {historyLoadingId === appointment.patient.id
                          ? 'Loading…'
                          : historyOpenPatientId === appointment.patient.id ? 'Hide history' : 'View history'}
                      </button>
                    )}
                    {canCollectCash && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => collectDeskPayment(appointment, 'CASH_COLLECTED')}>Collect Cash</button>}
                    {canPrintReceipt && <button type="button" className="portal-secondary-button" disabled={busyId === appointment.id} onClick={() => openReceipt(appointment.id)}>{t('printReceipt', lang)}</button>}
                    {canApprove && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'CONFIRMED')}>Approve</button>}
                    {canCancelPending && <button type="button" className="portal-danger-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'CANCELLED')}>Cancel</button>}
                    {canCheckIn && <button type="button" className="portal-secondary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'IN_QUEUE')}>Check in</button>}
                    {canStart && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'IN_CONSULTATION')}>Start visit</button>}
                    {canSkip && <button type="button" className="portal-secondary-button" disabled={busyId === appointment.id} onClick={() => skipPatient(appointment)}>{t('skipPatient', lang)}</button>}
                    {canRequeue && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => requeuePatient(appointment)}>{t('requeuePatient', lang)}</button>}
                    {canComplete && <button type="button" className="portal-primary-button" disabled={busyId === appointment.id} onClick={() => { setError(''); setRecordForm(emptyRecord); setRecordAppointment(appointment) }}>Record &amp; complete</button>}
                    {canNoShow && <button type="button" className="portal-danger-button" disabled={busyId === appointment.id} onClick={() => changeStatus(appointment, 'NO_SHOW')}>No-show</button>}
                  </div>
                  {historyOpenPatientId === appointment.patient.id && (
                    <div className="queue-row-details">
                      <h3>Medical history</h3>
                      {patientHistory?.length ? patientHistory.map((record) => (
                        <article className="history-record" key={record.id}>
                          <strong>{formatDate(record.appointment.appointmentDate)} · {record.diagnosis}</strong>
                          <span>Symptoms: {record.symptoms}</span>
                          <span>Prescriptions: {record.prescriptions || 'None recorded'}</span>
                          {record.notes && <span>Notes: {record.notes}</span>}
                          <span>Follow-up: {record.followUpDate ? formatDate(record.followUpDate) : 'Not scheduled'}</span>
                          <small>Dr. {record.doctor.user.firstName} {record.doctor.user.lastName}</small>
                        </article>
                      )) : (
                        <p className="portal-empty">
                          {historyLoadingId === appointment.patient.id ? 'Loading records…' : 'No previous visit records.'}
                        </p>
                      )}
                    </div>
                  )}
                  {recordAppointment?.id === appointment.id && (
                    renderConsultationForm(appointment, name, false)
                  )}
                </article>
              )
            })}
          </div>
        )}
      </section>

      {['STAFF', 'ADMIN'].includes(user.role) && pendingHolds.length > 0 && (
        <section className="portal-card" id="pending-holds">
          <div className="portal-section-heading">
            <div>
              <h2>Pending payment holds (not yet tokenized)</h2>
              <p>{pendingHolds.length} temporary unpaid reservation{pendingHolds.length === 1 ? '' : 's'} awaiting online payment or desk cash collection.</p>
            </div>
          </div>
          <div className="queue-list">
            {pendingHolds.map((hold) => (
              <article className="queue-row" key={hold.id}>
                <div className="token-number">HOLD</div>
                <div className="queue-patient">
                  <strong>
                    {getPatientDisplayName(hold)}
                    {hold.source && <span className="source-badge">{hold.source}</span>}
                    <span className="status-badge status-pending">{hold.paymentStatus || 'PENDING'}</span>
                  </strong>
                  <span>{hold.specialty.name} · Dr. {hold.doctor.user.firstName} {hold.doctor.user.lastName} · {formatTime(hold.startTime, timeZone)}</span>
                </div>
                <div className="queue-actions">
                  <button type="button" className="portal-primary-button" disabled={busyId === hold.id} onClick={() => collectDeskPayment(hold, 'CASH')}>Collect Cash</button>
                  <button type="button" className="portal-secondary-button" disabled={busyId === hold.id} onClick={() => collectDeskPayment(hold, 'WAIVED')}>Waive Fee</button>
                  <button type="button" className="portal-danger-button" disabled={busyId === hold.id} onClick={() => changeStatus(hold, 'CANCELLED')}>Release Hold</button>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}

      {upcomingQueue.length > 0 && (
        <section className="portal-card" id="upcoming-appointments">
          <div className="portal-section-heading">
            <div>
              <h2>Upcoming OP bookings</h2>
              <p>{upcomingQueue.length} confirmed or pending appointment{upcomingQueue.length === 1 ? '' : 's'} scheduled for upcoming days.</p>
            </div>
          </div>
          <div className="queue-list">
            {upcomingQueue.map((appointment) => {
              const name = getPatientDisplayName(appointment)
              return (
                <article className={`queue-row${appointment.isEmergency ? ' queue-row-emergency' : ''}`} key={appointment.id}>
                  <div className="token-number">#{appointment.tokenNumber}</div>
                  <div className="queue-patient">
                    <strong>
                      {name}
                      {appointment.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                      {appointment.dependant && <span className="family-badge">Family ({appointment.dependant.relationship})</span>}
                      {appointment.paymentStatus === 'CAPTURED' && <span className="status-badge status-confirmed">Fee Paid</span>}
                      {appointment.paymentStatus === 'PENDING' && <span className="status-badge status-pending">Fee Pending</span>}
                      {appointment.paymentStatus === 'FAILED' && <span className="status-badge status-cancelled">Fee Failed</span>}
                      {appointment.patientGender ? ` · ${appointment.patientGender}` : ''}
                      {appointment.patientAge ? ` · Age ${appointment.patientAge}` : ''}
                    </strong>
                    <span>{appointment.specialty.name} · Dr. {appointment.doctor.user.firstName} {appointment.doctor.user.lastName}</span>
                    {appointment.healthIssue && <small>Issue: {appointment.healthIssue}</small>}
                    {appointment.vitals && <small className="vitals-note">Vitals: {appointment.vitals}</small>}
                  </div>
                  <div className="queue-time">
                    <strong>{formatDate(appointment.appointmentDate)} · {formatTime(appointment.startTime, timeZone)}</strong>
                    <span>Scheduled</span>
                  </div>
                  <span className={`status-badge status-${appointment.status.toLowerCase()}`}>{appointment.status.replaceAll('_', ' ')}</span>
                </article>
              )
            })}
          </div>
        </section>
      )}

      {completedVisits.length > 0 && (
        <section className="portal-card">
          <div className="portal-section-heading">
            <div>
              <h2>Completed visits today</h2>
              <p>Review or update post-consultation symptoms, medications, and treatment notes.</p>
            </div>
          </div>
          <div className="queue-list">
            {completedVisits.map((visit) => {
              const name = getPatientDisplayName(visit)
              const existingRecord = visit.medicalHistory

              return (
                <article className={`queue-row${visit.isEmergency ? ' queue-row-emergency' : ''}`} key={visit.id}>
                  <div className="token-number">#{visit.tokenNumber}</div>
                  <div className="queue-patient">
                    <strong>
                      {name}
                      {visit.isEmergency && <span className="status-badge status-emergency">EMERGENCY</span>}
                      {visit.dependant && <span className="family-badge">Family ({visit.dependant.relationship})</span>}
                      {visit.patientGender ? ` · ${visit.patientGender}` : ''}
                      {visit.patientAge ? ` · Age ${visit.patientAge}` : ''}
                    </strong>
                    <span>{visit.specialty.name} · {formatTime(visit.startTime, timeZone)}</span>
                    {visit.healthIssue && <small>Reported issue: {visit.healthIssue}</small>}
                    {visit.vitals && <small className="vitals-note">Vitals: {visit.vitals}</small>}
                  </div>
                  <span className="status-badge status-completed">COMPLETED</span>
                  <div className="queue-actions">
                    {user.role === 'DOCTOR' && (
                      <button
                        type="button"
                        className="portal-secondary-button"
                        onClick={() => {
                          setError('')
                          setRecordAppointment(visit)
                          setRecordForm({
                            symptoms: existingRecord?.symptoms ?? visit.healthIssue ?? '',
                            diagnosis: existingRecord?.diagnosis ?? '',
                            prescriptions: existingRecord?.prescriptions ?? '',
                            notes: existingRecord?.notes ?? '',
                            followUpDate: existingRecord?.followUpDate
                              ? new Date(existingRecord.followUpDate).toISOString().slice(0, 10)
                              : '',
                          })
                        }}
                      >
                        {existingRecord ? 'Update visit notes' : 'Add visit notes'}
                      </button>
                    )}
                  </div>
                  {existingRecord && (
                    <div className="queue-row-details">
                      <article className="history-record">
                        <strong>{existingRecord.diagnosis}</strong>
                        <span>Symptoms: {existingRecord.symptoms}</span>
                        <span>Medications: {existingRecord.prescriptions || 'None recorded'}</span>
                        {existingRecord.notes && <span>Treatment notes: {existingRecord.notes}</span>}
                        <span>Follow-up: {existingRecord.followUpDate ? formatDate(existingRecord.followUpDate) : 'Not scheduled'}</span>
                      </article>
                    </div>
                  )}
                  {recordAppointment?.id === visit.id && (
                    renderConsultationForm(visit, name, true)
                  )}
                </article>
              )
            })}
          </div>
        </section>
      )}
    </div>
  )

  function renderConsultationForm(targetAppointment, patientName, isCompletedEdit) {
    const idPrefix = isCompletedEdit ? 'completed' : 'visit'
    return (
      <form className="visit-record-form" onSubmit={saveVisitRecord}>
        <div>
          <h3>{isCompletedEdit ? `Update visit notes for ${patientName}` : `Complete & Save Consultation — ${patientName}`}</h3>
          <p>
            {isCompletedEdit
              ? 'Updates sync immediately to the patient history and clinic admin views.'
              : 'Record structured SOAP clinical notes and e-prescription. Saving completes the OP visit.'}
          </p>
          <div className="consult-patient-strip">
            <span>OP Token #{targetAppointment.tokenNumber ?? 'Pending'}</span>
            {targetAppointment.patientGender && <span>{targetAppointment.patientGender}</span>}
            {targetAppointment.patientAge !== null && targetAppointment.patientAge !== undefined && (
              <span>Age {targetAppointment.patientAge}</span>
            )}
            {targetAppointment.healthIssue && (
              <span>Reported: {targetAppointment.healthIssue}</span>
            )}
          </div>
        </div>

        <div className="rx-template-toolbar">
          <div className="rx-template-chips" role="group" aria-label="Quick prescription templates">
            {prescriptionTemplates.map((template) => (
              <button
                key={template.id}
                type="button"
                className="specialty-choice"
                onClick={() => applyPrescriptionTemplate(template)}
              >
                {template.name}
              </button>
            ))}
          </div>
          <div className="rx-template-save-row">
            <input
              id={`${idPrefix}-custom-template-name-${targetAppointment.id}`}
              name="customTemplateName"
              type="text"
              aria-label="Custom template name"
              placeholder="Custom template name…"
              value={templateNameDraft}
              maxLength={48}
              onChange={(event) => setTemplateNameDraft(event.target.value)}
            />
            <button
              type="button"
              className="portal-secondary-button"
              onClick={saveCustomPrescriptionTemplate}
            >
              Save custom template
            </button>
          </div>
        </div>

        <div className="voice-dictation-bar">
          <label htmlFor={`${idPrefix}-voice-target-${targetAppointment.id}`}>
            Voice-to-text field
            <select
              id={`${idPrefix}-voice-target-${targetAppointment.id}`}
              value={dictationField}
              onChange={(event) => setDictationField(event.target.value)}
            >
              <option value="symptoms">Symptoms</option>
              <option value="diagnosis">Diagnosis</option>
              <option value="prescriptions">Medications / prescriptions</option>
              <option value="notes">Treatment notes</option>
            </select>
          </label>
          <button
            type="button"
            className="portal-secondary-button"
            aria-pressed={isDictating}
            onClick={toggleVoiceDictation}
          >
            {isDictating ? 'Stop voice dictation' : 'Start voice dictation'}
          </button>
          {dictationStatus && <small className="portal-muted">{dictationStatus}</small>}
        </div>

        <label htmlFor={`${idPrefix}-symptoms-${targetAppointment.id}`}>
          <span className="soap-label-row">Symptoms <span className="soap-badge">S · Subjective</span></span>
          <textarea
            id={`${idPrefix}-symptoms-${targetAppointment.id}`}
            name="symptoms"
            required
            maxLength={4000}
            value={recordForm.symptoms}
            onChange={(event) => setRecordForm((current) => ({ ...current, symptoms: event.target.value }))}
          />
        </label>
        <label htmlFor={`${idPrefix}-diagnosis-${targetAppointment.id}`}>
          <span className="soap-label-row">Diagnosis <span className="soap-badge">A · Assessment</span></span>
          <textarea
            id={`${idPrefix}-diagnosis-${targetAppointment.id}`}
            name="diagnosis"
            required
            maxLength={4000}
            value={recordForm.diagnosis}
            onChange={(event) => setRecordForm((current) => ({ ...current, diagnosis: event.target.value }))}
          />
        </label>
        <label htmlFor={`${idPrefix}-prescriptions-${targetAppointment.id}`}>
          <span className="soap-label-row">Medications / prescriptions <span className="soap-badge">P · Plan / Rx</span></span>
          <textarea
            id={`${idPrefix}-prescriptions-${targetAppointment.id}`}
            name="prescriptions"
            maxLength={4000}
            value={recordForm.prescriptions}
            onChange={(event) => setRecordForm((current) => ({ ...current, prescriptions: event.target.value }))}
          />
        </label>
        <label htmlFor={`${idPrefix}-notes-${targetAppointment.id}`}>
          <span className="soap-label-row">Treatment notes <span className="soap-badge">O · Findings &amp; Follow-up</span></span>
          <textarea
            id={`${idPrefix}-notes-${targetAppointment.id}`}
            name="notes"
            maxLength={4000}
            value={recordForm.notes}
            onChange={(event) => setRecordForm((current) => ({ ...current, notes: event.target.value }))}
          />
        </label>
        <label htmlFor={`${idPrefix}-followup-${targetAppointment.id}`}>
          Follow-up date
          <input
            id={`${idPrefix}-followup-${targetAppointment.id}`}
            name="followUpDate"
            type="date"
            value={recordForm.followUpDate}
            onChange={(event) => setRecordForm((current) => ({ ...current, followUpDate: event.target.value }))}
          />
        </label>
        <div className="visit-record-actions">
          <button
            type="button"
            className="portal-secondary-button"
            disabled={recordBusy}
            onClick={() => {
              if (recognitionRef.current) {
                recognitionRef.current.stop()
                recognitionRef.current = null
              }
              setIsDictating(false)
              setDictationStatus('')
              setRecordAppointment(null)
            }}
          >
            Cancel
          </button>
          <button type="submit" className="portal-primary-button" disabled={recordBusy}>
            {recordBusy ? 'Saving…' : isCompletedEdit ? 'Update visit notes' : 'Complete & Save Consultation'}
          </button>
        </div>
      </form>
    )
  }
}

export default QueuePortal
