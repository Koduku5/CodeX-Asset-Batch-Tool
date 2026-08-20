import assert from 'node:assert/strict'
import test from 'node:test'

import {
  BATCH_CUSTOM_FIELDS_STORAGE_KEY,
  readLegacyBatchCustomFieldsRecord,
  writeBatchCustomFieldsRecord,
} from '../src/ui/features/generation/configuration/batch-custom-fields-store.mjs'

const sheets = ['角色', '场景']
const createStorage = (initial = {}) => {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    value: (key) => values.get(key),
  }
}

test('historical batch custom-field localStorage records restore without changing their key or shape', () => {
  const storage = createStorage({
    [BATCH_CUSTOM_FIELDS_STORAGE_KEY]: JSON.stringify({
      'project-a|anime': { 角色: { inputImages: '图像 1：正面', primaryRequest: '保持服装' } },
    }),
  })
  const restored = readLegacyBatchCustomFieldsRecord({ storage, projectId: 'project-a', style: 'anime', sheets })
  assert.equal(BATCH_CUSTOM_FIELDS_STORAGE_KEY, 'ka-prompt-studio.batch-custom-fields.v1')
  assert.equal(restored.found, true)
  assert.deepEqual(restored.fields, {
    角色: { inputImages: '图像 1：正面', primaryRequest: '保持服装' },
    场景: { inputImages: '', primaryRequest: '' },
  })

  assert.equal(writeBatchCustomFieldsRecord({
    storage,
    projectId: 'project-a',
    style: 'cg',
    fields: { 角色: { inputImages: '', primaryRequest: 'CG' }, 场景: { inputImages: '', primaryRequest: '' } },
  }), true)
  const records = JSON.parse(storage.value(BATCH_CUSTOM_FIELDS_STORAGE_KEY))
  assert.equal(records['project-a|anime'].角色.primaryRequest, '保持服装')
  assert.equal(records['project-a|cg'].角色.primaryRequest, 'CG')
})

test('malformed or missing legacy batch records fail safely to complete blank fields', () => {
  const storage = createStorage({ [BATCH_CUSTOM_FIELDS_STORAGE_KEY]: '{broken' })
  assert.deepEqual(
    readLegacyBatchCustomFieldsRecord({ storage, projectId: 'project-a', style: 'anime', sheets }),
    {
      found: false,
      fields: {
        角色: { inputImages: '', primaryRequest: '' },
        场景: { inputImages: '', primaryRequest: '' },
      },
    },
  )
})
