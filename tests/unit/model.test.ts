import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import {
  auxiliaryModel,
  clearModelProfile,
  defaultKeychain,
  fromKeychain,
  mainModel,
  modelConfig,
  readModelProfile,
  resolveModel,
  saveModelProfile,
} from '../../packages/being/src/model.js'

vi.mock('node:child_process', () => ({ execFileSync: vi.fn() }))
const security = vi.mocked(execFileSync)

const homes: string[] = []
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true })
  security.mockReset()
  vi.restoreAllMocks()
})
function home() {
  const dir = mkdtempSync(join(tmpdir(), 'being-model-'))
  homes.push(dir)
  return dir
}
function save(path: string, value: unknown, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value), { mode })
}
const apiKey = randomUUID()
const baseURL = 'https://provider.invalid/v1'
const model = 'test-model'
const provider = { type: 'openai-compatible', baseURL, model, apiKeyEnv: 'FRIDAY_API_KEY' }
const pin = {
  baseURL,
  apiKeyEnv: 'FRIDAY_API_KEY',
  service: 'org.example.agent',
  account: 'example',
}

test('a saved profile is validated, written privately, kept and cleared', () => {
  const dir = home()
  expect(readModelProfile(dir)).toBeUndefined()
  const saved = saveModelProfile(dir, { baseURL, model, apiKey })
  expect(saved).toEqual({ baseURL, model, apiKey })
  const file = join(dir, '.friday', 'being', 'model.json')
  expect(statSync(file).mode & 0o777).toBe(0o600)
  expect(readModelProfile(dir)).toEqual({ baseURL, model, apiKey })
  // An empty key reuses the saved key only for the same destination.
  expect(saveModelProfile(dir, { baseURL, model: 'next' })).toEqual({
    baseURL,
    model: 'next',
    apiKey,
  })
  expect(saveModelProfile(dir, { baseURL, model: 'next', apiKey: '' }).apiKey).toBe(apiKey)
  expect(() => saveModelProfile(dir, { baseURL: 'https://other.invalid/v1', model })).toThrow(
    'MODEL_KEY_REQUIRED',
  )
  expect(() => saveModelProfile(dir, { baseURL, model: 'x', apiKey: 'new-key' })).not.toThrow()
  clearModelProfile(dir)
  expect(readModelProfile(dir)).toBeUndefined()
  clearModelProfile(dir)
})

test.each([
  { baseURL: 'http://remote.invalid/v1', model, apiKey },
  { baseURL: 'https://provider.invalid/v1?key=1', model, apiKey },
  { baseURL: 'https://provider.invalid/v1', model: '', apiKey },
  { baseURL: 'https://provider.invalid/v1', model, apiKey: 'has space' },
  { baseURL: 7, model, apiKey },
  { baseURL, model: 7, apiKey },
  { baseURL, model, apiKey: 7 },
])('rejects an invalid profile %#', (value) => {
  const dir = home()
  expect(() => saveModelProfile(dir, value)).toThrow('INVALID_MODEL')
  save(join(dir, '.friday', 'being', 'model.json'), value)
  expect(() => readModelProfile(dir)).toThrow('INVALID_MODEL')
})

test('a corrupt, untrusted, symlinked or oversized profile is rejected', () => {
  const dir = home()
  const file = join(dir, '.friday', 'being', 'model.json')
  mkdirSync(join(dir, '.friday', 'being'), { recursive: true })
  writeFileSync(file, '{')
  expect(() => readModelProfile(dir)).toThrow('INVALID_MODEL')
  save(file, { baseURL, model, apiKey })
  chmodSync(file, 0o666)
  expect(() => readModelProfile(dir)).toThrow('UNTRUSTED_SETTINGS')
  rmSync(file)
  const target = join(dir, 'target.json')
  save(target, { baseURL, model, apiKey })
  symlinkSync(target, file)
  expect(() => readModelProfile(dir)).toThrow('UNTRUSTED_SETTINGS')
  rmSync(file)
  writeFileSync(file, ' '.repeat(16385), { mode: 0o600 })
  expect(() => readModelProfile(dir)).toThrow('UNTRUSTED_SETTINGS')
})

