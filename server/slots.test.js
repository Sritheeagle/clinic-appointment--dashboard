import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateAvailableSlots } from './slots.ts'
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
