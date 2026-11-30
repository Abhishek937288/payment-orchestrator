// 12.3: every request gets an ID (the caller's X-Request-Id if it looks sane, else a new one).
// It is echoed back, attached to every log line, and stamped on outbox events.
import { randomBytes } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { runWithRequestContext } from '../../shared/requestContext'

const SAFE_ID = /^[A-Za-z0-9._-]{1,100}$/

export const requestId = (req: Request, res: Response, next: NextFunction) => {
  const incoming = req.get('x-request-id')
  const id = incoming && SAFE_ID.test(incoming) ? incoming : `req_${randomBytes(12).toString('hex')}`
  res.setHeader('X-Request-Id', id)
  runWithRequestContext({ requestId: id }, () => next())
}
