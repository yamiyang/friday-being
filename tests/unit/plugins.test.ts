import { test, expect } from 'vitest'
import { pluginLocations } from '../../packages/being/src/plugins.js'
test('a desktop build uses only its own adjacent encrypted channel', () => {
  expect(pluginLocations('file:///opt/Chat/dist/being.mjs')).toEqual([
    'file:///opt/Chat/dist/channel.mjs',
  ])
  expect(pluginLocations('file:///tmp/arbitrary/bin/friday-being.mjs')).toEqual([])
})
test.each(['@kinyo/being', 'friday-being/node_modules/@kinyo/being'])(
  'both Chat layouts work next to %s',
  (folder) => {
    const root = 'file:///home/a%20b/lib/node_modules/'
    expect(pluginLocations(root + folder + '/bin/friday-being.mjs')).toEqual([
      root + '@kinyo/chat/dist/channel.mjs',
      root + 'friday-chat/node_modules/@kinyo/chat/dist/channel.mjs',
    ])
  },
)
