import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { logger } from 'hono/logger'
import { createEnv } from '@baseworks/sdk'
import { createApp, registerDefinitions } from './app.js'

const env = createEnv()

// Shared foldbase (one for the whole plane). Invoices are per-org, so the store
// overrides the tenant per request; the base client only registers projections.
const fb = env.service('foldbase')
await registerDefinitions(fb)

function resolveBase(name: string, gatewayPath: string): string {
  const N = name.toUpperCase()
  const url =
    process.env[`${N}_SERVICE_URL`] ??
    process.env[`${N}_URL`] ??
    (process.env['BASEWORKS_GATEWAY'] ? `${process.env['BASEWORKS_GATEWAY'].replace(/\/$/, '')}${gatewayPath}` : undefined)
  if (!url) throw new Error(`${N}_SERVICE_URL not configured`)
  return url
}

// org-service (PDP / membership) + customers-service (customer resolution).
const orgBaseUrl = resolveBase('org', '/org')
const customersBaseUrl = resolveBase('customers', '/customers')

const root = new Hono()
root.use('*', logger())
root.route('/', createApp(fb, orgBaseUrl, customersBaseUrl))

const port = Number(env.var('PORT') ?? 3000)
serve({ fetch: root.fetch, port }, () => {
  console.log(`invoice-service listening on :${port}  (org: ${orgBaseUrl}, customers: ${customersBaseUrl})`)
})