test('a saved profile wins over the CLI profile and environment', () => {
  const dir = home()
  save(join(dir, '.friday', 'config.json'), {
    provider: { ...provider, apiKeyEnv: 'OTHER' },
  })
  saveModelProfile(dir, { baseURL: 'https://saved.invalid/v1', model: 'saved', apiKey: 'saved-key' })
  const env = { OTHER: apiKey, FRIDAY_API_KEY: apiKey, FRIDAY_MODEL: model, FRIDAY_BASE_URL: baseURL }
  expect(modelConfig(dir, env, null)).toEqual({
    baseURL: 'https://saved.invalid/v1',
    model: 'saved',
    apiKey: 'saved-key',
  })
  // A broken saved profile reports CONFIG rather than silently using another destination.
  writeFileSync(join(dir, '.friday', 'being', 'model.json'), '{')
  expect(resolveModel(dir, env, null)).toEqual({ error: 'CONFIG' })
  expect(modelConfig(dir, env, null)).toBeUndefined()
})

test('the CLI profile resolves its key from the environment or a pinned Keychain item', () => {
  const dir = home()
  save(join(dir, '.friday', 'config.json'), {
    provider: {
      ...provider,
      apiKeyEnv: 'CUSTOM_KEY',
      stream: true,
      tokenParameter: 'max_tokens',
      timeoutMs: 1234,
      vision: true,
    },
  })
  const env = { CUSTOM_KEY: apiKey, FRIDAY_API_KEY: 'other' }
  expect(resolveModel(dir, env, null)).toEqual({
    config: {
      baseURL,
      model,
      apiKey,
      stream: true,
      tokenParameter: 'max_tokens',
      timeoutMs: 1234,
      vision: true,
    },
  })
  // The legacy Chat pin is honored only when it matches the destination.
  save(join(dir, '.friday-chat', 'agent-keychain.json'), { ...pin, apiKeyEnv: 'CUSTOM_KEY' })
  const lookup = vi.fn(() => apiKey)
  expect(resolveModel(dir, {}, lookup)).toEqual({
    config: {
      baseURL,
      model,
      apiKey,
      stream: true,
      tokenParameter: 'max_tokens',
      timeoutMs: 1234,
      vision: true,
    },
  })
  expect(lookup).toHaveBeenCalledExactlyOnceWith(pin.service, pin.account)
  expect(resolveModel(dir, {}, null)).toEqual({ error: 'MISSING_KEY' })
  rmSync(join(dir, '.friday-chat'), { recursive: true, force: true })
  save(join(dir, '.friday', 'being', 'keychain.json'), { ...pin, baseURL: 'https://other.invalid' })
  const unused = vi.fn(() => 'wrong')
  expect(resolveModel(dir, {}, unused)).toEqual({ error: 'MISSING_KEY' })
  expect(unused).not.toHaveBeenCalled()
})

test('a pinned lookup that fails is reported without its detail', () => {
  const dir = home()
  save(join(dir, '.friday', 'config.json'), { provider })
  save(join(dir, '.friday', 'being', 'keychain.json'), pin)
  const failing = () => {
    throw Error('secret-output')
  }
  expect(resolveModel(dir, {}, failing)).toEqual({ error: 'KEYCHAIN_UNAVAILABLE' })
  expect(() => fromKeychain(dir, failing, baseURL, 'FRIDAY_API_KEY')).toThrow(
    'KEYCHAIN_UNAVAILABLE',
  )
  expect(fromKeychain(dir, null, baseURL, 'FRIDAY_API_KEY')).toBeUndefined()
  expect(modelConfig(dir, {}, failing)).toBeUndefined()
})

test.each([
  { type: 'other' },
  { apiKeyEnv: '1INVALID' },
  { apiKeyEnv: null },
  { baseURL: 7 },
  { model: null },
  { baseURL: 'https://gateway.example/v1' },
  { model: 'your-model-id' },
  { baseURL: 'http://remote.invalid/v1' },
  { baseURL: 'not a url' },
  { stream: 'yes' },
  { tokenParameter: 'other' },
  { timeoutMs: 0 },
])('an unusable CLI profile reports CONFIG (%#)', (override) => {
  const dir = home()
  save(join(dir, '.friday', 'config.json'), { provider: { ...provider, ...override } })
  expect(resolveModel(dir, { FRIDAY_API_KEY: apiKey }, null)).toEqual({ error: 'CONFIG' })
  expect(modelConfig(dir, { FRIDAY_API_KEY: apiKey }, null)).toBeUndefined()
})

