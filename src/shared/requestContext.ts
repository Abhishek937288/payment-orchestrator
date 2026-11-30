// 12.3: per-request context carried across async calls (AsyncLocalStorage), so the
// request ID reaches logs and outbox events without threading it through every function.
import { AsyncLocalStorage } from 'node:async_hooks'

type RequestContext = { requestId: string }

const storage = new AsyncLocalStorage<RequestContext>()

export const runWithRequestContext = <T>(ctx: RequestContext, fn: () => T): T => storage.run(ctx, fn)

export const currentRequestId = (): string | undefined => storage.getStore()?.requestId
