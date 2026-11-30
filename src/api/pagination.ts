// Opaque keyset cursors for list endpoints: base64url of { createdAt, id } of the last row.
import { httpError } from '../shared/errors'

export const encodeCursor = (row: { createdAt: Date; id: string }) =>
  Buffer.from(JSON.stringify({ c: row.createdAt.toISOString(), i: row.id })).toString('base64url')

export const decodeCursor = (cursor: string | undefined): { createdAt: Date; id: string } | undefined => {
  if (!cursor) return undefined
  try {
    const { c, i } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as { c: string; i: string }
    const createdAt = new Date(c)
    if (typeof i !== 'string' || Number.isNaN(createdAt.getTime())) throw new Error('bad cursor')
    return { createdAt, id: i }
  } catch {
    throw httpError(400, 'invalid_request', 'cursor: invalid')
  }
}
