import { Router } from 'express'
import { z } from 'zod'
import { httpError } from '../../shared/errors'
import { providerConfigService } from '../../modules/providers/providerConfig.service'

const nonEmpty = z.string().trim().min(1)

const createProviderBody = z.object({
  provider: z.enum(['razorpay', 'stripe']),
  credentials: z.object({
    key_id: nonEmpty,
    key_secret: nonEmpty,
    webhook_secret: nonEmpty,
  }),
  priority: z.number().int().min(1).max(100),
})

export const providersRouter = Router()


// to add the merchants payment gateways credentials
providersRouter.post('/', async (req, res) => {
  const parsed = createProviderBody.safeParse(req.body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw httpError(400, 'invalid_request', issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid body')
  }
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const { provider, credentials, priority } = parsed.data
  const config = await providerConfigService.saveCredentials(req.merchant.id, provider, credentials, priority)
  res.status(201).json(config)
})

// to get services for merchant
providersRouter.get('/', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const providers = await providerConfigService.listForMerchant(req.merchant.id)
  res.status(200).json({ data: providers })
})