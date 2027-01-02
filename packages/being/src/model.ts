import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { openAICompatible } from '@kinyo/harness'

/** The owner's saved OpenAI-compatible destination. Stored locally, never returned with its key. */
export type ModelEndpoint = { baseURL: string; model: string; apiKey: string }
/** The optional auxiliary model (critic, appraisal, background organisation) falls back to the main one. */
export type ModelProfile = ModelEndpoint & { auxiliary?: ModelEndpoint }
export type ModelConfig = ModelProfile & {
  stream?: boolean
  tokenParameter?: 'max_tokens' | 'max_completion_tokens'
  timeoutMs?: number
  vision?: boolean
}
export type Keychain = (service: string, account: string) => string

const invalid = () => Error('INVALID_MODEL')
const maxProfile = 16384

function validateEndpoint(value: unknown, fallback?: ModelEndpoint): ModelEndpoint {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const raw = value as Record<string, unknown>
  const baseURL = raw.baseURL === undefined ? fallback?.baseURL : raw.baseURL
  const apiKey = raw.apiKey === undefined ? fallback?.apiKey : raw.apiKey
  const { model } = raw
  if (
    typeof baseURL !== 'string' ||
    typeof model !== 'string' ||
    typeof apiKey !== 'string' ||
    !baseURL ||
    baseURL !== baseURL.trim() ||
    !model.trim() ||
    model !== model.trim() ||
    apiKey.length > 8192
  )
    throw invalid()
  try {
    openAICompatible({ baseURL, model, apiKey })
  } catch {
    throw invalid()
  }
  if (model.includes(apiKey) || baseURL.includes(apiKey)) throw invalid()
  return { baseURL, model, apiKey }
}

export function validateAuxiliary(value: unknown, fallback: ModelEndpoint): ModelEndpoint | undefined {
  return value === undefined ? undefined : validateEndpoint(value, fallback)
}

function validateProfile(value: unknown): ModelProfile {
  const main = validateEndpoint(value)
  const auxiliary = validateAuxiliary((value as Record<string, unknown>).auxiliary, main)
  return { ...main, ...(auxiliary ? { auxiliary } : {}) }
}

/** Strip the auxiliary block before passing options to the main provider. */
export function mainModel<T extends { auxiliary?: unknown }>(config: T): Omit<T, 'auxiliary'> {
  const { auxiliary, ...rest } = config
  void auxiliary
  return rest
}

/** Resolve the auxiliary destination, falling back to the main model. */
export function auxiliaryModel<T extends ModelEndpoint & { auxiliary?: ModelEndpoint }>(
  config: T,
): Omit<T, 'auxiliary'> {
  const { auxiliary, ...rest } = config
  return { ...rest, ...(auxiliary ?? { baseURL: config.baseURL, model: config.model, apiKey: config.apiKey }) }
}

function location(home: string) {
  return join(home, '.friday', 'being', 'model.json')
}

function directory(home: string) {
  const root = join(home, '.friday', 'being')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  if (!lstatSync(root).isDirectory()) throw Error('INVALID_BEING_PATH')
  return root
}

function readFile(path: string, limit: number, strict = true) {
  const info = lstatSync(path, { throwIfNoEntry: false })
  if (!info) return
  const untrusted =
    !info.isFile() ||
    info.nlink !== 1 ||
    info.size > limit ||
    (typeof process.getuid === 'function' && info.uid !== process.getuid()) ||
    (info.mode & 0o022) !== 0
  if (untrusted) {
    if (strict) throw Error('UNTRUSTED_SETTINGS')
    return
  }
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (!strict) return
    throw error
  }
}

export function readModelProfile(home: string): ModelProfile | undefined {
  const raw = readFile(location(home), maxProfile)
  if (raw === undefined) return
  try {
    return validateProfile(JSON.parse(raw))
  } catch {
    throw invalid()
  }
}

export function saveModelProfile(
  home: string,
  input: { baseURL: unknown; model: unknown; apiKey?: unknown; auxiliary?: unknown },
): ModelProfile {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid()
  const { baseURL, model, apiKey, auxiliary } = input as Record<string, unknown>
  if (typeof baseURL !== 'string' || typeof model !== 'string') throw invalid()
  if (apiKey !== undefined && typeof apiKey !== 'string') throw invalid()
  let key = typeof apiKey === 'string' ? apiKey : ''
  if (!key) {
    const saved = readModelProfile(home)
    if (!saved || saved.baseURL !== baseURL.trim()) throw Error('MODEL_KEY_REQUIRED')
    key = saved.apiKey
  }
  const profile = validateProfile({
    baseURL: baseURL.trim(),
    model: model.trim(),
    apiKey: key,
    ...(auxiliary === undefined ? {} : { auxiliary }),
  })
  const root = directory(home)
  const file = join(root, 'model.json')
  const temp = file + '.' + randomUUID()
  try {
    writeFileSync(temp, JSON.stringify(profile), { mode: 0o600, flag: 'wx', flush: true })
    chmodSync(temp, 0o600)
    renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
  return profile
}

export function clearModelProfile(home: string) {
  rmSync(location(home), { force: true })
}

/** The pin file binds a key to one destination. Both the Being and legacy Chat locations are read. */
export function fromKeychain(
  home: string,
  lookup: Keychain | null | undefined,
  baseURL: string,
  apiKeyEnv: string,
) {
  if (!lookup) return
  for (const path of [
    join(home, '.friday', 'being', 'keychain.json'),
    join(home, '.friday-chat', 'agent-keychain.json'),
  ]) {
    const raw = readFile(path, 4096, false)
    if (raw === undefined) continue
    let pin
    try {
      pin = JSON.parse(raw)
    } catch {
      continue
    }
    if (
      !pin ||
      typeof pin !== 'object' ||
      pin.baseURL !== baseURL ||
      pin.apiKeyEnv !== apiKeyEnv ||
      ![pin.service, pin.account].every((value) => typeof value === 'string' && value.trim())
    )
      continue
    try {
      return lookup(pin.service, pin.account)
    } catch {
      throw Error('KEYCHAIN_UNAVAILABLE')
    }
  }
}

export function defaultKeychain(): Keychain | undefined {
  if (process.platform !== 'darwin') return
  return (service, account) =>
    execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-s', service, '-a', account, '-w'],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {},
        shell: false,
        timeout: 15000,
        maxBuffer: 16384,
      },
    ).trimEnd()
}

