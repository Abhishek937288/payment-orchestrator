// 8.8: a fake merchant endpoint for demos and tests. Verifies our signature and fails
// a configurable share of requests with 500, to exercise retries.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { SIGNATURE_HEADER, verifySignature } from './signature'

export type Received = { eventId: string; type: string; validSignature: boolean; answered: number; at: Date; body: unknown }

export const startFakeMerchant = async (opts: { secret: () => string | undefined; failRate: number; port?: number; log?: boolean }) => {
  const received: Received[] = []
  let failRate = opts.failRate

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const secret = opts.secret()
      const valid = !!secret && verifySignature(secret, raw, req.headers[SIGNATURE_HEADER.toLowerCase()] as string | undefined)
      let body: unknown = null
      try {
        body = JSON.parse(raw)
      } catch {
        /* keep null */
      }
      // Bad signature → 401 (a real merchant must reject it). Otherwise fail at random.
      const answered = !valid ? 401 : Math.random() < failRate ? 500 : 200
      received.push({
        eventId: String(req.headers['x-event-id'] ?? ''),
        type: String(req.headers['x-event-type'] ?? ''),
        validSignature: valid,
        answered,
        at: new Date(),
        body,
      })
      if (opts.log) {
        console.log(`${new Date().toISOString()} ${answered} ${req.headers['x-event-type']} ${req.headers['x-event-id']} signature=${valid ? 'ok' : 'INVALID'}`)
      }
      res.writeHead(answered, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: answered === 200 }))
    })
  })

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/webhooks`,
    received,
    setFailRate: (r: number) => {
      failRate = r
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
