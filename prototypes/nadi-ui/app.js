const mockDoctors = [
  { id: 'doc1', name: 'Dr. Sarah Jenkins', specialty: 'Cardiologist', hospital: 'Mt. Sinai Hospital', rating: '4.9 (1.2k)', exp: '12 yrs exp', fee: 75, bio: 'Board-certified cardiologist focusing on preventive heart health and telehealth triage.' },
  { id: 'doc2', name: 'Dr. Maya Patel', specialty: 'General Physician', hospital: 'Downtown Clinic', rating: '4.8 (850+)', exp: '9 yrs exp', fee: 70, bio: 'Primary care and acute diagnostics physician for adult and family OP visits.' },
  { id: 'doc3', name: 'Dr. Ethan Park', specialty: 'Neurologist', hospital: 'Pacific Medical', rating: '4.9 (640+)', exp: '14 yrs exp', fee: 95, bio: 'Specialist in migraine, sleep medicine, and chronic neurological follow-up.' },
]

const categories = ['Physician', 'Cardiology', 'Dentist', 'Neurology', 'Pediatrics', 'Dermatology', 'Ortho', 'Psychiatry']
const slotGroups = [
  { period: 'Morning (9:00 AM – 12:00 PM)', items: [{ t: '09:30 AM', taken: false }, { t: '10:15 AM', taken: true }, { t: '11:00 AM', taken: false }] },
  { period: 'Afternoon (1:00 PM – 5:00 PM)', items: [{ t: '02:00 PM', taken: false }, { t: '03:30 PM', taken: false }, { t: '04:15 PM', taken: true }] },
  { period: 'Evening (6:00 PM – 9:00 PM)', items: [{ t: '06:30 PM', taken: false }, { t: '07:15 PM', taken: false }] },
]

let mobileView = 'home'
let webView = 'overview'
let selectedDocId = 'doc1'
let bookingStep = 1
let bookingData = { visitType: 'Video Consultation', date: 'Thu, Oct 24', slot: '03:30 PM', patientType: 'Myself (Alex)', name: 'Alex Morgan', symptoms: '', insurance: 'Aetna PPO' }
let rxRows = [{ drug: 'Sumatriptan 50mg', dosage: '1 tab', freq: 'At onset', duration: 'PRN x 5 days' }]
let activeCategory = 'All'

const toast = (msg) => {
  const el = document.getElementById('nadi-toast')
  el.textContent = msg
  el.classList.add('show')
  setTimeout(() => el.classList.remove('show'), 2600)
}