function validKey(apiKey: string, baseURL: string, model: string, env: NodeJS.ProcessEnv) {
  return (
    !!apiKey &&
    apiKey !== env.FRIDAY_BODY_TOKEN &&
    /^[!-~]+$/.test(apiKey) &&
    !model.includes(apiKey) &&
    !baseURL.includes(apiKey)
  )
}

export type ModelResolution =
  | { config: ModelConfig; error?: undefined }
  | { config?: undefined; error: 'CONFIG' | 'MISSING_KEY' | 'KEYCHAIN_UNAVAILABLE' }

function parseProvider(raw: string) {
  let provider
  try {
    provider = JSON.parse(raw)?.provider
  } catch {
    return
  }
  if (
    !provider ||
    typeof provider !== 'object' ||
    provider.type !== 'openai-compatible' ||
    typeof provider.baseURL !== 'string' ||
    typeof provider.model !== 'string' ||
    typeof provider.apiKeyEnv !== 'string' ||
    !/^[A-Za-z_][A-Za-z_0-9]*$/.test(provider.apiKeyEnv) ||
    provider.model === 'your-model-id'
  )
    return
  try {
    if (new URL(provider.baseURL).hostname === 'gateway.example') return
    openAICompatible({
      baseURL: provider.baseURL,
      model: provider.model,
      apiKey: randomUUID(),
      stream: provider.stream,
      tokenParameter: provider.tokenParameter,
      timeoutMs: provider.timeoutMs,
      vision: provider.vision,
    })
  } catch {
    return
  }
  return provider as {
    baseURL: string
    model: string
    apiKeyEnv: string
    stream?: boolean
    tokenParameter?: 'max_tokens' | 'max_completion_tokens'
    timeoutMs?: number
    vision?: boolean
  }
}

/** Resolve the model destination and say why none is usable, for the CLI's own messages. */
export function resolveModel(
  home: string,
  env: NodeJS.ProcessEnv,
  keychain: Keychain | null | undefined = defaultKeychain(),
): ModelResolution {
  let saved: ModelProfile | undefined
  try {
    saved = readModelProfile(home)
  } catch {
    return { error: 'CONFIG' }
  }
  if (saved) return { config: saved }
  const path = join(home, '.friday', 'config.json')
  if (lstatSync(path, { throwIfNoEntry: false })) {
    const raw = readFile(path, 65536, false)
    const provider = raw === undefined ? undefined : parseProvider(raw)
    if (!provider) return { error: 'CONFIG' }
    const { baseURL, model, apiKeyEnv, stream, tokenParameter, timeoutMs, vision } = provider
    let apiKey = env[apiKeyEnv]
    if (!apiKey) {
      try {
        apiKey = fromKeychain(home, keychain, baseURL, apiKeyEnv)
      } catch {
        return { error: 'KEYCHAIN_UNAVAILABLE' }
      }
    }
    if (!apiKey) return { error: 'MISSING_KEY' }
    if (!validKey(apiKey, baseURL, model, env)) return { error: 'CONFIG' }
    return {
      config: {
        baseURL,
        model,
        apiKey,
        ...(stream !== undefined && { stream }),
        ...(tokenParameter !== undefined && { tokenParameter }),
        ...(timeoutMs !== undefined && { timeoutMs }),
        ...(vision !== undefined && { vision }),
      },
    }
  }
  const baseURL = env.FRIDAY_BASE_URL
  const model = env.FRIDAY_MODEL
  if (!baseURL || !model || model === 'your-model-id') return { error: 'CONFIG' }
  try {
    if (new URL(baseURL).hostname === 'gateway.example') return { error: 'CONFIG' }
  } catch {
    return { error: 'CONFIG' }
  }
  const apiKey = env.FRIDAY_API_KEY
  if (!apiKey) return { error: 'MISSING_KEY' }
  try {
    openAICompatible({ baseURL, model, apiKey })
  } catch {
    return { error: 'CONFIG' }
  }
  if (!validKey(apiKey, baseURL, model, env)) return { error: 'CONFIG' }
  return { config: { baseURL, model, apiKey } }
}

/**
 * Resolve the Being's default model destination. A saved Being profile wins, then
 * the Friday CLI profile, then environment-only setup. Missing or untrusted files
 * leave the Being without a default destination.
 */
export function modelConfig(
  home: string,
  env: NodeJS.ProcessEnv,
  keychain: Keychain | null | undefined = defaultKeychain(),
): ModelConfig | undefined {
  return resolveModel(home, env, keychain).config
}
