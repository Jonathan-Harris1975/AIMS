import test from 'node:test'
import assert from 'node:assert/strict'
import { metadataChangesApplied, normalizeKeywords } from '../services/kdp/engine/kdpMetadataUpdate.ts'

const base = {
  title: 'AIMS',
  subtitle: '',
  description: '<p>Requested description with the full text.</p>',
  keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  seriesTitle: '',
  seriesNumber: '',
}

test('metadata readback accepts equivalent description markup and complete keyword slots', () => {
  assert.equal(metadataChangesApplied({
    ...base,
    description: 'Requested description with the full text.',
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  }, {
    descriptionHtml: '<p>Requested description with the full text.</p>',
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  }), true)
})

test('metadata readback accepts an intentional empty description and follows form precedence', () => {
  assert.equal(metadataChangesApplied({ ...base, description: '' }, { descriptionHtml: '' }), true)
  assert.equal(metadataChangesApplied({ ...base, description: 'HTML description wins' }, {
    description: 'Unused plain text',
    descriptionHtml: '<p>HTML description wins</p>',
  }), true)
})

test('metadata readback rejects partial or stale descriptions even when the field is non-empty', () => {
  for (const description of [
    'Requested description with the full text. Previous trailing copy.',
    'Requested description with the',
    'A stale description that is still long enough to look populated.',
  ]) {
    assert.equal(metadataChangesApplied({ ...base, description }, {
      descriptionHtml: '<p>Requested description with the full text.</p>',
    }), false)
  }
})

test('metadata readback fails closed when KDP keyword slots are missing or malformed', () => {
  assert.doesNotThrow(() => metadataChangesApplied({ ...base, keywords: undefined }, {
    keywords: ['one'],
  }))
  assert.equal(metadataChangesApplied({ ...base, keywords: undefined }, { keywords: ['one'] }), false)
  assert.equal(metadataChangesApplied({ ...base, keywords: [42] }, { keywords: ['one'] }), false)
})

test('metadata readback rejects a keyword mismatch in any of the seven slots', () => {
  assert.equal(metadataChangesApplied({
    ...base,
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'stale'],
  }, {
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  }), false)
})

test('KDP keyword normalization enforces seven slots and the 50-character field limit', () => {
  assert.equal(normalizeKeywords(['x'.repeat(50)])[0].length, 50)
  assert.throws(() => normalizeKeywords(['x'.repeat(51)]), /50 characters or fewer/)
  assert.throws(() => normalizeKeywords(Array(8).fill('keyword')), /at most 7 keywords/)
  assert.throws(() => normalizeKeywords([42]), /must be a string/)
})
