'use server'
import { randomUUID } from 'node:crypto'
import { cookies } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import { api, API_URL, KEY_COOKIE } from '@/lib/api'

export async function connect(formData: FormData) {
  const key = String(formData.get('apiKey') ?? '').trim()
  if (!key) redirect('/?error=Enter+an+API+key')
  // Check the key before storing it.
  const res = await fetch(`${API_URL}/v1/payments?limit=1`, { headers: { authorization: `Bearer ${key}` }, cache: 'no-store' }).catch(() => null)
  if (!res) redirect(`/?error=${encodeURIComponent(`Cannot reach the API at ${API_URL}`)}`)
  if (res.status === 401) redirect('/?error=That+API+key+was+rejected')
  ;(await cookies()).set(KEY_COOKIE, key, { httpOnly: true, sameSite: 'strict', path: '/', secure: process.env.NODE_ENV === 'production' })
  redirect('/payments')
}

export async function disconnect() {
  ;(await cookies()).delete(KEY_COOKIE)
  redirect('/')
}

export async function capture(formData: FormData) {
  const id = String(formData.get('id'))
  const r = await api(`/v1/payments/${id}/capture`, { method: 'POST' })
  revalidatePath(`/payments/${id}`)
  redirect(`/payments/${id}${r.ok ? '?flash=Captured' : `?error=${encodeURIComponent(r.error.message)}`}`)
}

export async function refund(formData: FormData) {
  const id = String(formData.get('id'))
  const raw = String(formData.get('amount') ?? '').trim()
  const body = raw ? { amount: Math.round(Number(raw)) } : {}
  // Each click is a new operation; a double-submit of the same form reuses the key.
  const key = String(formData.get('idempotencyKey') ?? randomUUID())
  const r = await api(`/v1/payments/${id}/refund`, { method: 'POST', body: JSON.stringify(body), headers: { 'idempotency-key': key } })
  revalidatePath(`/payments/${id}`)
  redirect(`/payments/${id}${r.ok ? '?flash=Refund+accepted' : `?error=${encodeURIComponent(r.error.message)}`}`)
}

export async function replay(formData: FormData) {
  const id = String(formData.get('id'))
  const back = String(formData.get('back') ?? '/deliveries')
  const r = await api<{ state: string }>(`/v1/webhook-deliveries/${id}/replay`, { method: 'POST' })
  revalidatePath('/deliveries')
  const sep = back.includes('?') ? '&' : '?'
  redirect(`${back}${sep}${r.ok ? `flash=${encodeURIComponent(`Replayed: ${r.data.state}`)}` : `error=${encodeURIComponent(r.error.message)}`}`)
}

// ---------------------------------------------------------------------------
// Onboarding: register a merchant, add provider credentials, set the webhook endpoint.
// These return a result (instead of redirecting) because the API key and the webhook
// signing secret are shown exactly ONCE and must be rendered from the action's response.
// ---------------------------------------------------------------------------

export type RegisterState = { error?: string; merchantId?: string; apiKey?: string }

export async function registerMerchant(_prev: RegisterState, formData: FormData): Promise<RegisterState> {
  const name = String(formData.get('name') ?? '').trim()
  if (!name) return { error: 'Enter a business name' }
  const res = await fetch(`${API_URL}/v1/merchants`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
    cache: 'no-store',
  }).catch(() => null)
  if (!res) return { error: `Cannot reach the API at ${API_URL}` }
  const body = (await res.json().catch(() => null)) as { id?: string; api_key?: string; error?: { message: string } } | null
  if (!res.ok || !body?.api_key) return { error: body?.error?.message ?? `Registration failed (${res.status})` }

  // Signed in straight away; the key is also shown once so the merchant can save it.
  ;(await cookies()).set(KEY_COOKIE, body.api_key, { httpOnly: true, sameSite: 'strict', path: '/', secure: process.env.NODE_ENV === 'production' })
  return { merchantId: body.id, apiKey: body.api_key }
}

export type FormState = { error?: string; ok?: string; secret?: string }

export async function addProvider(_prev: FormState, formData: FormData): Promise<FormState> {
  const provider = String(formData.get('provider'))
  const body = {
    provider,
    priority: Number(formData.get('priority') ?? 1),
    credentials: {
      key_id: String(formData.get('keyId') ?? '').trim() || `${provider}_key`,
      key_secret: String(formData.get('keySecret') ?? '').trim(),
      webhook_secret: String(formData.get('webhookSecret') ?? '').trim(),
    },
  }
  const r = await api<{ provider: string; key_hint: string }>('/v1/providers', { method: 'POST', body: JSON.stringify(body) })
  revalidatePath('/settings')
  return r.ok ? { ok: `Saved ${r.data.provider} (key …${r.data.key_hint}). Credentials are stored encrypted.` } : { error: r.error.message }
}

export async function setWebhookEndpoint(_prev: FormState, formData: FormData): Promise<FormState> {
  const url = String(formData.get('url') ?? '').trim()
  const r = await api<{ url: string; signing_secret: string }>('/v1/webhook-endpoint', { method: 'PUT', body: JSON.stringify({ url }) })
  revalidatePath('/settings')
  return r.ok ? { ok: `Webhooks will be sent to ${r.data.url}`, secret: r.data.signing_secret } : { error: r.error.message }
}
