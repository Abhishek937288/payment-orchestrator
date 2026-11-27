import type { Db } from '../../config/db'
import type { ProviderName } from '../../providers/PaymentProvider'

export type { ProviderName }

type NewProviderConfig = {
  id: string
  merchantId: string
  provider: ProviderName
  credentialsEnc: string
  dataKeyEnc: string
  keyHint: string
  priority: number
  isActive: boolean
}


export const providerConfigRepo = {
  // One config per (merchant, provider): posting the same provider again replaces
  // the credentials (key rotation) and keeps the original id.
  upsert: (db: Db, data: NewProviderConfig) =>
    db.orm.public.ProviderConfig.upsert({
      create: data,
      update: {
        credentialsEnc: data.credentialsEnc,
        dataKeyEnc: data.dataKeyEnc,
        keyHint: data.keyHint,
        priority: data.priority,
        isActive: data.isActive,
      },
      conflictOn: { merchantId: data.merchantId, provider: data.provider },
    }),

  // Lower priority number = tried first (used by the router in Phase 3).
  listByMerchant: (db: Db, merchantId: string) =>
    db.orm.public.ProviderConfig.where({ merchantId }).orderBy((p) => p.priority.asc()).all().toArray(),

  findByMerchantAndProvider: (db: Db, merchantId: string, provider: ProviderName) =>
    db.orm.public.ProviderConfig.where({ merchantId, provider }).first(),
}