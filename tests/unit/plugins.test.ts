import { test, expect, vi } from 'vitest'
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

import { pluginRegistry } from '../../packages/being/src/plugins.js'
test('registered plugins compose trusted tools and a single transport', async () => {
  const close = vi.fn()
  const context = { name: 'Rio', device: 'paired' }
  const provider = { name: 'external', version: '1', tools: [] }
  const channel = {
    relay: async () => '',
    open: async () => {
      throw Error()
    },
    close: vi.fn(),
  }
  const registry = pluginRegistry([
    { id: 'mailbox', channel },
    { id: 'custom', tools: ({ device }) => (device === 'paired' ? provider : undefined), close },
    { id: 'inactive' },
  ])
  expect(registry.channel).toBe(channel)
  expect(registry.tools(context)).toEqual([provider])
  expect(registry.tools({ name: 'Rio' })).toEqual([])
  expect(pluginRegistry(channel).channel).toBe(channel)
  expect(pluginRegistry(undefined).tools(context)).toEqual([])
  expect(() => pluginRegistry([{ id: 'a', channel }, { id: 'a' }])).toThrow('DUPLICATE_PLUGIN')
  expect(() =>
    pluginRegistry([
      { id: 'a', channel },
      { id: 'b', channel },
    ]),
  ).toThrow('DUPLICATE_CHANNEL_ADAPTER')
  await registry.close()
  expect(close).toHaveBeenCalledOnce()
  expect(channel.close).not.toHaveBeenCalled()
})

import { loadPlugins } from '../../packages/being/src/plugins.js'
test('launch configuration imports each explicit module and keeps the bundled transport as a default', async () => {
  const legacy = {
    relay: async () => '',
    open: async () => {
      throw Error()
    },
    close: vi.fn(),
  }
  const host = { home: '/home/test', env: { FRIDAY_BEING_PLUGINS: '["file:///opt/custom.mjs"]' } }
  const plugin = vi.fn(() => [{ id: 'custom' }])
  const load = vi.fn(async (url: string) =>
    url.includes('custom') ? { createPlugins: plugin } : { createAdapter: () => legacy },
  )
  const entry = 'file:///opt/Chat/dist/being.mjs'
  expect(await loadPlugins(entry, host, () => true, load)).toEqual([
    { id: 'custom' },
    { id: 'channel', channel: legacy },
  ])
  expect(plugin).toHaveBeenCalledWith(host)
  expect(await loadPlugins(entry, { ...host, env: {} }, () => false, load)).toEqual([])
  expect(
    await loadPlugins(
      entry,
      host,
      () => true,
      async () => ({ createPlugins: () => [{ id: 'custom', channel: legacy }] }),
    ),
  ).toEqual([{ id: 'custom', channel: legacy }])
  await expect(
    loadPlugins(
      entry,
      { ...host, env: { FRIDAY_BEING_PLUGINS: '["./relative.mjs"]' } },
      () => false,
      load,
    ),
  ).rejects.toThrow('INVALID_PLUGIN_URL')
})

test('validate module configuration and load the whole bundled plugin set', async () => {
  const entry = 'file:///opt/Chat/dist/being.mjs'
  const host = { home: '/home/test', env: {} }
  const included = [{ id: 'directory' }]
  const module = { createPlugins: async () => included }
  expect(
    await loadPlugins(
      entry,
      host,
      () => true,
      async () => module,
    ),
  ).toEqual(included)
  await expect(
    loadPlugins(
      entry,
      { ...host, env: { FRIDAY_BEING_PLUGINS: '{}' } },
      () => false,
      async () => module,
    ),
  ).rejects.toThrow('INVALID_PLUGIN_URL')
  await expect(
    loadPlugins(
      entry,
      { ...host, env: { FRIDAY_BEING_PLUGINS: '[1]' } },
      () => false,
      async () => module,
    ),
  ).rejects.toThrow('INVALID_PLUGIN_URL')
  await expect(
    loadPlugins(
      entry,
      { ...host, env: { FRIDAY_BEING_PLUGINS: '["file:///tmp/p.mjs"]' } },
      () => false,
      async () => ({}),
    ),
  ).rejects.toThrow('INVALID_PLUGIN_MODULE')
})
