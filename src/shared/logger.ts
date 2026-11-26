import pino from 'pino'

export const logger = pino({
  redact: {
    paths: [
      'authorization',
      'credentials',
      'key_secret',
      'keySecret',
      'signing_secret',
      'signingSecret',
      'apiKey',
      'masterKey',
      'MASTER_KEY',
      'req.headers.authorization',
      'req.headers["x-api-key"]',
    ],
    censor: '[REDACTED]',
  },
})
