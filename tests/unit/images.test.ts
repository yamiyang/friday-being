import { expect, test } from 'vitest'
import { images } from '../../packages/being/src/images.js'

const valid = { mime: 'image/png', data: 'aGVsbG8=' }
test('validates and copies image attachments at the host boundary', () => {
  expect(images(undefined)).toBeUndefined()
  expect(images([])).toBeUndefined()
  expect(images([{ ...valid, extra: 'ignored' }])).toEqual([valid])
  for (const value of [
    {},
    'x',
    [null],
    ['x'],
    [{ mime: 'image/gif', data: 'aGVsbG8=' }],
    [{ mime: 'image/png', data: 1 }],
    [{ mime: 'image/png', data: '' }],
    [{ mime: 'image/png', data: '!!!!' }],
  ])
    expect(() => images(value)).toThrow('INVALID_ATTACHMENT')
})
