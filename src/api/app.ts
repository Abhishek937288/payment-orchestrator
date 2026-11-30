import express, { type NextFunction, type Request, type Response } from 'express'
import { ProviderError } from '../providers/errors'
import { AppError } from '../shared/errors'
import { logger } from '../shared/logger'
import { requireAuth } from './middleware/auth'
import { rateLimit } from './middleware/rateLimit'
import { requestId } from './middleware/requestId'
import { inboundWebhooksRouter } from './routes/inboundWebhooks'
import { merchantsRouter } from './routes/merchants'
import { paymentsRouter } from './routes/payments'
import { providersRouter } from './routes/providers'
import { webhookDeliveriesRouter } from './routes/webhookDeliveries'
import { webhookEndpointRouter } from './routes/webhookEndpoint'

export const buildApp = () => {
  const app = express()
  app.disable('x-powered-by')

  app.use(requestId) // 12.3: first, so every log line and event carries it

  // Provider webhooks need the RAW body for signature checks: mount before express.json.
  app.use('/webhooks', inboundWebhooksRouter)

  app.use(express.json({ limit: '100kb' }))

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' })
  })

  app.use('/v1/merchants', merchantsRouter)
  app.use('/v1/providers', requireAuth, rateLimit, providersRouter)
  app.use('/v1/payments', requireAuth, rateLimit, paymentsRouter)
  app.use('/v1/webhook-endpoint', requireAuth, rateLimit, webhookEndpointRouter)
  app.use('/v1/webhook-deliveries', requireAuth, rateLimit, webhookDeliveriesRouter)

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: { code: 'not_found', message: 'Route not found' } })
  })

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: { ...err.details, code: err.code, message: err.message },
      })
      return
    }

    // Malformed JSON body (body-parser): the client's fault, not a 500.
    if ((err as { type?: string }).type === 'entity.parse.failed') {
      res.status(400).json({ error: { code: 'invalid_json', message: 'Request body is not valid JSON' } })
      return
    }
    if ((err as { type?: string }).type === 'entity.too.large') {
      res.status(413).json({ error: { code: 'payload_too_large', message: 'Request body is too large' } })
      return
    }

    // Safety net: a provider failure no service converted.
    if (err instanceof ProviderError) {
      logger.warn({ provider: err.provider, kind: err.kind, code: err.providerCode }, 'unmapped provider error')
      res.status(502).json({ error: { code: 'provider_error', message: 'Payment provider request failed' } })
      return
    }

    logger.error({ err }, 'unhandled error')
    res.status(500).json({
      error: { code: 'internal_error', message: 'Internal server error' },
    })
  })

  return app
}
