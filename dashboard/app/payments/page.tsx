import Link from 'next/link'
import { redirect } from 'next/navigation'
import { api, money, when, type Payment } from '@/lib/api'
import { Badge, Flash } from '../Flash'

export default async function Payments({ searchParams }: { searchParams: Promise<{ cursor?: string }> }) {
  const { cursor } = await searchParams
  const res = await api<{ data: Payment[]; next_cursor: string | null }>(`/v1/payments?limit=25${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`)
  if (!res.ok && res.error.status === 401) redirect('/')
  if (!res.ok) return <Flash error={res.error.message} />

  return (
    <>
      <h1>Payments</h1>
      {res.data.data.length === 0 ? (
        <p className="muted">No payments yet. Create one with <code>POST /v1/payments</code>.</p>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Payment</th>
              <th>Status</th>
              <th className="num">Amount</th>
              <th className="num">Refunded</th>
              <th>Provider</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {res.data.data.map((p) => (
              <tr key={p.id}>
                <td><Link href={`/payments/${p.id}`} className="mono">{p.id}</Link></td>
                <td><Badge value={p.status} /></td>
                <td className="num">{money(p.amount, p.currency)}</td>
                <td className="num">{p.amount_refunded ? money(p.amount_refunded, p.currency) : '—'}</td>
                <td>{p.provider ?? '—'}</td>
                <td className="muted">{when(p.created_at)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <div className="pager">
        {cursor && <Link href="/payments">← Newest</Link>}
        {res.data.next_cursor && <Link href={`/payments?cursor=${encodeURIComponent(res.data.next_cursor)}`} style={{ marginLeft: 16 }}>Older →</Link>}
      </div>
    </>
  )
}
