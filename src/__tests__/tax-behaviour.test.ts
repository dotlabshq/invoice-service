/**
 * VERIFY ONLY (tallyroll request 2026-11-21, item 5): what happens to VAT on an invoice that billing raises for a
 * subscription. This pins the behaviour as it is today; it does not say it is right. Nothing about tax changes in 1.2.0
 * (the tax-lines request, 2026-11-20, needs its own decision).
 *
 * What billing does at a period close (billing-service `closePeriods` → `routes/billing.ts` `invoicer`): it rates the period
 * as `plan.base_amount_cents + Σ(usage × charge)`, builds lines `{ description, quantity, unitPriceCents }` (one for the base
 * fee, one per metered charge) and calls invoice-service with `@baseworks/invoice`: `create({ customer_id, currency, lines })`
 * then `finalize(id, { due_at? })`. A plan has no tax field (billing's plan type, its events and the catalog's product type carry
 * none), and neither does the call. This test drives invoice-service with exactly that call.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createInvoiceClient } from '@baseworks/invoice'
import { bootTestFoldBase, fakeOrgService, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: () => void

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => restore())

/** The client billing builds, talking to this app instead of a network. */
const billing = () => createInvoiceClient({
  base_url: 'http://invoice.test/api', token: makeToken('u-billing'), org_id: orgId,
  fetch: ((url: string, init?: RequestInit) => app.app.fetch(new Request(url, init))) as typeof fetch,
})

describe('a subscription invoice, as billing raises it', () => {
  it('a 100 USD plan is invoiced as 100.00 in total, with no tax: VAT is neither added nor taken out of it', async () => {
    // plan: base_amount_cents 10000, currency USD, no usage → one line, as billing's close builds it (camelCase, as it sends today)
    const draft = await billing().create({ customerId: 'cus_1', currency: 'USD', lines: [{ description: 'pro base fee', quantity: 1, unitPriceCents: 10000 }] })
    const fin = await billing().finalize(draft.id, { dueAt: Date.now() + 30 * 86_400_000 })
    expect(fin).toMatchObject({ currency: 'USD', status: 'finalized', subtotal_cents: 10000, tax_cents: 0, total_cents: 10000, balance_cents: 10000, payment_status: 'unpaid' })
    expect(fin.lines).toHaveLength(1)
    expect(fin.lines[0]).not.toHaveProperty('tax_cents')
    expect(fin.lines[0]).not.toHaveProperty('tax_rate')
    // the customer owes exactly the plan price: whatever VAT is in it (if any) is not shown, so it is "inclusive" only in the
    // sense that nothing is added; there is no VAT figure for a tax system to read
  })

  it('base fee and metered usage add up to the invoice total, and still carry no tax', async () => {
    const draft = await billing().create({
      customerId: 'cus_1', currency: 'USD',
      lines: [
        { description: 'pro base fee', quantity: 1, unitPriceCents: 10000 },
        { description: 'api_calls (1250.5 sum)', quantity: 1250.5, unitPriceCents: 2 }, // billing's rated usage line: quantity × the charge's unit amount
      ],
    })
    expect(draft).toMatchObject({ subtotal_cents: 10000 + Math.round(1250.5 * 2), tax_cents: 0, total_cents: 10000 + Math.round(1250.5 * 2) })
    expect(draft.total_cents).toBe(draft.subtotal_cents)
  })

  it('tax cannot be put on a local invoice at all today: a tax figure in the body is ignored', async () => {
    const res = await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'USD', lines: [{ description: 'x', quantity: 1, unit_price_cents: 10000 }], tax_cents: 2000, tax_rate: 20 })
    expect(res.status).toBe(201)
    expect((await res.json() as { invoice: Record<string, unknown> }).invoice).toMatchObject({ subtotal_cents: 10000, tax_cents: 0, total_cents: 10000 })
  })

  it('a subscription the provider collects is different: its mirror carries the provider\'s tax, total = subtotal + tax', async () => {
    const m = await app.put('/api/invoices/mirror', {
      source: 'stripe', external_ref: { system: 'stripe', id: 'in_tax' }, customer_id: 'cus_1', currency: 'USD',
      lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 900, amount_cents: 900 }], subtotal_cents: 900, tax_cents: 180, total_cents: 1080, status: 'finalized', document_date: '2026-01-05', provider_updated_at: 1,
    })
    expect((await m.json() as { invoice: Record<string, unknown> }).invoice).toMatchObject({ subtotal_cents: 900, tax_cents: 180, total_cents: 1080 })
  })
})
