import pino, { type DestinationStream } from 'pino'
import { currentRequestId } from './requestContext'

// Field names that must never appear in logs, wherever they sit in a logged object.
const SECRET_FIELDS = [
  'authorization',
  'credentials',
  'key_secret',
  'keySecret',
  'webhook_secret',
  'webhookSecret',
  'signing_secret',
  'signingSecret',
  'api_key',
  'apiKey',
  'masterKey',
  'MASTER_KEY',
  'dataKey',
  'credentialsEnc',
  'dataKeyEnc',
]

// pino matches exact paths, and `*` covers exactly one level (there is no
// any-depth wildcard). Cover the top level plus two levels down, e.g.
// `credentials`, `body.credentials`, `req.body.credentials`.
const atDepths = (path: string) => [path, `*.${path}`, `*.*.${path}`]

export const REDACT_PATHS = [
  ...SECRET_FIELDS.flatMap(atDepths),
  // Request headers (e.g. `{ req }` or `{ headers }` logged as a whole).
  ...atDepths('headers.authorization'),
  ...atDepths('headers["x-api-key"]'),
]

// `destination` is for tests; the app logs to stdout.
export const createLogger = (destination?: DestinationStream) =>
  pino(
    {
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      // 12.3: every log line written while handling a request carries its request ID.
      mixin: () => {
        const requestId = currentRequestId()
        return requestId ? { requestId } : {}
      },
    },
    destination,
  )

export const logger = createLogger()
