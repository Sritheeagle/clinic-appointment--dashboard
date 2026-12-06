import assert from 'node:assert/strict'
import { test } from 'node:test'
import { getLandingPathForRole } from './auth-routing.js'

test('admin and doctor roles receive their dashboard paths', () => {
  assert.equal(getLandingPathForRole('ADMIN'), '/admin/dashboard')
  assert.equal(getLandingPathForRole('DOCTOR'), '/doctor/dashboard')
})

test('other roles use the appointments path', () => {
  assert.equal(getLandingPathForRole('PATIENT'), '/appointments')
  assert.equal(getLandingPathForRole('STAFF'), '/appointments')
})
