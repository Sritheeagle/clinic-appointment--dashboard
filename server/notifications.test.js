import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getMetaConfiguration } from './notifications/meta-whatsapp.ts'

test('Meta WhatsApp stays disabled until every required setting is configured', () => {
  assert.equal(getMetaConfiguration({}), null)
  assert.throws(
    () => getMetaConfiguration({ META_ACCESS_TOKEN: 'configured' }),
    /Configure all Meta WhatsApp settings/,
  )
})
