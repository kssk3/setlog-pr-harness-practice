import assert from 'node:assert/strict'
import { test } from 'node:test'
import { publicationResult } from '../../lib/publication.ts'

// Contract: after losing the response a further temporary failure does not settle
// the first attempt. A confirmed successful response settles the current attempt.
test('an uncertain attempt stays pending through temporary failure until confirmed', () => {
  assert.equal(publicationResult(false, 'no_response'), 'pending')
  assert.equal(publicationResult(true, 'write_failed'), 'pending')
  assert.equal(publicationResult(true, 'confirmed'), 'posted')
})

// Contract: a known initial write failure allows same-draft retry and a verified
// invalid submission allows correction.
test('a known initial failure and verified rejection permit recovery', () => {
  assert.equal(publicationResult(false, 'write_failed'), 'failed')
  assert.equal(publicationResult(false, 'invalid_input'), 'editing')
  assert.equal(publicationResult(true, 'invalid_input'), 'editing')
})
