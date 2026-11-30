import 'dotenv/config'
import { createRequire } from 'node:module'

// Same workaround the app processes load via .npmrc: resolve *.neon.tech over IPv4 only,
// otherwise bursts of new connections time out on this machine.
createRequire(import.meta.url)('../scripts/prisma-dns.cjs')
