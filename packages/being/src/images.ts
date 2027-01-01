import type { ImageAttachment } from '@kinyo/harness'

const mimes = new Set<string>(['image/png', 'image/jpeg', 'image/webp'])
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** Validate attachments received from a host and copy only their two fields. */
export function images(value: unknown): ImageAttachment[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) throw Error('INVALID_ATTACHMENT')
  if (!value.length) return undefined
  return value.map((item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      !mimes.has(item.mime) ||
      typeof item.data !== 'string' ||
      !item.data.length ||
      !base64.test(item.data)
    )
      throw Error('INVALID_ATTACHMENT')
    return { mime: item.mime as ImageAttachment['mime'], data: item.data }
  })
}
