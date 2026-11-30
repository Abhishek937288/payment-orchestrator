import Link from 'next/link'
import { redirect } from 'next/navigation'
import { api, type Delivery } from '@/lib/api'
import { Flash } from '../Flash'
import { DeliveryTable } from '../payments/[id]/page'

const STATES = ['pending', 'retrying', 'delivered', 'failed'] as const

export default async function Deliveries({
  searchParams,
}: {
  searchParams: Promise<{ state?: string; cursor?: string; flash?: string; error?: string }>
}) {
  const { state, cursor, flash, error } = await searchParams
  const qs = new URLSearchParams({ limit: '25' })
  if (state) qs.set('state', state)
  if (cursor) qs.set('cursor', cursor)
  const res = await api<{ data: Delivery[]; next_cursor: string | null }>(`/v1/webhook-deliveries?${qs}`)
  if (!res.ok && res.error.status === 401) redirect('/')
  const here = `/deliveries${state ? `?state=${state}` : ''}`

  return (
    <>
      <h1>Webhook deliveries</h1>
      <Flash flash={flash} error={error ?? (res.ok ? undefined : res.error.message)} />
      <p className="row">
        <Link href="/deliveries">All</Link>
        {STATES.map((s) => (
          <Link key={s} href={`/deliveries?state=${s}`} style={{ fontWeight: state === s ? 600 : 400 }}>{s}</Link>
        ))}
      </p>
      {res.ok && (res.data.data.length === 0 ? <p className="muted">No deliveries.</p> : <DeliveryTable deliveries={res.data.data} back={here} />)}
      {res.ok && res.data.next_cursor && (
        <div className="pager">
          <Link href={`/deliveries?${new URLSearchParams({ ...(state ? { state } : {}), cursor: res.data.next_cursor })}`}>Older →</Link>
        </div>
      )}
    </>
  )
}
