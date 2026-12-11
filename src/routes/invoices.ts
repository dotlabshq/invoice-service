import { pageOf, pageQuery } from '../lib/paging.js'
import { Hono } from 'hono'
import { zValidator } from '@hono/zod-validator'
import { z } from 'zod'
import { createCustomersClient, CustomersError } from '@baseworks/customers'
import { FISCAL_STATUSES, INVOICE_SOURCES } from '@baseworks/invoice/events'
import { INVOICE_REFUND_STATUSES, PAYMENT_STATUSES, REFUND_STATUSES } from '@baseworks/invoice'
import { documentDate } from '@baseworks/core'
import { documentDateFromMs, parseDocumentDate } from '@baseworks/core/document-date'
import { requireOrg } from '@baseworks/org/hono'
import { auditOf, requireAuth } from '../lib/auth.js'
import { permit, type OrgAccess } from '../lib/org.js'
import { alwaysReady, type Readiness } from '../lib/ready.js'
import { StoreError, type Store } from '../store.js'

const LineSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive(),
  unit_price_cents: z.number().int().min(0),
  product_id: z.string().optional(),
})

// snake_case keys, at most 50, a string (500 chars at most), number, boolean or null each: checked again by the store.
const MetadataSchema = z.record(z.union([z.string().max(500), z.number(), z.boolean(), z.null()]))

const CreateSchema = z.object({
  customer_id: z.string().min(1), // a customer ref (id / short_id / external_id)
  currency: z.string().length(3),
  lines: z.array(LineSchema).min(1),
  metadata: MetadataSchema.optional(),
  external_number: z.string().min(1).max(64).optional(),
})

const UpdateSchema = z.object({
  customer_id: z.string().min(1).optional(),
  lines: z.array(LineSchema).min(1).optional(),
  metadata: MetadataSchema.optional(),
  external_number: z.string().min(1).max(64).nullable().optional(),
}).refine((d) => d.customer_id !== undefined || d.lines !== undefined || d.metadata !== undefined || d.external_number !== undefined, { message: 'Provide customer_id, lines, metadata and/or external_number' })

// A day that is not the document date (`due_date` may be in the future). Core says what a day is.
const day = () => z.string().refine((v) => { try { parseDocumentDate(v); return true } catch { return false } }, { message: 'not a calendar day YYYY-MM-DD' })

// `issued_at` / `due_at` (epoch millis) are the names before 2.0, accepted for this release.
const FinalizeSchema = z.object({
  document_date: documentDate(z),
  due_date: day().optional(),
  issued_at: z.number().int().optional(),
  due_at: z.number().int().optional(),
  external_number: z.string().min(1).max(64).optional(),
})
const ExternalNumberSchema = z.object({ external_number: z.string().min(1).max(64), from_invoice_id: z.string().min(1).optional() })
const NumberingSchema = z.object({ prefix: z.string(), digits: z.number().int(), yearly: z.boolean(), next: z.number().int().optional(), year: z.number().int().optional(), time_zone: z.unknown().optional() /* before 2.0: accepted, ignored */ })
const PaymentSchema = z.object({ amount_cents: z.number().int().positive(), method: z.string().optional(), reference: z.string().optional(), payment_id: z.string().min(1).max(200).optional(), document_date: documentDate(z) })
const RefundSchema = z.object({ amount_cents: z.number().int().positive(), status: z.enum(REFUND_STATUSES), document_date: documentDate(z) })
const VoidSchema = z.object({ reason: z.string().optional(), void_date: documentDate(z) })

