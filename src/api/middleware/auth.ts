import type { NextFunction, Request, Response } from 'express'
import { merchantService } from '../../modules/merchants/merchant.service'
import { httpError } from '../../shared/errors'

export const requireAuth = async (req: Request, _res: Response, next: NextFunction) => {
  const [scheme, key] = req.headers.authorization?.split(' ') ?? []
  if (scheme !== 'Bearer' || !key) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  const merchant = await merchantService.findByApiKey(key)
  if (!merchant) throw httpError(401, 'unauthorized', 'Missing or invalid API key')

  req.merchant = merchant
  next()
} 