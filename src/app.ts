import { Hono, type Context } from 'hono'
import { readFileSync } from 'node:fs'
import { serviceManifest } from '@baseworks/core/service'
import type { FoldBase } from '@baseworks/foldbase'
import { PROJECTIONS, POLICIES } from '@baseworks/invoice/projections'
import { invoicesRouter } from './routes/invoices.js'
import { alwaysReady, type Readiness } from './lib/ready.js'
import { orgAccess, type OrgAccess } from './lib/org.js'
import { StoreError, createStore } from './store.js'

// Read once: the release is a build-time fact, and re-reading it per request
// would turn a manifest fetch into disk I/O.
const VERSION = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as
      { version?: string }).version ?? '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

/** Register read models + policies on boot (idempotent, like migrations). */
export async function registerDefinitions(fb: FoldBase): Promise<void> {
  for (const p of PROJECTIONS) await fb.putProjection(p.def)
  for (const p of POLICIES) await fb.putPolicy(p)
}

/** A store's refusal becomes its own status and code; anything else is a 500 that says nothing. */
const onError = (err: Error, c: Context) => {
  if (err instanceof StoreError) {
    const source = (err as { source?: string }).source // a refusal of a mirror names where the document is from
    return c.json({ error: err.code, message: err.message, ...(source ? { source } : {}), ...err.details }, err.status as never)
  }
  const status = (err as { status?: number }).status
  if (typeof status === 'number' && status >= 400 && status < 600) {
    return c.json({ error: (err as { code?: string }).code ?? 'error', message: err.message }, status as never)
  }
  console.error(err)
  return c.json({ error: 'internal', message: 'Internal server error' }, 500)
}

/**
 * Build the invoice-service Hono app. `orgBaseUrl` is org-service (the PDP): the app verifies org membership there
 * before touching any invoice and asks it what the caller may do (`opts.org`, built from the same address unless a
 * test hands one in). `customersBaseUrl` is customers-service (invoices reference a customer, resolved + validated
 * on create/update).
 */
export function createApp(fb: FoldBase, orgBaseUrl: string, customersBaseUrl: string, opts: { org?: OrgAccess; claim_lease_ms?: number; ready?: Readiness } = {}): Hono {
  const store = createStore(fb, opts.claim_lease_ms === undefined ? {} : { claim_lease_ms: opts.claim_lease_ms })
  const org = opts.org ?? orgAccess(orgBaseUrl)
  // Without one, the caller registered the projections before building the app.
  const ready = opts.ready ?? alwaysReady('invoice-service')
  const app = new Hono()

  // Liveness: 200 while the process runs, and whether it is ready yet. Readiness: /readyz, 503 until ready.
  app.get('/healthz', (c) => c.json({ ok: true, service: 'invoice-service', ready: ready.ready }))
  app.get('/readyz', (c) => ready.readyz(c))

  // The mounts (workspace ADR 0003):
  //
  //   /api   the API: what a gateway publishes at `/v1/invoice`, replacing the
  //          prefix. Discovery and the contract are part of it.
  //   /      not published: `/healthz`.
  //
  // `/ui` (pages) and `/_` (internal routes) are the other two; this service
  // has neither yet, so neither is mounted.

  // What this service is and what contract it speaks (ADR-042 §8). There is no
  // registry: a client asks each known base for this, and whatever does not
  // answer is not installed. Unauthenticated — it holds no secrets.
  const manifest = (c: Context) =>
    c.json(
      serviceManifest({
        name: 'invoice',
        version: VERSION,
        // Moves only when the HTTP surface breaks callers, not every release. 2.0: answers renamed their date fields.
        api_version: '2.0',
        openapi_url: '/openapi.yaml',
        capabilities: ['invoices', 'numbering', 'payments', 'transactions', 'org-scoped', 'permissions', 'mirror', 'external-refs', 'payment-status', 'fiscal-state', 'set-external-number', 'clear-external-number', 'document-dates', 'refunds'],
      }),
    )

  // The contract itself, served from the repo file so document and code ship
  // together and cannot drift apart between releases.
  const contract = (c: Context) => {
    try {
      const spec = readFileSync(new URL('../openapi.yaml', import.meta.url), 'utf8')
      return c.body(spec, 200, { 'content-type': 'application/yaml; charset=utf-8' })
    } catch {
      return c.json({ error: 'spec not bundled with this build' }, 404)
    }
  }

  const router = invoicesRouter(store, orgBaseUrl, org, customersBaseUrl, ready)

  const api = new Hono()
  api.get('/.well-known/service', manifest)
  api.get('/openapi.yaml', contract)
  api.route('/', router)
  api.onError(onError)
  app.route('/api', api)

  // ── Until every direct caller names `/api` ──────────────────────────────
  // The API used to be mounted at the root, and before that under `/v1`. Both
  // stay for now: services given this service's bare address (stripe-service,
  // billing-service, through the published @baseworks/invoice client), and a
  // gateway that still strips `/v1/invoice` without adding `/api`, land here.
  // The same gates travel with the routes.
  app.get('/.well-known/service', manifest)
  app.get('/openapi.yaml', contract)
  app.route('/', router)
  app.route('/v1', router)

  app.onError(onError)

  return app
}
