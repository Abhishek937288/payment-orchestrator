'use client'
import Link from 'next/link'
import { useActionState } from 'react'
import { registerMerchant, type RegisterState } from '../actions'

export function RegisterForm() {
  const [state, action, pending] = useActionState<RegisterState, FormData>(registerMerchant, {})

  if (state.apiKey) {
    return (
      <div className="panel">
        <h1>Merchant created</h1>
        <p>Merchant id: <code>{state.merchantId}</code></p>
        <p><strong>Your API key — shown only once.</strong> Copy it now; the platform stores only a hash of it.</p>
        <pre className="mono panel" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{state.apiKey}</pre>
        <p className="muted">Your server sends it as <code>Authorization: Bearer &lt;key&gt;</code>. This dashboard is already signed in with it.</p>
        <Link href="/settings">Next: add a payment provider →</Link>
      </div>
    )
  }

  return (
    <div className="panel" style={{ maxWidth: 480 }}>
      <h1>Register a merchant</h1>
      {state.error && <div className="flash bad" role="alert">{state.error}</div>}
      <form action={action} className="row">
        <input name="name" placeholder="Business name" aria-label="Business name" maxLength={100} style={{ flex: 1 }} required />
        <button type="submit" disabled={pending}>{pending ? 'Creating…' : 'Register'}</button>
      </form>
      <p className="muted">Already registered? <Link href="/">Connect with your API key</Link></p>
    </div>
  )
}
