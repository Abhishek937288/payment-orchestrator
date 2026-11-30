import type { Db } from '../../config/db'

type NewMerchant = { id: string; name: string; apiKeyHash: string }

export const merchantRepo = {
  insert: (db: Db, data: NewMerchant) =>
    db.orm.public.Merchant.create(data),

  findByApiKeyHash: (db: Db, apiKeyHash: string) =>
    db.orm.public.Merchant.where({ apiKeyHash }).first(),   // returns null if no match

  findById: (db: Db, id: string) =>
    db.orm.public.Merchant.where({ id }).first(),

  // 8.1: URL + encrypted signing secret (envelope encryption, like provider credentials).
  setWebhookEndpoint: (db: Db, id: string, data: { webhookUrl: string; webhookSecretEnc: string; webhookDataKeyEnc: string }) =>
    db.orm.public.Merchant.where({ id }).update(data),
}
