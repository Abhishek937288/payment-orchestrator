import { Router } from 'express'
import { z } from 'zod'
import { httpError } from '../../shared/errors'
import { merchantService } from '../../modules/merchants/merchant.service'

const createMerchantBody = z.object({ name: z.string().trim().min(1).max(100) })

export const merchantsRouter = Router()

merchantsRouter.post('/', async (req, res) => {
  const parsed = createMerchantBody.safeParse(req.body)
  if (!parsed.success) throw httpError(400, 'invalid_request', parsed.error.issues[0]?.message ?? 'Invalid body')

  const merchant = await merchantService.createMerchant(parsed.data.name)
  res.status(201).json({ id: merchant.id, name: merchant.name, api_key: merchant.apiKey })
})
