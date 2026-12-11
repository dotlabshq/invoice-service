/**
 * Workspace ADR 0013 D6 (invoice 2.2.0): a service calling as itself may do an
 * action only where `INVOICE_ACTIONS[action].services` names it, decided here
 * from the constant, with no question to org-service. 2.2.0 is stage 1: a call
 * the list does not name is allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { INVOICE_ACTIONS } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
let warn: MockInstance
const saved = { enforce: process.env['ENFORCE_SERVICE_ACTIONS'], callers: process.env['SERVICE_CALLERS'] }

const DAY = addDays(todayUtc(), -10)
const NEW = { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'Postgres', quantity: 1, unit_price_cents: 5000 }] }
const MIRROR = (id: string) => ({
  source: 'stripe', external_ref: { system: 'stripe', id }, customer_id: 'cus_1', currency: 'USD',
  lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 990, amount_cents: 990 }],
  subtotal_cents: 990, tax_cents: 0, total_cents: 990, status: 'paid', document_date: '2026-01-05', paid_date: '2026-01-06', provider_updated_at: 100,
})
const as = (sub: string) => ({ token: makeServiceToken(sub) })
const json = async (res: Response) => (await res.json()) as J
const notListed = () => warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)
const stored = async () => ((await json(await app.get('/api/invoices', { token: makeToken('u-1') }))).invoices as unknown[]).length
/** A finalized invoice of 5000, made by the owner. */
async function issued(): Promise<string> {
  const id = (await json(await app.post('/api/invoices', NEW, { token: makeToken('u-1') }))).invoice.id as string
  expect((await app.post(`/api/invoices/${id}/finalize`, { document_date: DAY }, { token: makeToken('u-1') })).status).toBe(200)
  return id
}

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  delete process.env['ENFORCE_SERVICE_ACTIONS']; delete process.env['SERVICE_CALLERS']
  orgId = newOrgId(); app = await makeTestApp(fb, orgId)
  restore = fakeOrgService({ [orgId]: 'owner' })
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  restore(); warn.mockRestore()
  for (const [k, v] of [['ENFORCE_SERVICE_ACTIONS', saved.enforce], ['SERVICE_CALLERS', saved.callers]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v
  }
})

describe('the manifest names who may call each action as themselves', () => {
  it('stripe reads, mirrors and records payments and refunds; `product` (never a product\'s name) reads, drafts and finalizes', () => {
    expect(Object.fromEntries(Object.entries(INVOICE_ACTIONS).map(([a, s]) => [a, (s as { services?: readonly string[] }).services]))).toEqual({
      'invoice.read': ['stripe', 'product'],
      'invoice.write': ['product'],
      'invoice.finalize': ['product'],
      'invoice.record_payment': ['stripe'],
      'invoice.refund_record': ['stripe'],
      'invoice.void': undefined,
      'invoice.mirror': ['stripe'],
      'invoice.fiscal_update': undefined,
      'invoice.configure': undefined,
    })
  })
})

describe('stage 1 (no ENFORCE_SERVICE_ACTIONS): allowed, and a call not listed is logged', () => {
  it('listed callers are not logged; org-service is not asked about any service', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    // driptab (through billing, with its own token) drafts and finalizes; stripe pays it and mirrors its own
    const made = await app.post('/api/invoices', NEW, as('driptab'))
    expect(made.status).toBe(201)
    const id = (await json(made)).invoice.id as string
    expect((await app.post(`/api/invoices/${id}/finalize`, { document_date: DAY }, as('driptab'))).status).toBe(200)
    expect((await app.get('/api/invoices', as('driptab'))).status).toBe(200)
    expect((await app.get(`/api/invoices/${id}`, as('stripe'))).status).toBe(200)
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 5000, payment_id: 'pay_1', document_date: DAY }, as('stripe'))).status).toBe(200)
    expect((await app.put(`/api/invoices/${id}/payments/pay_1/refunds/stripe:re_1`, { amount_cents: 100, status: 'succeeded', document_date: DAY }, as('stripe'))).status).toBe(200)
    expect((await app.put('/api/invoices/mirror', MIRROR('in_1'), as('stripe-service'))).status).toBeLessThan(300)
    expect(notListed()).toEqual([])
    expect(restore.calls.permissions).toBe(0)
  })

  it('a caller the manifest does not name is still allowed, with one structured line naming it', async () => {
    const res = await app.post('/api/invoices', NEW, as('billing'))
    expect(res.status).toBe(201)
    expect(notListed()).toEqual([{ level: 'warn', event: 'service_call_not_listed', service: 'invoice', caller: 'billing', action: 'invoice.write', route: 'POST /api/invoices', org_id: orgId, enforced: false }])
    // stripe may read and record, not void
    const id = await issued()
    expect((await app.post(`/api/invoices/${id}/void`, { reason: 'x' }, as('stripe'))).status).toBe(200)
    expect(notListed()[1]).toMatchObject({ caller: 'stripe', action: 'invoice.void' })
  })

  it('a product the realm has not mapped to `product` is logged even for a read (and still allowed)', async () => {
    expect((await app.get('/api/invoices', as('driptab'))).status).toBe(200)
    expect(notListed()).toEqual([expect.objectContaining({ caller: 'driptab', action: 'invoice.read', enforced: false })])
  })

  it('people are untouched: asked of org-service as before, never logged', async () => {
    expect((await app.get('/api/invoices', { token: makeToken('u-1') })).status).toBe(200)
    expect(restore.calls.permissions).toBe(1)
    expect(notListed()).toEqual([])
  })
})