const ExternalRefSchema = z.object({
  system: z.string().min(1).max(60),
  id: z.string().min(1).max(200),
  number: z.string().max(200).optional(),
  url: z.string().max(2000).optional(),
  pdf_url: z.string().max(2000).optional(),
  account_id: z.string().max(200).optional(),
  livemode: z.boolean().optional(),
})
// The provider's whole document. `source` is checked apart: 'local' is a 422, not a validation error.
const MirrorSchema = z.object({
  source: z.string(),
  external_ref: ExternalRefSchema,
  customer_id: z.string().min(1),
  currency: z.string().length(3),
  lines: z.array(z.object({
    description: z.string(), quantity: z.number(), unit_price_cents: z.number().int(), amount_cents: z.number().int(), product_id: z.string().optional(),
  })),
  subtotal_cents: z.number().int(),
  tax_cents: z.number().int(),
  total_cents: z.number().int(),
  status: z.enum(['finalized', 'paid', 'void']),
  document_date: documentDate(z),
  due_date: day().optional(),
  paid_date: day().optional(),
  void_date: day().optional(),
  // the names before 2.0 (epoch millis), accepted for this release
  issued_at: z.number().int().optional(),
  due_at: z.number().int().optional(),
  paid_at: z.number().int().optional(),
  voided_at: z.number().int().optional(),
  provider_updated_at: z.number().int(),
  metadata: MetadataSchema.optional(),
})
const FiscalSchema = z.object({
  status: z.enum(FISCAL_STATUSES),
  system: z.string().max(100).optional(),
  external_id: z.string().max(200).optional(),
  message: z.string().max(1000).optional(),
})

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

/**
 * The date inputs of before 2.0 (epoch millis), turned into days: the UTC day of the instant; 0 meant none. The old name
 * and the new one are never accepted together.
 */
function days<T extends object>(input: T, names: Record<string, string>): T {
  const out = { ...input } as Record<string, unknown>
  for (const [old, now] of Object.entries(names)) {
    const ms = out[old] as number | undefined
    delete out[old]
    if (ms === undefined) continue
    if (out[now] !== undefined) throw new StoreError(400, 'bad_request', `Send ${now} or ${old} (deprecated), not both`)
    if (ms !== 0) out[now] = documentDateFromMs(ms)
  }
  return out as T
}
const OLD_FINALIZE = { issued_at: 'document_date', due_at: 'due_date' }
const OLD_MIRROR = { ...OLD_FINALIZE, paid_at: 'paid_date', voided_at: 'void_date' }

/** The list window, as asked: the store refuses what is not a day, and `from` after `to`. */
const rangeOf = (query: (name: string) => string | undefined) => {
  const from = query('from')
  const to = query('to')
  return { ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) }
}

