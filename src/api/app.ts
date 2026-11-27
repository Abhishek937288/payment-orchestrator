import express, { type NextFunction, type Request, type Response } from 'express'
import { AppError } from '../shared/errors'
import { logger } from '../shared/logger'
import { merchantsRouter } from './routes/merchants'
import { requireAuth } from './middleware/auth'
import { providersRouter } from './routes/providers'

export const buildApp = () => {
  const app = express()

  app.use(express.json())

  app.get('/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' })
  })

  app.use('/v1/merchants', merchantsRouter)
  app.use('/v1/providers', requireAuth, providersRouter)

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppError) {
      res.status(err.statusCode).json({
        error: { code: err.code, message: err.message },
      })
      return
    }

    logger.error({ err }, 'unhandled error')
    res.status(500).json({
      error: { code: 'internal_error', message: 'Internal server error' },
    })
  })

  return app
}
