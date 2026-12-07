import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateAvailableSlots, listAvailableSlots, listSpecialtySlotAvailability } from './slots.ts'
import { localTimeToUtc } from './time.ts'

function databaseTime(hour, minute = 0) {
  return new Date(Date.UTC(1970, 0, 1, hour, minute))
}

function clinicTime(iso) {
  const date = new Date(iso)
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(date)
}

test('slot generation skips breaks and booked intervals', () => {
  const slots = generateAvailableSlots(
    '2026-12-07',
    {
      startTime: databaseTime(9),
      endTime: databaseTime(11),
      breakStart: databaseTime(10),
      breakEnd: databaseTime(10, 30),
      slotDurationMinutes: 15,
    },
    [{
      startTime: localTimeToUtc('2026-12-07', '09:15', 'Asia/Kolkata'),
      endTime: localTimeToUtc('2026-12-07', '09:30', 'Asia/Kolkata'),
    }],
    'Asia/Kolkata',
    new Date('2026-12-06T12:00:00.000Z'),
  )

  assert.deepEqual(slots.map(({ startTime }) => clinicTime(startTime)), [
    '09:00',
    '09:30',
    '09:45',
    '10:30',
    '10:45',
  ])
})

test('today availability excludes slots starting within thirty minutes', () => {
  const slots = generateAvailableSlots(
    '2026-12-06',
    {
      startTime: databaseTime(9),
      endTime: databaseTime(10, 15),
      breakStart: null,
      breakEnd: null,
      slotDurationMinutes: 15,
    },
    [],
    'Asia/Kolkata',
    new Date('2026-12-06T03:30:00.000Z'),
  )

  assert.deepEqual(slots.map(({ startTime }) => clinicTime(startTime)), ['09:30', '09:45', '10:00'])
})

test('nonexistent local times during daylight-saving transitions are rejected', () => {
  assert.throws(
    () => localTimeToUtc('2026-03-08', '02:15', 'America/New_York'),
    /does not exist/,
  )
})

test('listAvailableSlots uses updated 20-minute Monday schedule without altering existing bookings', async () => {
  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const existingBooking = {
    doctorId,
    startTime: localTimeToUtc('2026-12-14', '09:00', 'Asia/Kolkata'),
    endTime: localTimeToUtc('2026-12-14', '09:15', 'Asia/Kolkata'),
  }
  const fakePrisma = {
    doctorProfile: {
      findMany: async () => [{
        id: doctorId,
        user: { id: '98cbf21d-856c-4c48-b65c-3fcf4bca1bbf', firstName: 'Dummy', lastName: 'One' },
        specialty: { id: specialtyId, name: 'Dentistry' },
        schedules: [{
          dayOfWeek: 1,
          startTime: databaseTime(9),
          endTime: databaseTime(11),
          breakStart: databaseTime(10),
          breakEnd: databaseTime(10, 20),
          slotDurationMinutes: 20,
        }],
      }],
    },
    appointment: {
      findMany: async () => [existingBooking],
    },
  }

  const doctors = await listAvailableSlots(
    specialtyId,
    '2026-12-14',
    new Date('2026-12-13T12:00:00.000Z'),
    'Asia/Kolkata',
    fakePrisma,
  )

  assert.equal(doctors.length, 1)
  assert.deepEqual(
    doctors[0].availableSlots.map(({ startTime, endTime }) => ({
      start: clinicTime(startTime),
      end: clinicTime(endTime),
      durationMinutes: (new Date(endTime).getTime() - new Date(startTime).getTime()) / 60_000,
    })),
    [
      { start: '09:20', end: '09:40', durationMinutes: 20 },
      { start: '09:40', end: '10:00', durationMinutes: 20 },
      { start: '10:20', end: '10:40', durationMinutes: 20 },
      { start: '10:40', end: '11:00', durationMinutes: 20 },
    ],
  )
})

test('listSpecialtySlotAvailability distinguishes no doctor vs no times on date and finds next available date', async () => {
  const emptyPrisma = {
    doctorProfile: { findMany: async () => [] },
    appointment: { findMany: async () => [] },
  }
  const emptyResult = await listSpecialtySlotAvailability(
    '00000000-0000-4000-8000-000000000099',
    '2026-12-13',
    new Date('2026-12-13T04:00:00.000Z'),
    'Asia/Kolkata',
    emptyPrisma,
  )
  assert.equal(emptyResult.availabilityReason, 'NO_DOCTOR_IN_SPECIALTY')
  assert.equal(emptyResult.nextAvailableDate, null)

  const doctorId = 'c8cc692b-553b-44e1-b731-6e25b4bde0a8'
  const specialtyId = '00000000-0000-4000-8000-000000000003'
  const sundayClosedPrisma = {
    doctorProfile: {
      findMany: async () => [{
        id: doctorId,
        user: { id: 'doc-1', firstName: 'Raju', lastName: 'Rao' },
        specialty: { id: specialtyId, name: 'Dentistry' },
        schedules: [{
          dayOfWeek: 1,
          startTime: databaseTime(9),
          endTime: databaseTime(10),
          breakStart: null,
          breakEnd: null,
          slotDurationMinutes: 30,
        }],
      }],
    },
    appointment: { findMany: async () => [] },
  }

  const closedResult = await listSpecialtySlotAvailability(
    specialtyId,
    '2026-12-13',
    new Date('2026-12-13T04:00:00.000Z'),
    'Asia/Kolkata',
    sundayClosedPrisma,
  )
  assert.equal(closedResult.availabilityReason, 'NO_TIMES_ON_DATE')
  assert.equal(closedResult.doctors.length, 0)
  assert.equal(closedResult.nextAvailableDate, '2026-12-14')
  assert.equal(closedResult.nextAvailableByDoctor[0].nextAvailableDate, '2026-12-14')
})
