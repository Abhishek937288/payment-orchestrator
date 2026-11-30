'use client'
import { useActionState } from 'react'
import { addProvider, setWebhookEndpoint, type FormState } from '../actions'

const Result = ({ state }: { state: FormState }) =>
  state.error ? <div className="flash bad" role="alert">{state.error}</div> : state.ok ? <div className="flash ok" role="status">{state.ok}</div> : null

export function ProviderForm() {
  const [state, action, pending] = useActionState<FormState, FormData>(addProvider, {})
  return (
    <form action={action} className="panel" style={{ display: 'grid', gap: 8, maxWidth: 560 }}>
      <Result state={state} />
      <label className="row">Provider
        <select name="provider" defaultValue="razorpay">
          <option value="razorpay">Razorpay</option>
          <option value="stripe">Stripe</option>
        </select>
        Priority <input name="priority" type="number" min={1} max={100} defaultValue={1} style={{ width: 80 }} aria-label="Priority (1 = tried first)" />
      </label>
      <input name="keyId" placeholder="Key id (Razorpay rzp_test_…; Stripe: any label)" aria-label="Key id" />
      <input name="keySecret" type="password" placeholder="Key secret (Razorpay secret / Stripe sk_test_…)" aria-label="Key secret" required />
      <input name="webhookSecret" type="password" placeholder="Provider webhook secret (Razorpay webhook secret / Stripe whsec_…)" aria-label="Provider webhook secret" required />
      <div className="row">
        <button type="submit" disabled={pending}>{pending ? 'Saving…' : 'Save provider'}</button>
        <span className="muted">Saving the same provider again rotates its keys.</span>
      </div>
    </form>
  )
}

export function WebhookEndpointForm({ current }: { current: string | null }) {
  const [state, action, pending] = useActionState<FormState, FormData>(setWebhookEndpoint, {})
  return (
    <form action={action} className="panel" style={{ display: 'grid', gap: 8, maxWidth: 560 }}>
      <Result state={state} />
      {state.secret && (
        <div>
          <strong>Signing secret — shown only once.</strong> Verify every webhook&apos;s <code>X-Signature</code> with it.
          <pre className="mono panel" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{state.secret}</pre>
        </div>
      )}
      <div className="row">
        <input name="url" type="url" defaultValue={current ?? ''} placeholder="https://your-server.example/webhooks" aria-label="Webhook URL" style={{ flex: 1 }} required />
        <button type="submit" disabled={pending}>{pending ? 'Saving…' : current ? 'Update & rotate secret' : 'Save'}</button>
      </div>
      <span className="muted">https only (http://localhost is allowed in development).</span>
    </form>
  )
}