test('an unreadable or untrusted CLI profile reports CONFIG without falling back to environment', () => {
  const dir = home()
  const file = join(dir, '.friday', 'config.json')
  mkdirSync(join(dir, '.friday'), { recursive: true })
  writeFileSync(file, '{')
  const env = { FRIDAY_API_KEY: apiKey, FRIDAY_MODEL: model, FRIDAY_BASE_URL: baseURL }
  expect(resolveModel(dir, env, null)).toEqual({ error: 'CONFIG' })
  save(file, { provider })
  chmodSync(file, 0o666)
  expect(resolveModel(dir, env, null)).toEqual({ error: 'CONFIG' })
  rmSync(file)
  mkdirSync(file)
  expect(resolveModel(dir, env, null)).toEqual({ error: 'CONFIG' })
  rmSync(file, { recursive: true })
  expect(resolveModel(dir, env, null)).toEqual({ config: { baseURL, model, apiKey } })
})

test('keys are rejected when they leak into the destination or the body token', () => {
  const dir = home()
  save(join(dir, '.friday', 'config.json'), { provider })
  for (const env of [
    { FRIDAY_API_KEY: apiKey, FRIDAY_BODY_TOKEN: apiKey },
    { FRIDAY_API_KEY: 'has space' },
    { FRIDAY_API_KEY: model },
  ])
    expect(resolveModel(dir, env, null)).toEqual({ error: 'CONFIG' })
  save(join(dir, '.friday', 'config.json'), { provider: { ...provider, baseURL: baseURL + '/' + apiKey } })
  expect(resolveModel(dir, { FRIDAY_API_KEY: apiKey }, null)).toEqual({ error: 'CONFIG' })
})

test('environment-only setup resolves a valid destination and reports its errors', () => {
  const dir = home()
  const env = { FRIDAY_API_KEY: apiKey, FRIDAY_MODEL: model, FRIDAY_BASE_URL: baseURL }
  expect(resolveModel(dir, env, null)).toEqual({ config: { baseURL, model, apiKey } })
  expect(resolveModel(dir, {}, null)).toEqual({ error: 'CONFIG' })
  expect(resolveModel(dir, { ...env, FRIDAY_API_KEY: undefined }, null)).toEqual({
    error: 'MISSING_KEY',
  })
  expect(resolveModel(dir, { ...env, FRIDAY_MODEL: 'your-model-id' }, null)).toEqual({
    error: 'CONFIG',
  })
  expect(resolveModel(dir, { ...env, FRIDAY_BASE_URL: 'https://gateway.example/v1' }, null)).toEqual(
    { error: 'CONFIG' },
  )
  expect(resolveModel(dir, { ...env, FRIDAY_BASE_URL: 'not a url' }, null)).toEqual({
    error: 'CONFIG',
  })
  expect(resolveModel(dir, { ...env, FRIDAY_BASE_URL: 'http://remote.invalid/v1' }, null)).toEqual(
    { error: 'CONFIG' },
  )
  expect(resolveModel(dir, { ...env, FRIDAY_BODY_TOKEN: apiKey }, null)).toEqual({
    error: 'CONFIG',
  })
})

test('the macOS keychain adapter is only created on macOS', () => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' })
    expect(defaultKeychain()).toBeUndefined()
    Object.defineProperty(process, 'platform', { value: 'darwin' })
    security.mockReturnValue(apiKey + '\n')
    const lookup = defaultKeychain()!
    expect(lookup('service', 'account')).toBe(apiKey)
    expect(security).toHaveBeenCalledExactlyOnceWith(
      '/usr/bin/security',
      ['find-generic-password', '-s', 'service', '-a', 'account', '-w'],
      expect.objectContaining({ shell: false, env: {}, encoding: 'utf8' }),
    )
  } finally {
    Object.defineProperty(process, 'platform', original)
  }
})

