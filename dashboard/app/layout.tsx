import type { Metadata } from 'next'
import Link from 'next/link'
import { apiKey } from '@/lib/api'
import { disconnect } from './actions'
import './globals.css'

export const metadata: Metadata = { title: 'Payment Orchestrator', description: 'Merchant dashboard' }

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const connected = Boolean(await apiKey())
  return (
    <html lang="en">
      <body>
        <header>
          <span className="brand">Payment Orchestrator</span>
          <nav>
            {connected && (
              <>
                <Link href="/payments">Payments</Link>
                <Link href="/deliveries">Webhook deliveries</Link>
                <Link href="/settings">Settings</Link>
              </>
            )}
          </nav>
          {connected && (
            <form action={disconnect}>
              <button className="secondary" type="submit">Disconnect</button>
            </form>
          )}
        </header>
        <main>{children}</main>
      </body>
    </html>
  )
}
