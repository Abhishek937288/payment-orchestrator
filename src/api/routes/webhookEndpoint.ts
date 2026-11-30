// 8.1: PUT /v1/webhook-endpoint (set or rotate; the signing secret is returned once).
import { Router } from 'express'
import { z } from 'zod'
import { webhookEndpointService } from '../../modules/webhooks/webhookEndpoint.service'
import { httpError } from '../../shared/errors'

const body = z.strictObject({ url: z.string().trim().min(1).max(2048) })

export const webhookEndpointRouter = Router()

webhookEndpointRouter.put('/', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  const parsed = body.safeParse(req.body)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw httpError(400, 'invalid_request', issue ? `${issue.path.join('.') || 'body'}: ${issue.message}` : 'Invalid body')
  }
  const result = await webhookEndpointService.setEndpoint(req.merchant.id, parsed.data.url)
  res.status(200).json(result)
})

webhookEndpointRouter.get('/', async (req, res) => {
  if (!req.merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')
  res.status(200).json(await webhookEndpointService.getEndpoint(req.merchant.id)) // never the secret
})
