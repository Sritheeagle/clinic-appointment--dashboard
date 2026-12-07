import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NotificationType } from './generated/prisma/client.js'
import {
  getMetaConfiguration,
  getMetaVerifyToken,
  templateParameters,
  uniqueWhatsAppListTitles,
} from './notifications/meta-whatsapp.ts'

test('Meta WhatsApp stays disabled until every required setting is configured', () => {
  assert.equal(getMetaConfiguration({}), null)
  assert.throws(
    () => getMetaConfiguration({ META_ACCESS_TOKEN: 'configured' }),
    /Configure all Meta WhatsApp settings/,
  )
})

test('Meta WhatsApp booking confirmation sends strictly 4 non-medical parameters', () => {
  const payload = {
    to: '+919876543210',
    firstName: 'Asha',
    doctorName: 'Dr. Maya Sen',
    specialty: 'Ophthalmology',
    appointmentDate: '2026-12-07',
    appointmentTime: '15:00',
    tokenNumber: 4,
    estimatedWaitMinutes: 20,
  }

  assert.deepEqual(
    templateParameters(NotificationType.BOOKING_CONFIRMATION, payload),
    ['Asha', '2026-12-07', '15:00', '4'],
  )
  assert.deepEqual(
    templateParameters(NotificationType.QUEUE_READY, payload),
    ['Asha', '4'],
  )
  assert.deepEqual(
    templateParameters(NotificationType.DELAY_ALERT, payload),
    ['Asha', '4', '20'],
  )
})

test('getMetaVerifyToken reads trimmed META_VERIFY_TOKEN without requiring outbound settings', () => {
  assert.equal(getMetaVerifyToken({}), null)
  assert.equal(getMetaVerifyToken({ META_VERIFY_TOKEN: '  verify-token-123  ' }), 'verify-token-123')
})

test('uniqueWhatsAppListTitles keeps row titles <= 24 chars and deduplicated for Meta interactive lists', () => {
  const titles = uniqueWhatsAppListTitles([
    'Dr. Subrahmanya Venkateswara Rao',
    'Dr. Subrahmanya Venkateswara Prasad',
    'Dr. Subrahmanya Venkateswara Nair',
  ])

  assert.equal(titles.length, 3)
  assert.equal(new Set(titles).size, 3)
  assert.ok(titles.every((title) => title.length <= 24))
})