test('a legacy pin file with malformed content is skipped without a lookup', () => {
  const dir = home()
  const path = join(dir, '.friday-chat', 'agent-keychain.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, '{', { mode: 0o600 })
  const lookup = vi.fn()
  expect(fromKeychain(dir, lookup, baseURL, 'FRIDAY_API_KEY')).toBeUndefined()
  save(path, { ...pin, account: 42 })
  expect(fromKeychain(dir, lookup, baseURL, 'FRIDAY_API_KEY')).toBeUndefined()
  expect(lookup).not.toHaveBeenCalled()
})

test('non-object profiles and inputs are rejected', () => {
  const dir = home()
  const file = join(dir, '.friday', 'being', 'model.json')
  mkdirSync(join(file, '..'), { recursive: true })
  for (const value of ['null', '"text"', '[]']) {
    writeFileSync(file, value, { mode: 0o600 })
    expect(() => readModelProfile(dir)).toThrow('INVALID_MODEL')
  }
  for (const input of [null, 'text', []])
    expect(() => saveModelProfile(dir, input as never)).toThrow('INVALID_MODEL')
  expect(() =>
    saveModelProfile(dir, { baseURL, model: 'prefix-' + apiKey, apiKey }),
  ).toThrow('INVALID_MODEL')
  expect(() => saveModelProfile(dir, { baseURL: baseURL + '/' + apiKey, model, apiKey })).toThrow(
    'INVALID_MODEL',
  )
  expect(() => saveModelProfile(dir, { baseURL, model, apiKey: 7 as never })).toThrow(
    'INVALID_MODEL',
  )
})

test('a symlinked Being directory is refused when saving', () => {
  const dir = home()
  const target = join(dir, 'target')
  mkdirSync(target)
  mkdirSync(join(dir, '.friday'))
  symlinkSync(target, join(dir, '.friday', 'being'))
  expect(() => saveModelProfile(dir, { baseURL, model, apiKey })).toThrow('INVALID_BEING_PATH')
})

test('an unreadable profile or config file is refused without a partial read', () => {
  const dir = home()
  const file = join(dir, '.friday', 'being', 'model.json')
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify({ baseURL, model, apiKey }), { mode: 0o600 })
  chmodSync(file, 0o000)
  expect(() => readModelProfile(dir)).toThrow()
  rmSync(file)
  const config = join(dir, '.friday', 'config.json')
  writeFileSync(config, JSON.stringify({ provider }), { mode: 0o600 })
  chmodSync(config, 0o000)
  expect(resolveModel(dir, { FRIDAY_API_KEY: apiKey }, null)).toEqual({ error: 'CONFIG' })
  chmodSync(config, 0o600)
})


test('auxiliary model falls back to the main endpoint and can override endpoint and key', () => {
  const dir = home()
  const saved = saveModelProfile(dir, { baseURL, model, apiKey, auxiliary: { model: 'aux' } })
  expect(saved.auxiliary).toEqual({ baseURL, model: 'aux', apiKey })
  expect(readModelProfile(dir)).toEqual(saved)
  expect(mainModel(saved)).toEqual({ baseURL, model, apiKey })
  expect(auxiliaryModel(saved)).toEqual({ baseURL, model: 'aux', apiKey })
  const custom = saveModelProfile(dir, {
    baseURL,
    model,
    apiKey,
    auxiliary: { baseURL: 'https://aux.invalid/v1', model: 'aux2', apiKey: 'aux-key' },
  })
  expect(auxiliaryModel(custom)).toEqual({
    baseURL: 'https://aux.invalid/v1',
    model: 'aux2',
    apiKey: 'aux-key',
  })
  expect('auxiliary' in mainModel(custom)).toBe(false)
  const fallback = saveModelProfile(dir, { baseURL, model, apiKey })
  expect(auxiliaryModel(fallback)).toEqual({ baseURL, model, apiKey })
})

test.each([
  { baseURL, model, apiKey, auxiliary: null },
  { baseURL, model, apiKey, auxiliary: [] },
  { baseURL, model, apiKey, auxiliary: { model: '' } },
  { baseURL, model, apiKey, auxiliary: { model: 7 } },
  { baseURL, model, apiKey, auxiliary: { baseURL: '', model: 'aux' } },
  { baseURL, model, apiKey, auxiliary: { baseURL: 7, model: 'aux' } },
  { baseURL, model, apiKey, auxiliary: { model: 'aux', apiKey: 7 } },
  { baseURL, model, apiKey, auxiliary: { model: 'aux', apiKey: 'bad key' } },
  { baseURL, model, apiKey, auxiliary: { baseURL: 'http://remote.invalid/v1', model: 'aux' } },
  { baseURL: undefined, model, apiKey },
])('rejects an invalid auxiliary profile %#', (value) => {
  const dir = home()
  expect(() => saveModelProfile(dir, value)).toThrow('INVALID_MODEL')
})
