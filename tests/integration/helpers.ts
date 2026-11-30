// Shared helpers for integration tests: a real API on a random port and
// throwaway merchants with real test-mode provider credentials.
import { spawn, type ChildProcess } from 'node:child_process'
import type { AddressInfo } from 'node:net'
import { buildApp } from '../../src/api/app'
import { db } from '../../src/config/db'
import { kafka, TOPICS } from '../../src/config/kafka'
import { redis } from '../../src/config/redis'
import { merchantService } from '../../src/modules/merchants/merchant.service'
import { providerConfigService } from '../../src/modules/providers/providerConfig.service'
import type { ProviderName } from '../../src/providers/PaymentProvider'

export const startApi = async () => {
  const server = buildApp().listen(0)
  await new Promise<void>((resolve) => server.once('listening', () => resolve()))
  const { port } = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

export const RAZORPAY_TEST_CREDS = {
  key_id: process.env['RAZORPAY_TEST_KEY_ID']!,
  key_secret: process.env['RAZORPAY_TEST_KEY_SECRET']!,
  webhook_secret: 'test_razorpay_webhook_secret',
}

export const STRIPE_TEST_CREDS = {
  key_id: 'stripe_test',
  key_secret: process.env['STRIPE_TEST_SECRET_KEY']!,
  webhook_secret: process.env['STRIPE_TEST_WEBHOOK_SECRET']!,
}

// This machine's route to Razorpay is intermittently slow on the FIRST connections of a
// process (15-25 s, then fast). Tests with a short provider timeout warm the path up first,
// so they test our logic, not the network. (The app itself handles a slow provider by
// design: timeout → lookup → 502 provider_unavailable, never a double charge.)
export const warmUpRazorpay = async (maxWaitMs = 90_000) => {
  const { default: Razorpay } = await import('razorpay')
  const client = new Razorpay({ key_id: RAZORPAY_TEST_CREDS.key_id, key_secret: RAZORPAY_TEST_CREDS.key_secret })
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    const t = Date.now()
    try {
      await client.orders.all({ count: 1 })
      if (Date.now() - t < 2_000) return
    } catch {
      /* keep trying */
    }
  }
  throw new Error('Razorpay API not reachable quickly from this machine')
}

export const warmUpStripe = async (maxWaitMs = 90_000) => {
  const { default: Stripe } = await import('stripe')
  const stripe = new Stripe(STRIPE_TEST_CREDS.key_secret, { maxNetworkRetries: 0, timeout: 30_000 })
  const deadline = Date.now() + maxWaitMs
  while (Date.now() < deadline) {
    const t = Date.now()
    try {
      await stripe.balance.retrieve()
      if (Date.now() - t < 2_000) return
    } catch {
      /* keep trying */
    }
  }
  throw new Error('Stripe API not reachable quickly from this machine')
}

type ProviderSetup = { provider: ProviderName; creds: typeof RAZORPAY_TEST_CREDS; priority: number }

const createdMerchants: string[] = []

export const createTestMerchant = async (name: string, providers: ProviderSetup[] = []) => {
  const merchant = await merchantService.createMerchant(`it-${name}`)
  createdMerchants.push(merchant.id)
  for (const p of providers) {
    await providerConfigService.saveCredentials(merchant.id, p.provider, p.creds, p.priority)
  }
  return { merchantId: merchant.id, apiKey: merchant.apiKey }
}

// Cascades to payments, provider configs, idempotency keys, ledger, deliveries.
// Outbox rows have no FK (they outlive payments by design), so delete those explicitly.
export const deleteTestMerchants = async () => {
  for (const id of createdMerchants.splice(0)) {
    const payments = await db.orm.public.Payment.where({ merchantId: id }).select('id').all()
    if (payments.length > 0) {
      await db.orm.public.Outbox.where((o) => o.aggregateId.in(payments.map((p) => p.id))).deleteAndCount()
    }
    await db.orm.public.Merchant.where({ id }).delete()
  }
}

// Close everything a test file may have opened, so vitest can exit.
export const closeConnections = async () => {
  await db.close()
  if (redis.status === 'ready' || redis.status === 'connecting') await redis.quit().catch(() => {})
}

export const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

// Poll until `check` returns a truthy value (or time out).
export const waitFor = async <T>(check: () => Promise<T>, timeoutMs = 30_000, everyMs = 250): Promise<NonNullable<T>> => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value as NonNullable<T>
    if (Date.now() > deadline) throw new Error(`waitFor: timed out after ${timeoutMs} ms`)
    await sleep(everyMs)
  }
}

// Run a real worker process (relay, ledger, webhooks, reconciler) exactly as production does.
export const spawnWorker = (entry: string, env: Record<string, string> = {}): ChildProcess => {
  const child = spawn(process.execPath, ['--require', './scripts/prisma-dns.cjs', '--env-file=.env', '--import', 'tsx', entry], {
    cwd: process.cwd(),
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stderr?.resume()
  return child
}

// Resolves once the worker logs its "... started" line (or rejects on timeout / early exit).
export const workerReady = (child: ChildProcess, timeoutMs = 60_000) =>
  new Promise<void>((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => reject(new Error('worker did not start in time')), timeoutMs)
    child.once('exit', (code) => reject(new Error(`worker exited early with code ${code}`)))
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString()
      if (/"msg":"[^"]*started"/.test(buf)) {
        clearTimeout(timer)
        child.stdout?.removeAllListeners('data')
        child.stdout?.resume()
        resolve()
      }
    })
  })

export const stopWorker = (child: ChildProcess, signal: NodeJS.Signals = 'SIGTERM') =>
  new Promise<void>((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve()
    child.once('exit', () => resolve())
    child.kill(signal)
  })

// Read payment-events from the beginning with a throwaway consumer group and collect
// messages until `done(messages)` is true.
export const collectPaymentEvents = async (
  done: (msgs: Array<{ key: string; value: any; partition: number; offset: string }>) => boolean,
  timeoutMs = 60_000,
) => {
  const consumer = kafka.consumer({ groupId: `it-collector-${Date.now()}-${Math.random()}` })
  const msgs: Array<{ key: string; value: any; partition: number; offset: string }> = []
  await consumer.connect()
  await consumer.subscribe({ topic: TOPICS.PAYMENT_EVENTS, fromBeginning: true })
  await consumer.run({
    eachMessage: async ({ message, partition }) => {
      let value: any = null
      try {
        value = JSON.parse(message.value?.toString() ?? 'null')
      } catch {
        value = null // poison messages from other tests: not our concern here
      }
      msgs.push({
        key: message.key?.toString() ?? '',
        value,
        partition,
        offset: message.offset,
      })
    },
  })
  try {
    await waitFor(async () => done(msgs), timeoutMs, 200)
  } finally {
    await consumer.disconnect()
  }
  return msgs
}

export const api = (baseUrl: string, apiKey: string) => {
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, body: text ? (JSON.parse(text) as any) : null }
  }
  return {
    get: (path: string) => call('GET', path),
    post: (path: string, body?: unknown, headers?: Record<string, string>) => call('POST', path, body, headers),
    put: (path: string, body?: unknown, headers?: Record<string, string>) => call('PUT', path, body, headers),
  }
}