describe('ENFORCE_SERVICE_ACTIONS=1: a call not listed is 403 service_not_allowed, and nothing is written', () => {
  beforeEach(() => { process.env['ENFORCE_SERVICE_ACTIONS'] = '1' })

  it('a mapped product drafts and reads, and is refused a payment, a refund, a mirror and a void; billing is refused a draft', async () => {
    process.env['SERVICE_CALLERS'] = 'product:driptab'
    expect((await app.get('/api/invoices', as('driptab'))).status).toBe(200)
    const refused = await app.post('/api/invoices', NEW, as('billing'))
    expect(refused.status).toBe(403)
    expect(await refused.json()).toEqual({ error: 'forbidden', reason: 'service_not_allowed', permission: 'invoice.write', message: 'This service may not call invoice.write as itself' })
    expect(await stored()).toBe(0)
    const id = await issued()
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 5000, payment_id: 'pay_1', document_date: DAY }, as('driptab'))).status).toBe(403)
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 5000, payment_id: 'pay_1', document_date: DAY }, as('stripe'))).status).toBe(200)
    expect((await app.put(`/api/invoices/${id}/payments/pay_1/refunds/stripe:re_1`, { amount_cents: 100, status: 'succeeded', document_date: DAY }, as('driptab'))).status).toBe(403)
    expect((await app.put('/api/invoices/mirror', MIRROR('in_2'), as('driptab'))).status).toBe(403)
    expect((await app.post(`/api/invoices/${id}/void`, { reason: 'x' }, as('stripe'))).status).toBe(403)
    expect((await app.put('/api/settings/numbering', { prefix: 'X-' }, as('stripe'))).status).toBe(403)
    expect(notListed().map((l) => [l['caller'], l['action'], l['enforced']])).toEqual([
      ['billing', 'invoice.write', true], ['driptab', 'invoice.record_payment', true], ['driptab', 'invoice.refund_record', true],
      ['driptab', 'invoice.mirror', true], ['stripe', 'invoice.void', true], ['stripe', 'invoice.configure', true],
    ])
    // what org-service was asked was about the owner (stored(), issued()); never about a service
    expect(restore.calls.permissions).toBe(3)
  })

  it('`product` matches only what the realm maps to it: not driptab unmapped, not a client called product or product-service', async () => {
    for (const sub of ['driptab', 'product', 'product-service']) expect((await app.get('/api/invoices', as(sub))).status, sub).toBe(403)
    process.env['SERVICE_CALLERS'] = 'product:driptab,product:tallyroll-api'
    for (const sub of ['driptab', 'tallyroll-api']) expect((await app.get('/api/invoices', as(sub))).status, sub).toBe(200)
    for (const sub of ['product', 'product-service', 'quillpath-api']) expect((await app.get('/api/invoices', as(sub))).status, sub).toBe(403)
  })

  it('a realm whose stripe client has another id names it in SERVICE_CALLERS; `<name>-service` needs no entry', async () => {
    expect((await app.put('/api/invoices/mirror', MIRROR('in_3'), as('stripe-prod'))).status).toBe(403)
    process.env['SERVICE_CALLERS'] = 'stripe:stripe-prod'
    expect((await app.put('/api/invoices/mirror', MIRROR('in_3'), as('stripe-prod'))).status).toBeLessThan(300)
    expect((await app.get('/api/invoices', as('stripe-service'))).status).toBe(200)
    expect((await app.get('/api/invoices', as('stripe-prod-service'))).status).toBe(403)
  })

  it('rules about data stay: a person (owner) may not record a provider\'s refund, whatever the service list says', async () => {
    const id = await issued()
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 5000, payment_id: 'pay_9', document_date: DAY }, as('stripe'))).status).toBe(200)
    const res = await app.put(`/api/invoices/${id}/payments/pay_9/refunds/stripe:re_9`, { amount_cents: 100, status: 'succeeded', document_date: DAY }, { token: makeToken('u-1') })
    expect(res.status).toBe(403)
    expect((await json(res)).error).toBe('provider_refund')
  })
})
