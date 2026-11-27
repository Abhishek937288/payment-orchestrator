import { createHash, randomBytes } from 'node:crypto'
import { db } from '../../config/db'
import { ID_PREFIXES, newId } from '../../shared/ids'
import { merchantRepo } from './merchant.repo'

const API_KEY_PREFIX = 'sk_live_'

export const generateApiKey = () => API_KEY_PREFIX + randomBytes(32).toString('hex')

export const hashApiKey = (apiKey: string) =>
  createHash('sha256').update(apiKey).digest('hex')

export const merchantService = {
  createMerchant: async (name: string) => {
    const apiKey = generateApiKey()
    const merchant = await merchantRepo.insert(db, {
      id: newId(ID_PREFIXES.merchant),
      name,
      apiKeyHash: hashApiKey(apiKey),
    })
    // Plain key returned once; never stored, never logged.
    return { id: merchant.id, name: merchant.name, apiKey }
  },

  // Used by the auth middleware 
  findByApiKey: (apiKey: string) => merchantRepo.findByApiKeyHash(db, hashApiKey(apiKey)),
}