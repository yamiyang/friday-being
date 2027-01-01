import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ChannelSync } from './online.js'
import { text } from './store.js'

export interface Vault {
  write(id: string, key: string): void
  read(id: string): string
  remove(id: string): void
}
export function osVault(
  platform: string,
  run: (file: string, args: string[], input?: string) => string,
): Vault | undefined {
  if (platform !== 'darwin' && platform !== 'linux') return
  const mac = platform === 'darwin'
  const service = 'friday-being-mailbox'
  const file = mac ? '/usr/bin/security' : '/usr/bin/secret-tool'
  const fields = (id: string) =>
    mac ? ['-s', service, '-a', id] : ['service', service, 'account', id]
  function read(id: string) {
    return run(file, [
      mac ? 'find-generic-password' : 'lookup',
      ...fields(id),
      ...(mac ? ['-w'] : []),
    ]).trim()
  }
  return {
    read,
    write(id, key) {
      if (!/^[a-f0-9-]+:[a-f0-9]{64}$/.test(id + ':' + key)) throw Error('INVALID_KEY')
      // Only internally generated UUIDs and hex keys may enter the interactive command.
      if (mac)
        run(file, ['-i'], ['add-generic-password', '-U', ...fields(id), '-w', key].join(' ') + '\n')
      else run(file, ['store', '--label=Friday Being', ...fields(id)], key)
      if (read(id) !== key) throw Error('LOCKED')
    },
    remove(id) {
      run(file, [mac ? 'delete-generic-password' : 'clear', ...fields(id)])
    },
  }
}

export function enrollment(db: DatabaseSync, vault?: Vault) {
  db.exec(`CREATE TABLE IF NOT EXISTS personal_ids(alias TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL) STRICT;
  CREATE TABLE IF NOT EXISTS enrolled(id TEXT PRIMARY KEY REFERENCES personal_ids(id),scope TEXT,binding TEXT,box BLOB) STRICT`)
  function identity(name: string) {
    db.prepare('INSERT OR IGNORE INTO personal_ids VALUES(?,?)').run(text(name), randomUUID())
    return String(db.prepare('SELECT id FROM personal_ids WHERE alias=?').get(name)!.id)
  }
  function remove(id: string) {
    if (db.prepare('DELETE FROM enrolled WHERE id=?').run(id).changes) {
      try {
        vault!.remove(id)
      } catch {
        /* The sealed record is already gone even if the key store is locked. */
      }
    }
  }
  return {
    identity,
    remove,
    has: (id: string) => !!db.prepare('SELECT 1 FROM enrolled WHERE id=?').get(id),
    invalidate(scope: string, wanted: Map<string, { binding: string }>) {
      for (const row of db
        .prepare('SELECT alias,id,binding FROM enrolled JOIN personal_ids USING(id) WHERE scope=?')
        .all(scope))
        if (wanted.get(String(row.alias))?.binding !== row.binding) remove(String(row.id))
    },
    save(id: string, binding: string, data: ChannelSync) {
      if (!vault) throw Error('NO_KEY_STORE')
      const key = randomBytes(32)
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(Buffer.from(JSON.stringify([id, data.scope, binding])))
      const body = Buffer.concat([cipher.update(JSON.stringify(data)), cipher.final()])
      vault.write(id, key.toString('hex'))
      db.prepare('INSERT OR REPLACE INTO enrolled VALUES(?,?,?,?)').run(
        id,
        data.scope,
        binding,
        Buffer.concat([iv, cipher.getAuthTag(), body]),
      )
    },
    async restore(connect: (data: ChannelSync) => Promise<unknown>) {
      for (const { id, scope, binding, box } of db.prepare('SELECT * FROM enrolled').all()) {
        try {
          const bytes = Buffer.from(box as Uint8Array)
          const decipher = createDecipheriv(
            'aes-256-gcm',
            Buffer.from(vault!.read(String(id)), 'hex'),
            bytes.subarray(0, 12),
          )
          decipher.setAAD(Buffer.from(JSON.stringify([id, scope, binding])))
          decipher.setAuthTag(bytes.subarray(12, 28))
          const data = Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()])
          await connect(JSON.parse(data.toString()))
        } catch {
          /* A locked mailbox must not stop the other identities or expose credentials. */
        }
      }
    },
  }
}
