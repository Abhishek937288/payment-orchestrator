import { db } from '../../config/db'
import type { ProviderName } from '../../providers/PaymentProvider'
import { isSupported } from '../../providers/registry'
import { httpError } from '../../shared/errors'
import { providerConfigRepo } from './providerConfig.repo'
export type ProviderList = [ProviderName, ...ProviderName[]]

// Only the fields the routing rule needs, so tests can pass plain objects.
type RoutableConfig = { provider: ProviderName; priority: number; isActive: boolean }

// Pure: active + has an adapter, ordered by priority (lower = first), ties broken by name.
export const selectProviders = (configs: readonly RoutableConfig[]): ProviderName[] =>
  configs
    .filter((c) => c.isActive && isSupported(c.provider))
    .sort((a, b) => a.priority - b.priority || a.provider.localeCompare(b.provider))
    .map((c) => c.provider)

// Providers to try for this merchant, best first. Phase 3 uses [0]; Phase 10 walks the list.
export const pickProviders = async (merchantId: string): Promise<ProviderList> => {
  const configs = await providerConfigRepo.listByMerchant(db, merchantId)
  const [first, ...rest] = selectProviders(configs)
  if (!first) {
    throw httpError(422, 'provider_not_configured', 'No active payment provider configured')
  }
  return [first, ...rest]
}