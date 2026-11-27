import type { Db } from '../../config/db'

type NewMerchant = { id: string; name: string; apiKeyHash: string }

export const merchantRepo = {
  insert: (db: Db, data: NewMerchant) =>
    db.orm.public.Merchant.create(data),

  findByApiKeyHash: (db: Db, apiKeyHash: string) =>
    db.orm.public.Merchant.where({ apiKeyHash }).first(),   // returns null if no match
}