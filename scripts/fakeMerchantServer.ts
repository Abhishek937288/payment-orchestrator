// 8.8: run a fake merchant webhook receiver.
//   FAKE_MERCHANT_SECRET=whsec_... FAKE_MERCHANT_PORT=4000 FAKE_MERCHANT_FAIL_RATE=0.5 npm run fake-merchant
// Then: PUT /v1/webhook-endpoint {"url":"http://localhost:4000/webhooks"} and put the
// returned signing_secret in FAKE_MERCHANT_SECRET.
import { startFakeMerchant } from '../src/webhooks/fakeMerchant'

const port = Number(process.env['FAKE_MERCHANT_PORT'] ?? 4000)
const failRate = Number(process.env['FAKE_MERCHANT_FAIL_RATE'] ?? 0.5)
const fake = await startFakeMerchant({ secret: () => process.env['FAKE_MERCHANT_SECRET'], failRate, port, log: true })
console.log(`fake merchant listening on ${fake.url} (fail rate ${failRate * 100}%)`)
if (!process.env['FAKE_MERCHANT_SECRET']) console.log('warning: FAKE_MERCHANT_SECRET not set, every signature will be rejected')
