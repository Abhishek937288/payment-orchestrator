import type { merchantRepo } from '../modules/merchants/merchant.repo'

// The merchant row as the auth lookup returns it (columns only, no relations).
type AuthenticatedMerchant = NonNullable<Awaited<ReturnType<typeof merchantRepo.findByApiKeyHash>>>

declare global {
  namespace Express {
    interface Request {
      merchant?: AuthenticatedMerchant
    }
  }
}

export {}
