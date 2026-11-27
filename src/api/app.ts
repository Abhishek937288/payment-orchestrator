import express, { type NextFunction, type Request, type Response } from 'express'
import { AppError } from '../shared/errors'
import { logger } from '../shared/logger'
import { merchantsRouter } from './routes/merchants'
import { requireAuth } from './middleware/auth'
import { providersRouter } from './routes/providers'
import { paymentsRouter } from './routes/payments'
import { ProviderError } from '../providers/errors'

export const buildApp = () => {
  const app = express()

  app.use(express.json())

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' })
  })

  app.use('/v1/merchants', merchantsRouter)
  app.use('/v1/providers', requireAuth, providersRouter)

  app.use('/v1/providers', requireAuth, providersRouter)
  app.use('/v1/payments', requireAuth, paymentsRouter)

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: { ...err.details, code: err.code, message: err.message },
      })
      return
    }

     // Safety net: a provider failure no service converted (e.g. future capture/refund paths).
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
