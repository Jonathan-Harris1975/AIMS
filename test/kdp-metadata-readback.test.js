import test from 'node:test'
import assert from 'node:assert/strict'
import { metadataChangesApplied } from '../services/kdp/engine/kdpMetadataUpdate.ts'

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

test('metadata readback rejects a keyword mismatch in any of the seven slots', () => {
  assert.equal(metadataChangesApplied({
    ...base,
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'stale'],
  }, {
    keywords: ['one', 'two', 'three', 'four', 'five', 'six', 'seven'],
  }), false)
})
