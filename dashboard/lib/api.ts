// Server-only API client. The merchant's API key lives in an httpOnly cookie and is
// only ever read here, on the Next.js server; it never reaches browser JavaScript.
import 'server-only'
import { cookies } from 'next/headers'

export const API_URL = process.env.ORCHESTRATOR_API_URL ?? 'http://localhost:3000'
export const KEY_COOKIE = 'po_api_key'

export type Payment = {
  id: string
  amount: number
  amount_refunded: number
  currency: string
  status: 'created' | 'authorized' | 'captured' | 'failed' | 'refunded'
  provider: string | null
  provider_payment_id: string | null
  metadata: Record<string, unknown>
  created_at: string
  updated_at: string
}

export type PaymentEvent = { event_id: string; type: string; published: boolean; created_at: string; payload: { requestId?: string; version?: number; data?: { refundAmount?: number } } }

export type Delivery = {
  id: string
  event_id: string
  event_type: string | null
  payment_id: string | null
  state: 'pending' | 'delivered' | 'retrying' | 'failed'
  attempt: number
  last_status_code: number | null
  last_error: string | null
  next_retry_at: string | null
  created_at: string
  updated_at: string
}

export type ApiError = { status: number; code: string; message: string }

export const apiKey = async () => (await cookies()).get(KEY_COOKIE)?.value

export async function api<T>(path: string, init: RequestInit = {}): Promise<{ ok: true; data: T } | { ok: false; error: ApiError }> {
  const key = await apiKey()
  if (!key) return { ok: false, error: { status: 401, code: 'unauthorized', message: 'Not connected' } }
  let res: Response
  try {
    res = await fetch(`${API_URL}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
      cache: 'no-store',
    })
  } catch {
    return { ok: false, error: { status: 0, code: 'api_unreachable', message: `Cannot reach the API at ${API_URL}` } }
  }
  const body = (await res.json().catch(() => null)) as { error?: { code: string; message: string } } | null
  if (!res.ok) {
    return { ok: false, error: { status: res.status, code: body?.error?.code ?? 'error', message: body?.error?.message ?? res.statusText } }
  }
  return { ok: true, data: body as T }
}

export const money = (amount: number, currency: string) => {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: currency.trim() }).format(amount / 100)
  } catch {
    return `${amount} ${currency}`
  }
}

export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-GB', { hour12: false }) : '—')
