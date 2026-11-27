import { db } from '../../config/db'
import { env } from '../../config/env'
import { decrypt, encrypt, generateKey } from '../../shared/crypto'
import { httpError } from '../../shared/errors'
import { ID_PREFIXES, newId } from '../../shared/ids'
import { providerConfigRepo, type ProviderName } from './providerConfig.repo'
import type { ProviderCreds } from '../../providers/PaymentProvider'

export type ProviderCredentials = ProviderCreds

const masterKey = () => Buffer.from(env.MASTER_KEY, 'hex') // 32 bytes; env.ts already checks the format

type ProviderConfigRow = Awaited<ReturnType<typeof providerConfigRepo.listByMerchant>>[number]

// The only shape that ever leaves the service: no encrypted fields, no secrets.
export const toPublicProviderConfig = (row: ProviderConfigRow) => ({
  id: row.id,
  provider: row.provider,
  priority: row.priority,
  key_hint: row.keyHint,
  is_active: row.isActive,
})


export const providerConfigService = {
  saveCredentials: async (
    merchantId: string,
    provider: ProviderName,
    credentials: ProviderCredentials,
    priority: number,
  ) => {
    // 1. fresh data key for this config
    const dataKey = generateKey()
    try {
      // 2. credentials encrypted with the data key
      const credentialsEnc = encrypt(JSON.stringify(credentials), dataKey)
      // 3. data key wrapped with the master key
      const dataKeyEnc = encrypt(dataKey, masterKey())
      // 4. safe-to-display hint
      const keyHint = credentials.key_id.slice(-4)

      // 5. store
      const row = await providerConfigRepo.upsert(db, {
        id: newId(ID_PREFIXES.providerConfig),
        merchantId,
        provider,
        credentialsEnc,
        dataKeyEnc,
        keyHint,
        priority,
        isActive: true,
      })
      return toPublicProviderConfig(row)
    } finally {
      dataKey.fill(0) // wipe the plaintext data key from memory
    }
  },

  // In-memory use only: pass straight to an adapter call. Never log, return over HTTP, or cache.
  loadDecryptedCredentials: async (merchantId: string, provider: ProviderName): Promise<ProviderCredentials> => {
    const row = await providerConfigRepo.findByMerchantAndProvider(db, merchantId, provider)
    if (!row || !row.isActive) {
      throw httpError(422, 'provider_not_configured', `No active ${provider} configuration`)
    }

    const dataKey = decrypt(row.dataKeyEnc, masterKey())
    try {
      return JSON.parse(decrypt(row.credentialsEnc, dataKey).toString('utf8')) as ProviderCredentials
    } finally {
      dataKey.fill(0)
    }
  },

  listForMerchant: async (merchantId: string) =>
    (await providerConfigRepo.listByMerchant(db, merchantId)).map(toPublicProviderConfig),
}