import { randomUUID } from 'node:crypto'
import Link from 'next/link'
import { redirect } from 'next/navigation'
import { api, money, when, type Delivery, type Payment, type PaymentEvent } from '@/lib/api'
import { capture, refund, replay } from '../../actions'
import { Badge, Flash } from '../../Flash'

export default async function PaymentDetail({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ flash?: string; error?: string }>
}) {
  const { id } = await params
  const { flash, error } = await searchParams
  const [payment, events, deliveries] = await Promise.all([
    api<Payment>(`/v1/payments/${id}`),
    api<{ data: PaymentEvent[] }>(`/v1/payments/${id}/events`),
    api<{ data: Delivery[] }>(`/v1/webhook-deliveries?limit=100`),
  ])
  if (!payment.ok && payment.error.status === 401) redirect('/')
  if (!payment.ok) return <Flash error={payment.error.message} />
  const p = payment.data
  const refundable = p.amount - p.amount_refunded
  const mine = deliveries.ok ? deliveries.data.data.filter((d) => d.payment_id === p.id) : []

  return (
    <>
      <p><Link href="/payments">← Payments</Link></p>
      <h1 className="row">
        <span className="mono">{p.id}</span> <Badge value={p.status} />
      </h1>
      <Flash flash={flash} error={error} />

      <div className="panel grid">
        <span className="muted">Amount</span><span>{money(p.amount, p.currency)}</span>
        <span className="muted">Refunded</span><span>{money(p.amount_refunded, p.currency)}</span>
        <span className="muted">Provider</span><span>{p.provider ?? '—'} <span className="mono muted">{p.provider_payment_id ?? ''}</span></span>
        <span className="muted">Created</span><span>{when(p.created_at)}</span>
        <span className="muted">Updated</span><span>{when(p.updated_at)}</span>
        <span className="muted">Metadata</span><span className="mono">{JSON.stringify(p.metadata)}</span>
      </div>

      {(p.status === 'authorized' || p.status === 'captured') && (
        <>
          <h2>Actions</h2>
          <div className="panel row">
            {p.status === 'authorized' && (
              <form action={capture}>
                <input type="hidden" name="id" value={p.id} />
                <button type="submit">Capture {money(p.amount, p.currency)}</button>
              </form>
            )}
            {p.status === 'captured' && refundable > 0 && (
              <form action={refund} className="row">
                <input type="hidden" name="id" value={p.id} />
                <input type="hidden" name="idempotencyKey" value={randomUUID()} />
                <input name="amount" type="number" min={1} max={refundable} placeholder={`up to ${refundable}`} aria-label="Refund amount in the smallest currency unit" />
                <button type="submit">Refund</button>
                <span className="muted">Smallest currency unit; empty = everything left ({money(refundable, p.currency)}).</span>
              </form>
            )}
          </div>
        </>
      )}

      <h2>Event timeline</h2>
      <div className="panel">
        {events.ok && events.data.data.length > 0 ? (
          <ul className="timeline">
            {events.data.data.map((e) => (
              <li key={e.event_id}>
                <strong>{e.type}</strong>{' '}
                {e.payload.data?.refundAmount !== undefined && <span>({money(e.payload.data.refundAmount, p.currency)})</span>}{' '}
                <span className="muted">{when(e.created_at)}</span>
                <div className="muted mono">
                  {e.event_id} · v{e.payload.version ?? '?'} · {e.published ? 'published to Kafka' : 'waiting for relay'}
                  {e.payload.requestId ? ` · ${e.payload.requestId}` : ''}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">No events.</p>
        )}
      </div>

      <h2>Webhook deliveries</h2>
      {mine.length === 0 ? (
        <p className="muted">None (no webhook endpoint, or not delivered yet).</p>
      ) : (
        <DeliveryTable deliveries={mine} back={`/payments/${p.id}`} />
      )}
    </>
  )
}

export function DeliveryTable({ deliveries, back }: { deliveries: Delivery[]; back: string }) {
  return (
    <table>
      <thead>
        <tr>
          <th>Event</th>
          <th>State</th>
          <th className="num">Attempts</th>
          <th>Last result</th>
          <th>Next retry</th>
          <th />
        </tr>
      </thead>
      <tbody>
        {deliveries.map((d) => (
          <tr key={d.id}>
            <td>
              {d.event_type}
              <div className="mono muted">{d.id}</div>
            </td>
            <td><Badge value={d.state} /></td>
            <td className="num">{d.attempt}</td>
            <td>{d.last_status_code ?? '—'} <span className="muted">{d.last_error ?? ''}</span></td>
            <td className="muted">{when(d.next_retry_at)}</td>
            <td>
              <form action={replay}>
                <input type="hidden" name="id" value={d.id} />
                <input type="hidden" name="back" value={back} />
                <button className="secondary" type="submit">Replay</button>
              </form>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
