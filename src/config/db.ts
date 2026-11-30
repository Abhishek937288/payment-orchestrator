import type { Models } from '../../prisma/contract.d.js'

export { contract, db } from '../../prisma/db.js'
export type { Db } from '../../prisma/db.js'

export type PaymentStatus = Models.public_Payment['status']
export type PaymentMetadata = Models.public_Payment['metadata']

export type IdempotencyStatus = Models.public_IdempotencyKey['status']
export type IdempotencyResponseBody = Models.public_IdempotencyKey['responseBody']
