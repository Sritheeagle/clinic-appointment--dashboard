const LANG_STORAGE_KEY = 'carepoint_lang'

const translations = {
  en: {
    offlineBanner: 'Network offline — showing cached clinic data; live countdowns & online payments paused.',
    syncedAt: 'Synced',
    signOut: 'Sign out',
    patientPortalEyebrow: 'PATIENT PORTAL',
    welcome: 'Welcome',
    liveTokenTracker: 'Live token tracker',
    bookOpVisit: 'Book OP visit',
    rescheduleOpVisit: 'Reschedule OP visit',
    doctorOnline: 'Doctor Online',
    doctorPaused: 'Session Paused',
    doctorNotStarted: 'Not Started Yet',
    doctorOffline: 'Doctor Offline',
    doctorCancelled: 'Session Cancelled',
    skipPatient: 'Skip (Grace)',
    requeuePatient: 'Requeue',
    printReceipt: 'Print Receipt',
    walkInBooking: 'Walk-in / Phone Desk Booking',
    outageSheet: 'Outage Roster Sheet',
    emergencyGuidance: 'If life-threatening, proceed straight to Emergency Desk or dial 108 — urgent help never waits for online payment.',
  },
  te: {
    offlineBanner: 'నెట్‌వర్క్ ఆఫ్‌లైన్ — సేవ్ చేసిన డేటా చూపబడుతోంది; ఆన్‌లైన్ చెల్లింపులు & కౌంట్‌డౌన్ నిలిపివేయబడ్డాయి.',
    syncedAt: 'సింక్ సమయం',
    signOut: 'సైన్ అవుట్',
    patientPortalEyebrow: 'రోగి పోర్టల్ (PATIENT PORTAL)',
    welcome: 'స్వాగతం',
    liveTokenTracker: 'లైవ్ టోకెన్ ట్రాకర్',
    bookOpVisit: 'OP అపాయింట్‌మెంట్ బుక్ చేయండి',
    rescheduleOpVisit: 'సమయం మార్చండి (Reschedule)',
    doctorOnline: 'డాక్టర్ ఆన్‌లైన్',
    doctorPaused: 'సెషన్ తాత్కాలికంగా ఆపబడింది',
    doctorNotStarted: 'సెషన్ ఇంకా ప్రారంభం కాలేదు',
    doctorOffline: 'డాక్టర్ ఆఫ్‌లైన్',
    doctorCancelled: 'సెషన్ రద్దు చేయబడింది',
    skipPatient: 'స్కిప్ (గ్రేస్)',
    requeuePatient: 'రీ-క్యూ',
    printReceipt: 'రసీదు ప్రింట్',
    walkInBooking: 'వాక్-ఇన్ / ఫోన్ OP బుకింగ్',
    outageSheet: 'ఆఫ్‌లైన్ రోస్టర్ షీట్',
    emergencyGuidance: 'అత్యవసర పరిస్థితిలో వెంటనే 108 కు కాల్ చేయండి లేదా ఎమర్జెన్సీ డెస్క్‌ను సంప్రదించండి.',
  },
}

export function getSavedLanguage() {
  try {
    const val = window.localStorage.getItem(LANG_STORAGE_KEY)
    return val === 'te' ? 'te' : 'en'
  } catch {
    return 'en'
  }
}

export function setSavedLanguage(lang) {
  const next = lang === 'te' ? 'te' : 'en'
  try {
    window.localStorage.setItem(LANG_STORAGE_KEY, next)
    window.dispatchEvent(new CustomEvent('carepoint:lang', { detail: next }))
  } catch {
    // Ignore storage errors
  }
  return next
}

export function t(key, lang = 'en') {
  return translations[lang]?.[key] ?? translations.en[key] ?? key
}
