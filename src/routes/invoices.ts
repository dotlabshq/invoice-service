import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { requireOrg } from '@baseworks/org/hono'
import { auditOf, requireAuth } from '../lib/auth.js'
import { permit, type OrgAccess } from '../lib/org.js'
import { StoreError, type Store } from '../store.js'

const LineSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive(),
  unit_price_cents: z.number().int().min(0),
  product_id: z.string().optional(),
})

const CreateSchema = z.object({
  customer_id: z.string().min(1), // a customer ref (id / short_id / external_id)
  currency: z.string().length(3),
  lines: z.array(LineSchema).min(1),
})

const UpdateSchema = z.object({
  customer_id: z.string().min(1).optional(),
  lines: z.array(LineSchema).min(1).optional(),
}).refine((d) => d.customer_id !== undefined || d.lines !== undefined, { message: 'Provide customer_id and/or lines' })

const FinalizeSchema = z.object({ issued_at: z.number().int().optional(), due_at: z.number().int().optional() })
const PaymentSchema = z.object({ amount_cents: z.number().int().positive(), method: z.string().optional(), reference: z.string().optional() })
const VoidSchema = z.object({ reason: z.string().optional() })

/**
 * The wire is snake_case (ADR-0003). Until 0.3.0 this service spoke camelCase, and callers that still do
 * (billing-service and stripe-service, through an older client) are read the way they meant: the old names
 * of every field a body can carry are renamed on the way in. Answers are snake_case only. To be removed once
 * no caller sends them.
 */
const OLD_NAMES: Record<string, string> = {
  customerId: 'customer_id', issuedAt: 'issued_at', dueAt: 'due_at', amountCents: 'amount_cents',
  unitPriceCents: 'unit_price_cents', productId: 'product_id',
}
function renamed(body: unknown): unknown {
  if (Array.isArray(body)) return body.map(renamed)
  if (!body || typeof body !== 'object') return body
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
    const key = OLD_NAMES[k] ?? k
    if (key in out && key !== k) continue // the new name wins when both are sent
    out[key] = k === 'lines' ? renamed(v) : v
  }
  return out
}
const body = <T extends z.ZodTypeAny>(schema: T) => zValidator('json', z.preprocess(renamed, schema) as unknown as T)

function fail(err: unknown): never {
  if (err instanceof StoreError) throw err
  throw new StoreError(500, 'internal', (err as Error).message)
}

/**
 * invoice-service routes. They are the API: app.ts mounts them under `/api`, and a gateway publishes that at
 * `/v1/invoice` by replacing the prefix (workspace ADR 0003), so the service never encodes where it is published.
 *
 * Every request is:
 *   1. authenticated (`requireAuth`: a session, an API token exchanged at auth-service, an agent, a key, a service),
 *   2. bound to an org by `requireOrg`: `X-Org-Id` resolved through the PDP to the canonical id (the storage
 *      tenant), membership checked, a narrowed token held to its org, then
 *   3. allowed or refused by permission: org-service says which of this service's actions the caller may do
 *      there, and the route names the one it needs. No role is named here.
 *
 * Invoices reference a customer. On create/update the ref is resolved and validated against customers-service,
 * forwarding the REALM token of the request (never the raw `Authorization` header: an API token must not travel
 * past the first service), and its name is snapshotted onto the invoice (an invoice is a point-in-time record).
 */
export function invoicesRouter(store: Store, orgBaseUrl: string, org: OrgAccess, customersBaseUrl: string) {
  const app = new Hono()
  app.use('*', requireAuth)
  app.use('*', requireOrg({ base_url: orgBaseUrl }))

  const orgOf = (c: { get: (k: string) => unknown }) => c.get('org_id') as string

  /** Resolve + validate a customer ref against customers-service; snapshot name. */
  async function resolveCustomer(token: string, org_id: string, ref: string): Promise<{ id: string; name: string }> {
    const customers = createCustomersClient({ base_url: customersBaseUrl, token, org_id })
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

  app.get('/invoices', permit(org, 'invoice.read'), async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '50', 10) || 50, 500)
    const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0
    const status = c.req.query('status')
    return c.json({ invoices: await store.listInvoices(orgOf(c), { limit, offset, ...(status ? { status } : {}) }) })
  })

  // The transaction ledger (all org money movements). Registered before the
  // /:ref route so `transactions` isn't captured as an invoice ref.
  app.get('/transactions', permit(org, 'invoice.read'), async (c) => {
    const limit = Math.min(parseInt(c.req.query('limit') ?? '100', 10) || 100, 1000)
    const offset = parseInt(c.req.query('offset') ?? '0', 10) || 0
    return c.json({ transactions: await store.listTransactions(orgOf(c), { limit, offset }) })
  })

  app.get('/invoices/:ref', permit(org, 'invoice.read'), async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'))
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    return c.json({ invoice })
  })

  // Transactions for one invoice.
  app.get('/invoices/:ref/payments', permit(org, 'invoice.read'), async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'))
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    return c.json({ transactions: await store.listTransactions(orgOf(c), { invoice_id: invoice.id }) })
  })

  app.post('/invoices', permit(org, 'invoice.write'), body(CreateSchema), async (c) => {
    const input = c.req.valid('json')
    const customer = await resolveCustomer(c.get('realm_token'), orgOf(c), input.customer_id).catch(fail)
    const invoice = await store.createInvoice(orgOf(c), { ...input, customer_id: customer.id, customer_name: customer.name }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice }, 201)
  })

  app.patch('/invoices/:ref', permit(org, 'invoice.write'), body(UpdateSchema), async (c) => {
    const input = c.req.valid('json')
    const patch: Parameters<Store['updateInvoice']>[2] = { ...(input.lines ? { lines: input.lines } : {}) }
    if (input.customer_id !== undefined) {
      const customer = await resolveCustomer(c.get('realm_token'), orgOf(c), input.customer_id).catch(fail)
      patch.customer_id = customer.id
      patch.customer_name = customer.name
    }
    const invoice = await store.updateInvoice(orgOf(c), c.req.param('ref'), patch, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/finalize', permit(org, 'invoice.finalize'), body(FinalizeSchema), async (c) => {
    const invoice = await store.finalizeInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/payments', permit(org, 'invoice.record_payment'), body(PaymentSchema), async (c) => {
    const invoice = await store.recordPayment(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/void', permit(org, 'invoice.void'), body(VoidSchema), async (c) => {
    const invoice = await store.voidInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json').reason ?? '', auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  return app
}
