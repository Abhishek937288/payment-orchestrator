import { redirect } from 'next/navigation'
import { api, API_URL } from '@/lib/api'
import { Flash } from '../Flash'
import { ProviderForm, WebhookEndpointForm } from './SettingsForms'

type ProviderConfig = { id: string; provider: string; priority: number; key_hint: string; is_active: boolean }

export default async function Settings() {
  const [providers, endpoint] = await Promise.all([
    api<{ data: ProviderConfig[] }>('/v1/providers'),
    api<{ url: string | null }>('/v1/webhook-endpoint'),
  ])
  if (!providers.ok && providers.error.status === 401) redirect('/')
  if (!providers.ok) return <Flash error={providers.error.message} />

  return (
    <>
      <h1>Settings</h1>

      <h2>1. Payment providers</h2>
      <p className="muted">Payments go to the active provider with the lowest priority number; if it refuses, the next one is tried.</p>
      {providers.data.data.length === 0 ? (
        <p className="muted">None yet — add one below before creating payments (otherwise <code>POST /v1/payments</code> returns 422).</p>
      ) : (
        <table style={{ marginBottom: 12 }}>
          <thead><tr><th>Provider</th><th className="num">Priority</th><th>Key</th><th>Active</th></tr></thead>
          <tbody>
            {providers.data.data.map((p) => (
              <tr key={p.id}><td>{p.provider}</td><td className="num">{p.priority}</td><td className="mono">…{p.key_hint}</td><td>{p.is_active ? 'yes' : 'no'}</td></tr>
            ))}
          </tbody>
        </table>
      )}
      <ProviderForm />

      <h2>2. Webhook endpoint (your server)</h2>
      <p className="muted">Where we send <code>payment.*</code> events. Current: <code>{endpoint.ok ? (endpoint.data.url ?? 'not set') : '—'}</code></p>
      <WebhookEndpointForm current={endpoint.ok ? endpoint.data.url : null} />

      <h2>3. Provider webhooks (provider → us)</h2>
      <p className="muted">
        In the Razorpay / Stripe dashboard, point webhooks at <code>{API_URL}/webhooks/&lt;razorpay|stripe&gt;/&lt;your merchant id&gt;</code>
        {' '}using the same webhook secret you saved above. Locally, expose the API with <code>ngrok http 3000</code> first.
      </p>
    </>
  )
}
