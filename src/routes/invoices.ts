import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { createOrgClient, OrgError } from '@baseworks/org'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { requireAuth } from '../lib/auth.js'
import { StoreError, type Store } from '../store.js'

const LineSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive(),
  unitPriceCents: z.number().int().min(0),
  productId: z.string().optional(),
})

const CreateSchema = z.object({
  customerId: z.string().min(1), // a customer ref (id / short_id / external_id)
  currency: z.string().length(3),
  lines: z.array(LineSchema).min(1),
})

const UpdateSchema = z.object({
  customerId: z.string().min(1).optional(),
  lines: z.array(LineSchema).min(1).optional(),
}).refine((d) => d.customerId !== undefined || d.lines !== undefined, { message: 'Provide customerId and/or lines' })

const FinalizeSchema = z.object({ issuedAt: z.number().int().optional(), dueAt: z.number().int().optional() })
const PaymentSchema = z.object({ amountCents: z.number().int().positive(), method: z.string().optional(), reference: z.string().optional() })
const VoidSchema = z.object({ reason: z.string().optional() })

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/**
 * invoice-service routes. Auth: identity JWT + X-Org-Id, org membership verified
 * via org-service (the PDP). Invoices reference a customer — on create/update the
 * customer ref is resolved + validated against customers-service (forwarding the
 * caller's token) and its name snapshotted onto the invoice (an invoice is a
 * point-in-time record). `orgBaseUrl` / `customersBaseUrl` are injected.
 *
 * Routes live at the service ROOT. A gateway publishes the realm at
 * `/v1/invoice/...` and strips that prefix (ADR-042 §4), so the service never
 * encodes where it happens to be mounted; app.ts also mounts them under `/v1`
 * for callers that predate the gateway.
 */
export function invoicesRouter(store: Store, orgBaseUrl: string, customersBaseUrl: string) {
  const app = new Hono()
  app.use('*', requireAuth)

  app.use('*', async (c, next) => {
    // `X-Org-Id` may carry an id, a slug or a short id (ADR-042 §3), and the org
    // id is also the storage tenant — so the header is resolved before anything
    // is stored against it. Taken verbatim, `acme` and the org's real id would
    // be two separate tenants for one organization, and which one you saw would
    // depend on which client wrote last.
    const orgRef = c.req.header('X-Org-Id')
    if (!orgRef) return c.json({ error: 'org_required', message: 'Missing X-Org-Id — run `use <org>` first' }, 400)
    const bearer = c.req.header('Authorization')!.slice(7)
    // Service tokens (plane-signed, e.g. stripe-service reconciling a webhook) skip
    // the per-user membership check and act on the given org.
    if ((c.get('auth') as { tokenType?: string } | undefined)?.tokenType === 'service') {
      // A service skips the membership check and therefore the resolution
      // above: it must name the org by its id.
      c.set('orgId' as never, orgRef as never); c.set('bearer' as never, bearer as never)
      return next()
    }
    const org = createOrgClient({ baseUrl: orgBaseUrl, token: bearer })
    try {
      const { role, via } = await org.effectiveRole(orgRef)
      if (role === 'none') return c.json({ error: 'forbidden', message: 'Not a member of this org' }, 403)
      c.set('orgId' as never, (via?.scope_id ?? orgRef) as never)
      c.set('bearer' as never, bearer as never)
    } catch (e) {
      if (e instanceof OrgError && e.status === 404) {
        return c.json({ error: 'org_not_found', message: 'Active org does not exist — run `use <org>` with a valid org' }, 404)
      }
      return c.json({ error: 'authz_unavailable', message: (e as Error).message }, 502)
    }
    return next()
  })

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('orgId') as string
  const bearerOf = (c: { get: (k: string) => unknown }) => c.get('bearer') as string
  const actorOf = (c: { get: (k: string) => unknown }) => (c.get('auth') as { userId: string }).userId

  /** Resolve + validate a customer ref against customers-service; snapshot name. */
  async function resolveCustomer(orgId: string, bearer: string, ref: string): Promise<{ id: string; name: string }> {
    const customers = createCustomersClient({ baseUrl: customersBaseUrl, token: bearer, orgId })
    try {
      const customer = await customers.get(ref)
      return { id: customer.id, name: customer.name ?? '' }
    } catch (e) {
      if (e instanceof CustomersError && e.status === 404) {
        throw new StoreError(404, 'customer_not_found', `Customer not found: ${ref}`)
      }
      throw new StoreError(502, 'customers_unavailable', (e as Error).message)
    }
  }

  app.get('/invoices', async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 500)
    const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0
    const status = c.req.query('status')
    return c.json({ invoices: await store.listInvoices(orgOf(c), { limit, offset, ...(status ? { status } : {}) }) })
  })

  // The transaction ledger (all org money movements). Registered before the
  // /:ref route so `transactions` isn't captured as an invoice ref.
  app.get('/transactions', async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1000)
    const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0
    return c.json({ transactions: await store.listTransactions(orgOf(c), { limit, offset }) })
  })

  app.get('/invoices/:ref', async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'))
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    return c.json({ invoice })
  })

  // Transactions for one invoice.
  app.get('/invoices/:ref/payments', async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'))
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    return c.json({ transactions: await store.listTransactions(orgOf(c), { invoiceId: invoice.id }) })
  })

  app.post('/invoices', zValidator('json', CreateSchema), async (c) => {
    const body = c.req.valid('json')
    const customer = await resolveCustomer(orgOf(c), bearerOf(c), body.customerId).catch(fail)
    const invoice = await store.createInvoice(orgOf(c), { ...body, customerId: customer.id, customerName: customer.name }, actorOf(c)).catch(fail)
    return c.json({ invoice }, 201)
  })

  app.patch('/invoices/:ref', zValidator('json', UpdateSchema), async (c) => {
    const body = c.req.valid('json')
    const patch: Parameters<Store['updateInvoice']>[2] = { ...(body.lines ? { lines: body.lines } : {}) }
    if (body.customerId !== undefined) {
      const customer = await resolveCustomer(orgOf(c), bearerOf(c), body.customerId).catch(fail)
      patch.customerId = customer.id
      patch.customerName = customer.name
    }
    const invoice = await store.updateInvoice(orgOf(c), c.req.param('ref'), patch, actorOf(c)).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/finalize', zValidator('json', FinalizeSchema), async (c) => {
    const invoice = await store.finalizeInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json'), actorOf(c)).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/payments', zValidator('json', PaymentSchema), async (c) => {
    const invoice = await store.recordPayment(orgOf(c), c.req.param('ref'), c.req.valid('json'), actorOf(c)).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/void', zValidator('json', VoidSchema), async (c) => {
    const invoice = await store.voidInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json').reason ?? '', actorOf(c)).catch(fail)
    return c.json({ invoice })
  })

  return app
}