function fail(err: unknown): never {
  // a refusal (a store's, or core's about a date) keeps its status and code
  if (err instanceof StoreError || typeof (err as { status?: unknown }).status === 'number') throw err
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
export function invoicesRouter(store: Store, orgBaseUrl: string, org: OrgAccess, customersBaseUrl: string, ready: Readiness = alwaysReady('invoice-service')) {
  const app = new Hono()
  // Every route here reads or writes foldbase: until the projections are registered, 503 not_ready (never a 500).
  app.use('*', ready.gate())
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
    const { limit, offset } = pageQuery((n) => c.req.query(n), 50, 500)
    const status = c.req.query('status')
    // Filters combine with AND. A value that names nothing is a 400, not an empty list.
    const bad = (name: string, allowed: readonly string[]) => c.json({ error: `invalid_${name}`, message: `${name} is one of ${allowed.join(', ')}` }, 400)
    const ps = c.req.query('payment_status')
    const payment_status = ps ? ps.split(',').map((x) => x.trim()).filter(Boolean) : []
    if (payment_status.some((p) => !(PAYMENT_STATUSES as readonly string[]).includes(p))) return bad('payment_status', PAYMENT_STATUSES)
    const rs = c.req.query('refund_status')
    const refund_status = rs ? rs.split(',').map((x) => x.trim()).filter(Boolean) : []
    if (refund_status.some((p) => !(INVOICE_REFUND_STATUSES as readonly string[]).includes(p))) return bad('refund_status', INVOICE_REFUND_STATUSES)
    const overdue = c.req.query('overdue')
    if (overdue !== undefined && overdue !== 'true' && overdue !== 'false') return c.json({ error: 'invalid_overdue', message: 'overdue is true or false' }, 400)
    const source = c.req.query('source')
    if (source && !(INVOICE_SOURCES as readonly string[]).includes(source)) return bad('source', INVOICE_SOURCES)
    const fiscal = c.req.query('fiscal_status')
    if (fiscal && !(FISCAL_STATUSES as readonly string[]).includes(fiscal)) return bad('fiscal_status', FISCAL_STATUSES)
    const customer_id = c.req.query('customer_id')
    const external_number = c.req.query('external_number')
    const page = pageOf(
      await store.listInvoices(orgOf(c), {
        limit: limit + 1, offset,
        ...rangeOf((n) => c.req.query(n)),
        ...(status ? { status } : {}),
        ...(payment_status.length ? { payment_status: payment_status as never } : {}),
        ...(refund_status.length ? { refund_status: refund_status as never } : {}),
        ...(overdue === 'true' ? { overdue: true } : {}),
        ...(source ? { source: source as never } : {}),
        ...(fiscal ? { fiscal_status: fiscal as never } : {}),
        ...(customer_id ? { customer_id } : {}),
        ...(external_number ? { external_number } : {}),
      }),
      limit, offset,
    )
    return c.json({ invoices: page.rows, next_offset: page.next_offset })
  })

  // The organization's numbering series (1.2.0): `{ prefix, digits, yearly, next }`, null while it has none and numbers
  // 1, 2, 3. Changing it never renumbers anything finalized.
  app.get('/settings/numbering', permit(org, 'invoice.read'), async (c) => c.json({ numbering: await store.getNumbering(orgOf(c)) }))
  app.put('/settings/numbering', permit(org, 'invoice.configure'), zValidator('json', NumberingSchema), async (c) => {
    const { time_zone: _ignored, ...input } = c.req.valid('json')
    return c.json({ numbering: await store.setNumbering(orgOf(c), input, auditOf(c, { org_id: orgOf(c) })).catch(fail) })
  })
  app.delete('/settings/numbering', permit(org, 'invoice.configure'), async (c) => {
    await store.clearNumbering(orgOf(c), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ numbering: null })
  })

  // The transaction ledger (all org money movements). Registered before the
  // /:ref route so `transactions` isn't captured as an invoice ref.
  app.get('/transactions', permit(org, 'invoice.read'), async (c) => {
    const { limit, offset } = pageQuery((n) => c.req.query(n), 100, 1000)
    const page = pageOf(await store.listTransactions(orgOf(c), { ...rangeOf((n) => c.req.query(n)), limit: limit + 1, offset }), limit, offset)
    return c.json({ transactions: page.rows, next_offset: page.next_offset })
  })

  app.get('/invoices/:ref', permit(org, 'invoice.read'), async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'), { payments: true })
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    return c.json({ invoice })
  })

  // Transactions for one invoice.
  app.get('/invoices/:ref/payments', permit(org, 'invoice.read'), async (c) => {
    const invoice = await store.getInvoice(orgOf(c), c.req.param('ref'))
    if (!invoice) return c.json({ error: 'not_found', message: 'Invoice not found' }, 404)
    const { limit, offset } = pageQuery((n) => c.req.query(n), 100, 1000)
    const page = pageOf(await store.listTransactions(orgOf(c), { ...rangeOf((n) => c.req.query(n)), invoice_id: invoice.id, limit: limit + 1, offset }), limit, offset)
    return c.json({ transactions: page.rows, next_offset: page.next_offset })
  })

  // The provider's document, whole: creates the invoice or replaces it (workspace: one record per invoice, whatever its source).
  // Registered before the `/:ref` routes. For services such as stripe-service and for a person's hand-entered documents.
  app.put('/invoices/mirror', permit(org, 'invoice.mirror'), zValidator('json', MirrorSchema), async (c) => {
    const input = days(c.req.valid('json'), OLD_MIRROR)
    if (input.source === 'local') return c.json({ error: 'invalid_source', message: 'A mirror is a document from elsewhere: source is stripe or manual' }, 422)
    if (input.source !== 'stripe' && input.source !== 'manual') return c.json({ error: 'invalid_source', message: 'source is stripe or manual' }, 422)
    const { document_date } = input
    if (document_date === undefined) return c.json({ error: 'bad_request', message: 'document_date is required' }, 400)
    const customer = await resolveCustomer(c.get('realm_token'), orgOf(c), input.customer_id).catch(fail)
    const out = await store.mirrorInvoice(orgOf(c), { ...input, document_date, source: input.source, customer_id: customer.id, customer_name: customer.name }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json(out)
  })

  app.post('/invoices', permit(org, 'invoice.write'), body(CreateSchema), async (c) => {
    const input = c.req.valid('json')
    const customer = await resolveCustomer(c.get('realm_token'), orgOf(c), input.customer_id).catch(fail)
    const invoice = await store.createInvoice(orgOf(c), { ...input, customer_id: customer.id, customer_name: customer.name }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice }, 201)
  })

  app.patch('/invoices/:ref', permit(org, 'invoice.write'), body(UpdateSchema), async (c) => {
    const input = c.req.valid('json')
    const patch: Parameters<Store['updateInvoice']>[2] = { ...(input.lines ? { lines: input.lines } : {}), ...(input.metadata ? { metadata: input.metadata } : {}), ...(input.external_number !== undefined ? { external_number: input.external_number } : {}) }
    if (input.customer_id !== undefined) {
      const customer = await resolveCustomer(c.get('realm_token'), orgOf(c), input.customer_id).catch(fail)
      patch.customer_id = customer.id
      patch.customer_name = customer.name
    }
    const invoice = await store.updateInvoice(orgOf(c), c.req.param('ref'), patch, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/finalize', permit(org, 'invoice.finalize'), body(FinalizeSchema), async (c) => {
    const invoice = await store.finalizeInvoice(orgOf(c), c.req.param('ref'), days(c.req.valid('json'), OLD_FINALIZE), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/payments', permit(org, 'invoice.record_payment'), body(PaymentSchema), async (c) => {
    const invoice = await store.recordPayment(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  // 2.1. A refund of one payment of the invoice (its `payment_id` as GET lists it), or a change of it: an upsert keyed by
  // `refund_id`, the same rule as pay-service's. A refund id with a provider prefix (`stripe:re_…`, anything that is not
  // `manual:`) is a provider's refund: only a service may create or change it (403 `provider_refund`), as only a service
  // may say what a provider did. A person (an admin: `invoice.refund_record`) records `manual:` refunds, never on a mirror
  // and never on a payment a provider recorded (both the store's to refuse). A service passes `permit` when the manifest
  // names it for `invoice.refund_record` (stripe; ADR 0013 D6), as on the payment route.
  app.put('/invoices/:ref/payments/:payment_id/refunds/:refund_id', permit(org, 'invoice.refund_record'), zValidator('json', RefundSchema), async (c) => {
    const refund_id = c.req.param('refund_id')
    const isService = (c.get('principal') as { kind?: string } | undefined)?.kind === 'service'
    if (!isService && !refund_id.startsWith('manual:')) {
      return c.json({ error: 'provider_refund', message: 'Only a service may record a provider\'s refund; a person records `manual:` refunds' }, 403)
    }
    const invoice = await store.recordRefund(orgOf(c), c.req.param('ref'), c.req.param('payment_id'), refund_id, { ...c.req.valid('json'), caller: isService ? 'service' : 'person' }, auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  // Where the invoice stands with a tax system. This service sends nothing to any: it records what a caller with
  // `invoice.fiscal_update` (the accounting product's e-invoicing extension) says.
  app.put('/invoices/:ref/fiscal', permit(org, 'invoice.fiscal_update'), zValidator('json', FiscalSchema), async (c) => {
    const invoice = await store.setFiscal(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  // The number another system gave an invoice already issued: set or changed here, taken off with DELETE. Fiscal
  // identity: it takes the fiscal permission, and editing an issued invoice stays closed.
  app.put('/invoices/:ref/external-number', permit(org, 'invoice.fiscal_update'), zValidator('json', ExternalNumberSchema), async (c) => {
    const invoice = await store.setExternalNumber(orgOf(c), c.req.param('ref'), c.req.valid('json').external_number, auditOf(c, { org_id: orgOf(c) }), c.req.valid('json').from_invoice_id ? { from_invoice_id: c.req.valid('json').from_invoice_id as string } : {}).catch(fail)
    return c.json({ invoice })
  })

  app.delete('/invoices/:ref/external-number', permit(org, 'invoice.fiscal_update'), async (c) => {
    const invoice = await store.clearExternalNumber(orgOf(c), c.req.param('ref'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  app.post('/invoices/:ref/void', permit(org, 'invoice.void'), body(VoidSchema), async (c) => {
    const invoice = await store.voidInvoice(orgOf(c), c.req.param('ref'), c.req.valid('json'), auditOf(c, { org_id: orgOf(c) })).catch(fail)
    return c.json({ invoice })
  })

  return app
}