function renderMobile() {
  const host = document.getElementById('mobile-screen-content')
  const doc = mockDoctors.find((d) => d.id === selectedDocId) || mockDoctors[0]

  if (mobileView === 'home') {
    const list = mockDoctors.filter((d) => activeCategory === 'All' || d.specialty.toLowerCase().includes(activeCategory.toLowerCase()))
    host.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div><small style="color:var(--text-secondary)">New York, USA</small><h3 style="margin:2px 0">Good morning, Alex</h3></div>
        <span class="badge badge-blue">2 alerts</span>
      </div>
      <input class="input-field" type="search" placeholder="Search doctors, clinics, symptoms..." />
      <div class="ncard hero-appt">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span class="badge" style="background:rgba(255,255,255,.2);color:#fff">Video Call</span>
          <small>Today, 03:30 PM</small>
        </div>
        <strong style="display:block;margin-top:8px;font-size:16px">Dr. Sarah Jenkins</strong>
        <small>Cardiologist · Mt. Sinai Hospital</small>
        <div style="display:flex;gap:8px;margin-top:12px">
          <button type="button" class="btn-soft" style="flex:1" id="m-join-btn">Join Call</button>
          <button type="button" class="btn-soft" style="background:rgba(255,255,255,.15);color:#fff" id="m-resched-btn">Reschedule</button>
        </div>
      </div>
      <div>
        <strong style="font-size:13px">Medical Categories</strong>
        <div class="cat-grid" style="margin-top:8px">
          ${categories.map((c) => `<button type="button" class="cat-tile" data-cat="${c}" style="${activeCategory === c ? 'border-color:var(--primary);background:var(--primary-soft)' : ''}">${c}</button>`).join('')}
        </div>
      </div>
      <div style="display:grid;gap:10px">
        <strong style="font-size:13px">Top Rated Doctors</strong>
        ${list.map((d) => `
          <div class="ncard" style="display:grid;gap:8px">
            <div style="display:flex;justify-content:space-between;align-items:center">
              <span class="badge badge-mint">Verified · ${d.exp}</span>
              <span class="badge badge-warn">★ ${d.rating}</span>
            </div>
            <div><strong>${d.name}</strong><div style="font-size:12px;color:var(--text-secondary)">${d.specialty} · ${d.hospital}</div></div>
            <div style="display:flex;justify-content:space-between;align-items:center">
              <strong>$${d.fee} / session</strong>
              <button type="button" class="btn-primary" data-book-doc="${d.id}">Book Appointment</button>
            </div>
          </div>
        `).join('')}
      </div>
    `
    host.querySelector('#m-join-btn').onclick = () => switchMobile('teleconsult')
    host.querySelector('#m-resched-btn').onclick = () => { bookingStep = 2; switchMobile('book') }
    host.querySelectorAll('[data-cat]').forEach((btn) => btn.onclick = () => {
      activeCategory = activeCategory === btn.dataset.cat ? 'All' : btn.dataset.cat
      renderMobile()
    })
    host.querySelectorAll('[data-book-doc]').forEach((btn) => btn.onclick = () => {
      selectedDocId = btn.dataset.bookDoc
      switchMobile('doctor')
    })
  } else if (mobileView === 'doctor') {
    host.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center">
        <button type="button" class="btn-soft" id="m-back-home">← Back</button>
        <span class="badge badge-mint">Verified Specialist</span>
      </div>
      <div class="ncard">
        <h3 style="margin:0">${doc.name}</h3>
        <div style="color:var(--text-secondary);font-size:12px">${doc.specialty} · ${doc.hospital}</div>
        <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px;text-align:center">
          <div style="background:var(--bg);padding:8px;border-radius:12px"><strong>1,500+</strong><div style="font-size:11px;color:var(--text-secondary)">Patients</div></div>
          <div style="background:var(--bg);padding:8px;border-radius:12px"><strong>${doc.exp}</strong><div style="font-size:11px;color:var(--text-secondary)">Practice</div></div>
          <div style="background:var(--bg);padding:8px;border-radius:12px"><strong>★ 4.9</strong><div style="font-size:11px;color:var(--text-secondary)">Reviews</div></div>
        </div>
      </div>
      <div class="ncard">
        <strong style="font-size:13px">About &amp; Clinic Location</strong>
        <p style="font-size:12px;color:var(--text-secondary);margin:6px 0">${doc.bio}</p>
        <span class="badge badge-blue">200 Lexington Ave, Suite 4B · Directions</span>
      </div>
      <div class="ncard" style="display:flex;justify-content:space-between;align-items:center">
        <div><small style="color:var(--text-secondary)">Consultation fee</small><strong style="display:block;font-size:18px">$${doc.fee} / 30 mins</strong></div>
        <button type="button" class="btn-primary" id="m-start-book">Book Appointment</button>
      </div>
    `
    host.querySelector('#m-back-home').onclick = () => switchMobile('home')
    host.querySelector('#m-start-book').onclick = () => { bookingStep = 1; switchMobile('book') }
  } else if (mobileView === 'book') {
    host.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong>Step ${bookingStep} of 4 — Book ${doc.name}</strong>
        <span class="badge badge-blue">$${doc.fee}</span>
      </div>
      ${bookingStep === 1 ? `
        <div class="ncard" style="display:grid;gap:8px">
          <strong>1. Consultation Type</strong>
          ${['In-Clinic Visit (Hospital Exam)', 'Video Consultation (HD In-App)', 'Chat / Async Text'].map((type) => `
            <button type="button" class="jump-link" style="${bookingData.visitType === type ? 'border-color:var(--primary);background:var(--primary-soft)' : ''}" data-vtype="${type}">${type}</button>
          `).join('')}
        </div>
      ` : bookingStep === 2 ? `
        <div class="ncard" style="display:grid;gap:10px">
          <strong>2. Select Date &amp; Time Slot</strong>
          <div style="display:flex;gap:6px">
            ${['Thu, Oct 24', 'Fri, Oct 25', 'Sat, Oct 26'].map((dt) => `<button type="button" class="slot-pill ${bookingData.date === dt ? 'selected' : ''}" data-bdate="${dt}">${dt}</button>`).join('')}
          </div>
          ${slotGroups.map((g) => `
            <div>
              <small style="color:var(--text-secondary);font-weight:600">${g.period}</small>
              <div class="slot-pills">
                ${g.items.map((s) => `<button type="button" class="slot-pill ${bookingData.slot === s.t ? 'selected' : ''}" ${s.taken ? 'disabled' : ''} data-bslot="${s.t}">${s.t}</button>`).join('')}
              </div>
            </div>
          `).join('')}
        </div>
      ` : bookingStep === 3 ? `
        <div class="ncard" style="display:grid;gap:8px">
          <strong>3. Patient Details</strong>
          <div style="display:flex;gap:6px">
            ${['Myself (Alex)', 'Someone Else (Family)'].map((pt) => `<button type="button" class="slot-pill ${bookingData.patientType === pt ? 'selected' : ''}" data-ptype="${pt}">${pt}</button>`).join('')}
          </div>
          <input class="input-field" value="${bookingData.name}" placeholder="Patient Full Name" />
          <textarea rows="3" placeholder="Primary symptoms & medications...">${bookingData.symptoms}</textarea>
          <span class="badge badge-lav">Upload previous prescription / lab PDF (Mock)</span>
        </div>
      ` : `
        <div class="ncard" style="display:grid;gap:8px">
          <strong>4. Payment &amp; Insurance</strong>
          <input class="input-field" value="${bookingData.insurance}" placeholder="Insurance Provider & Member ID" />
          <div style="font-size:12px;color:var(--text-secondary)">${bookingData.visitType} · ${bookingData.date} at ${bookingData.slot}</div>
          <div style="display:flex;justify-content:space-between;border-top:1px solid var(--border);padding-top:8px">
            <span>Total after insurance credit</span><strong>$${Math.max(0, doc.fee - 15)}</strong>
          </div>
        </div>
      `}
      <div style="display:flex;gap:8px">
        ${bookingStep > 1 ? `<button type="button" class="btn-soft" id="m-step-prev">Back</button>` : ''}
        <button type="button" class="btn-primary" style="flex:1" id="m-step-next">${bookingStep < 4 ? 'Continue →' : 'Confirm & Pay'}</button>
      </div>
    `
    host.querySelectorAll('[data-vtype]').forEach((b) => b.onclick = () => { bookingData.visitType = b.dataset.vtype; renderMobile() })
    host.querySelectorAll('[data-bdate]').forEach((b) => b.onclick = () => { bookingData.date = b.dataset.bdate; renderMobile() })
    host.querySelectorAll('[data-bslot]').forEach((b) => b.onclick = () => { bookingData.slot = b.dataset.bslot; renderMobile() })
    host.querySelectorAll('[data-ptype]').forEach((b) => b.onclick = () => { bookingData.patientType = b.dataset.ptype; renderMobile() })
    const prev = host.querySelector('#m-step-prev')
    if (prev) prev.onclick = () => { bookingStep -= 1; renderMobile() }
    host.querySelector('#m-step-next').onclick = () => {
      if (bookingStep < 4) { bookingStep += 1; renderMobile() }
      else { toast(`Prototype booking confirmed for ${bookingData.date} at ${bookingData.slot}`); switchMobile('records') }
    }
  } else if (mobileView === 'teleconsult') {
    host.innerHTML = `
      <span class="badge badge-mint">AV Check Passed · 2 min ETA</span>
      <div class="video-stage">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <span class="badge badge-blue">Encrypted Teleconsult Mock</span>
          <span style="font-size:11px;background:rgba(255,255,255,.15);padding:4px 8px;border-radius:8px">Alex (PiP)</span>
        </div>
        <div>
          <strong>Dr. Sarah Jenkins</strong>
          <div style="font-size:12px;color:#cbd5e1">Reviewing your intake notes now...</div>
        </div>
        <div style="display:flex;gap:8px;justify-content:center">
          <button type="button" class="btn-soft">Mute</button>
          <button type="button" class="btn-soft">Chat</button>
          <button type="button" class="btn-danger" id="m-end-call">End Call</button>
        </div>
      </div>
      <div class="ncard" style="border-color:var(--success);background:var(--success-soft)">
        <strong style="font-size:12px;color:#065f46">In-Call e-Prescription Shared</strong>
        <div style="font-size:12px">Sumatriptan 50mg · Available in EHR Records</div>
      </div>
    `
    host.querySelector('#m-end-call').onclick = () => switchMobile('records')
  } else {
    host.innerHTML = `
      <strong style="font-size:15px">Appointments &amp; Medical Records (EHR)</strong>
      <div style="display:flex;gap:6px">
        <span class="badge badge-blue">Upcoming</span>
        <span class="badge badge-mint">Completed</span>
        <span class="badge">Cancelled</span>
      </div>
      <div class="ncard" style="display:grid;gap:6px">
        <div style="display:flex;justify-content:space-between"><strong>Dr. Sarah Jenkins</strong><span class="badge badge-mint">Upcoming</span></div>
        <small style="color:var(--text-secondary)">${bookingData.date} · ${bookingData.slot} · ${bookingData.visitType}</small>
        <div style="display:flex;gap:8px;margin-top:4px">
          <button type="button" class="btn-soft" id="m-dl-rx">Download e-Rx</button>
          <button type="button" class="btn-primary" id="m-rebook">Book Follow-up</button>
        </div>
      </div>
      <strong style="font-size:13px">EHR Documents</strong>
      ${['e-Prescription · Acute Migraine (PDF)', 'Complete Blood Count Lab Report (PDF)', 'Annual Immunization Record (PDF)'].map((docTitle) => `
        <div class="ncard" style="display:flex;justify-content:space-between;align-items:center">
          <div><strong style="font-size:12px">${docTitle}</strong><div style="font-size:11px;color:var(--text-secondary)">Signed by Attending MD</div></div>
          <span class="badge badge-blue">PDF</span>
        </div>
      `).join('')}
    `
    host.querySelector('#m-dl-rx').onclick = () => toast('Mock PDF e-Prescription previewed')
    host.querySelector('#m-rebook').onclick = () => { bookingStep = 2; switchMobile('book') }
  }
}

function renderWebPortal() {
  const host = document.getElementById('portal-view-content')
  if (webView === 'overview') {
    host.innerHTML = `
      <div class="kpi-grid">
        <div class="ncard kpi-card"><small>Today&apos;s Bookings</small><strong>28</strong><span class="badge badge-mint">↑ 12% vs yesterday</span></div>
        <div class="ncard kpi-card"><small>Pending Telehealth</small><strong>5</strong><span class="badge badge-warn">Waiting Queue</span></div>
        <div class="ncard kpi-card"><small>Total Active Patients</small><strong>1,840</strong><span class="badge badge-blue">EHR Synced</span></div>
        <div class="ncard kpi-card"><small>Monthly Revenue</small><strong>$28,400</strong><span class="badge badge-mint">Settled</span></div>
      </div>
      <div class="split-65-35">
        <div class="ncard" style="display:grid;gap:10px">
          <strong>Live Schedule Timeline</strong>
          <div class="timeline-item"><div><strong>09:00 AM · Sarah Miller</strong><div style="font-size:12px;color:var(--text-secondary)">Acute Migraine</div></div><span class="badge badge-blue">Video Call</span></div>
          <div class="timeline-item"><div><strong>09:45 AM · Mark Benson</strong><div style="font-size:12px;color:var(--text-secondary)">Annual Cardiac Review</div></div><span class="badge badge-mint">In-Clinic</span></div>
          <div class="timeline-item"><div><strong>10:30 AM · Emily Davis</strong><div style="font-size:12px;color:var(--text-secondary)">Lab Results Follow-up</div></div><span class="badge badge-warn">Pending Check-in</span></div>
        </div>
        <div class="ncard" style="display:grid;gap:10px;align-content:start">
          <strong>Next Patient Queue</strong>
          <div style="background:var(--primary-soft);padding:12px;border-radius:12px">
            <strong>Sarah Miller, 34 yrs</strong>
            <div style="font-size:12px;color:var(--text-secondary);margin-top:4px">Symptoms: Acute Migraine · Checked-in</div>
          </div>
          <button type="button" class="btn-primary" id="w-start-consult">Start Consultation</button>
          <button type="button" class="btn-soft" id="w-open-table">View All Appointments</button>
        </div>
      </div>
    `
    host.querySelector('#w-start-consult').onclick = () => switchWeb('consult')
    host.querySelector('#w-open-table').onclick = () => switchWeb('table')
  } else if (webView === 'consult') {
    host.innerHTML = `
      <div class="split-40-60">
        <div style="display:grid;gap:12px;align-content:start">
          <div class="video-stage">
            <span class="badge badge-mint">Active Teleconsult · Sarah Miller</span>
            <div><strong>Vitals: BP 118/76 · Pulse 74 bpm · 62 kg</strong></div>
            <span class="badge badge-danger">Known Allergy: Penicillin</span>
          </div>
          <div class="ncard">
            <strong>Past Consultation Timeline</strong>
            <p style="font-size:12px;color:var(--text-secondary);margin:6px 0">Aug 12: Seasonal Allergic Rhinitis · Cetirizine 10mg</p>
          </div>
        </div>
        <div class="ncard" style="display:grid;gap:10px">
          <strong>Live Clinical Note-Taking (SOAP Workspace)</strong>
          <label><small style="font-weight:600">S · Subjective (Chief Complaints)</small><textarea rows="2">Throbbing unilateral headache since 06:00 AM with photophobia.</textarea></label>
          <label><small style="font-weight:600">O · Objective Observations</small><input class="input-field" value="Alert, oriented, cranial nerves II-XII intact." /></label>
          <label><small style="font-weight:600">A · Assessment (ICD-10)</small><select><option>G43.909 — Migraine, unspecified, not intractable</option><option>R51.9 — Headache, unspecified</option></select></label>
          <div>
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
              <small style="font-weight:600">P · Prescription Builder</small>
              <button type="button" class="btn-soft" id="w-add-rx">+ Add Drug</button>
            </div>
            ${rxRows.map((r) => `
              <div class="rx-row">
                <input class="input-field" value="${r.drug}" placeholder="Drug" />
                <input class="input-field" value="${r.dosage}" placeholder="Dose" />
                <input class="input-field" value="${r.freq}" placeholder="Freq" />
                <input class="input-field" value="${r.duration}" placeholder="Days" />
              </div>
            `).join('')}
          </div>
          <button type="button" class="btn-primary" id="w-send-rx">Generate &amp; Send e-Prescription</button>
        </div>
      </div>
    `
    host.querySelector('#w-add-rx').onclick = () => {
      rxRows.push({ drug: 'Ondansetron 4mg', dosage: '1 tab', freq: 'SOS', duration: '3 days' })
      renderWebPortal()
    }
    host.querySelector('#w-send-rx').onclick = () => toast('Prototype e-Prescription signed & sent to Patient EHR')
  } else if (webView === 'schedule') {
    host.innerHTML = `
      <div class="ncard" style="display:grid;gap:12px;max-width:640px">
        <strong>Slot Configuration Panel</strong>
        <label>Consultation duration <select><option>15 mins</option><option selected>30 mins</option><option>45 mins</option><option>60 mins</option></select></label>
        <label>Buffer between visits <input class="input-field" value="10 mins" /></label>
        <label>Lunch / Hospital Rounds Break <input class="input-field" value="01:00 PM - 02:00 PM" /></label>
        <button type="button" class="btn-primary" id="w-save-slots">Save Schedule Policy</button>
      </div>
    `
    host.querySelector('#w-save-slots').onclick = () => toast('Slot policy saved in prototype')
  } else {
    host.innerHTML = `
      <div class="ncard">
        <strong>Appointment Management</strong>
        <table class="data-table" style="margin-top:10px">
          <thead><tr><th>Patient</th><th>Doctor</th><th>Date &amp; Time</th><th>Type</th><th>Status</th></tr></thead>
          <tbody>
            <tr><td>Sarah Miller</td><td>Dr. Sarah Jenkins</td><td>Today · 09:00 AM</td><td><span class="badge badge-blue">Video</span></td><td><span class="badge badge-mint">Confirmed</span></td></tr>
            <tr><td>Mark Benson</td><td>Dr. Maya Patel</td><td>Today · 09:45 AM</td><td><span class="badge badge-mint">In-Clinic</span></td><td><span class="badge badge-warn">Waiting</span></td></tr>
            <tr><td>Emily Davis</td><td>Dr. Ethan Park</td><td>Today · 10:30 AM</td><td><span class="badge badge-lav">Follow-up</span></td><td><span class="badge badge-blue">Scheduled</span></td></tr>
          </tbody>
        </table>
      </div>
    `
  }
}

function switchMobile(next) {
  mobileView = next
  document.querySelectorAll('.pnav-btn').forEach((b) => b.classList.toggle('active', b.dataset.mview === next))
  renderMobile()
}

function switchWeb(next) {
  webView = next
  document.querySelectorAll('.wnav-btn').forEach((b) => b.classList.toggle('active', b.dataset.wview === next))
  renderWebPortal()
}

document.querySelectorAll('.mode-btn').forEach((btn) => {
  btn.onclick = () => {
    const target = btn.dataset.surface
    document.querySelectorAll('.mode-btn').forEach((b) => {
      b.classList.toggle('active', b === btn)
      b.setAttribute('aria-selected', b === btn ? 'true' : 'false')
    })
    document.getElementById('surface-mobile').classList.toggle('active', target === 'mobile')
    document.getElementById('surface-portal').classList.toggle('active', target === 'portal')
  }
})

document.querySelectorAll('.pnav-btn, .jump-link').forEach((btn) => {
  btn.onclick = () => switchMobile(btn.dataset.mview)
})
document.querySelectorAll('.wnav-btn').forEach((btn) => {
  btn.onclick = () => switchWeb(btn.dataset.wview)
})

renderMobile()
renderWebPortal()
