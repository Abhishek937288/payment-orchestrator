import Link from 'next/link'
import { redirect } from 'next/navigation'
import { apiKey, API_URL } from '@/lib/api'
import { connect } from './actions'
import { Flash } from './Flash'

export default async function Home({ searchParams }: { searchParams: Promise<{ error?: string }> }) {
  if (await apiKey()) redirect('/payments')
  const { error } = await searchParams
  return (
    <div className="panel" style={{ maxWidth: 480 }}>
      <h1>Connect</h1>
      <Flash error={error} />
      <p className="muted">
        Paste a merchant API key. It is stored in an httpOnly cookie and only used by this dashboard&apos;s server to call{' '}
        <code>{API_URL}</code>.
      </p>
      <form action={connect} className="row">
        <input name="apiKey" type="password" placeholder="sk_live_…" aria-label="Merchant API key" style={{ flex: 1 }} required />
        <button type="submit">Connect</button>
      </form>
      <p className="muted">New merchant? <Link href="/register">Register</Link></p>
    </div>
  )
}
