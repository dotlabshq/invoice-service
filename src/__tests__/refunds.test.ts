/**
 * invoice-service 2.1.0: an invoice shows that its payment was refunded. A refund is recorded on one payment entry, keyed
 * by `refund_id`; nothing is reversed (`amount_paid_cents`, `balance_cents`, `status`, `payment_status` stay) and the
 * invoice says `refunded_cents` and `refund_status`. The upsert rule is pay-service 1.3.0's.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { refundIdStream, refundTxnId } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
const json = async (res: Response) => (await res.json()) as J
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })) as unknown as Array<{ type: string; streamId: string; actor?: string; payload: J }>
const as = (role: string) => { restore?.(); restore = fakeOrgService({ [orgId]: role }) }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => restore())

const LINES = [{ description: 'Postgres', quantity: 2, unit_price_cents: 5000 }] // 10000
const DAY = addDays(todayUtc(), -10)
const STRIPE = makeServiceToken('stripe-service')
const get = async (id: string) => (await json(await app.get(`/api/invoices/${id}`))).invoice as J
const req = (method: string, path: string, body: unknown, token?: string) => app.app.fetch(new Request(`http://localhost/api${path}`, {
  method, headers: { Authorization: `Bearer ${token ?? makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, body: JSON.stringify(body),
}))
/** A refund, by stripe-service unless a token says who. */
const refund = (id: string, payment_id: string, refund_id: string, body: J, token: string = STRIPE) =>
  req('PUT', `/invoices/${id}/payments/${encodeURIComponent(payment_id)}/refunds/${encodeURIComponent(refund_id)}`, body, token)
const pay = (id: string, body: J, token?: string) => req('POST', `/invoices/${id}/payments`, { document_date: DAY, ...body }, token)

/** A local invoice of 10000, finalized 10 days ago and paid by `payment_id` on that day (all of it unless `paid` says less). */
async function paidInvoice(paid = 10_000, o: J = {}, payment_id = 'pay_1', token: string = STRIPE): Promise<string> {
  const inv = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice as J
  await app.post(`/api/invoices/${inv.id}/finalize`, { document_date: DAY, ...o })
  const res = await pay(inv.id, { amount_cents: paid, payment_id }, token)
  expect(res.status).toBe(200)
  return inv.id as string
}
const ids = async (qs: string) => ((await json(await app.get(`/api/invoices?${qs}`))).invoices as J[]).map((i) => i.id).sort()
const ledger = async (qs = '') => ((await json(await app.get(`/api/transactions${qs}`))).transactions as J[]).filter((t) => t.kind !== 'payment')
const MIRROR = (o: J = {}) => ({
  source: 'stripe', external_ref: { system: 'stripe', id: 'in_1' }, customer_id: 'cus_1', currency: 'USD',
  lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 990, amount_cents: 990 }],
  subtotal_cents: 990, tax_cents: 0, total_cents: 990, status: 'paid', document_date: '2026-01-05', paid_date: '2026-01-06', provider_updated_at: 100, ...o,
})

describe('what the invoice answers', () => {
  it('partial, then full: payment_status stays paid, refund_status says it; nothing is reversed', async () => {
    const id = await paidInvoice()
    const a = (await json(await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 3000, status: 'succeeded', document_date: addDays(DAY, 2) }))).invoice as J
    expect(a).toMatchObject({ status: 'paid', payment_status: 'paid', amount_paid_cents: 10_000, balance_cents: 0, refunded_cents: 3000, refund_status: 'partially_refunded', paid_date: DAY })
    expect(a.payments).toEqual([expect.objectContaining({
      payment_id: 'pay_1', amount_cents: 10_000, refunded_cents: 3000,
      refunds: [{ refund_id: 'stripe:re_1', amount_cents: 3000, status: 'succeeded', document_date: addDays(DAY, 2), created_at: expect.any(Number), updated_at: expect.any(Number) }],
    })])
    const b = (await json(await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 7000, status: 'succeeded' }))).invoice as J
    expect(b).toMatchObject({ status: 'paid', payment_status: 'paid', balance_cents: 0, refunded_cents: 10_000, refund_status: 'refunded' })
    expect(((await json(await app.get('/api/invoices'))).invoices as J[])[0]).toMatchObject({ payment_status: 'paid', refunded_cents: 10_000, refund_status: 'refunded' })
  })

  it('payment_status keeps its 2.0 values; refund_status filters; paid and overdue are as before', async () => {
    const due = { due_date: addDays(DAY, 1) } // past due
    const full = await paidInvoice(10_000, due, 'pay_full')
    const part = await paidInvoice(10_000, due, 'pay_part')
    const plain = await paidInvoice(10_000, due, 'pay_plain')
    await refund(full, 'pay_full', 'stripe:re_full', { amount_cents: 10_000, status: 'succeeded' })
    await refund(part, 'pay_part', 'stripe:re_part', { amount_cents: 1, status: 'succeeded' })
    const owed = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice.id as string
    await app.post(`/api/invoices/${owed}/finalize`, { document_date: DAY, ...due })
    expect(await ids('payment_status=paid')).toEqual([full, part, plain].sort())
    expect((await app.get('/api/invoices?payment_status=refunded')).status).toBe(400)
    expect(await ids('refund_status=refunded')).toEqual([full])
    expect(await ids('refund_status=partially_refunded')).toEqual([part])
    expect(await ids('refund_status=none')).toEqual([plain, owed].sort())
    expect(await ids('refund_status=refunded,partially_refunded')).toEqual([full, part].sort())
    expect(await ids('refund_status=refunded&payment_status=paid')).toEqual([full])
    expect(await ids('overdue=true')).toEqual([owed])
    expect((await app.get('/api/invoices?refund_status=refundd')).status).toBe(400)
  })

  it('a partially paid invoice with a refund: nothing reversed, still owed, refund_status shows it', async () => {
    const id = await paidInvoice(4000, { due_date: addDays(DAY, 1) })
    const inv = (await json(await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 1000, status: 'succeeded' }))).invoice as J
    expect(inv).toMatchObject({ status: 'finalized', payment_status: 'partially_paid', amount_paid_cents: 4000, balance_cents: 6000, refunded_cents: 1000, refund_status: 'partially_refunded' })
    expect(await ids('overdue=true')).toEqual([id])
    // all that was paid is given back: refunded, and still owed in full
    const all = (await json(await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 3000, status: 'succeeded' }))).invoice as J
    expect(all).toMatchObject({ payment_status: 'partially_paid', balance_cents: 6000, refund_status: 'refunded' })
  })

  it('a paid mirror of 990 with 500 linked and 500 refunded is partially_refunded (paid means paid in full)', async () => {
    const id = (await json(await req('PUT', '/invoices/mirror', MIRROR()))).invoice.id as string
    await pay(id, { amount_cents: 500, payment_id: 'pay_s', document_date: '2026-01-06' }, STRIPE)
    const inv = (await json(await refund(id, 'pay_s', 'stripe:re_s', { amount_cents: 500, status: 'succeeded', document_date: '2026-01-07' }))).invoice as J
    expect(inv).toMatchObject({ status: 'paid', amount_paid_cents: 500, refunded_cents: 500, refund_status: 'partially_refunded' })
    expect(await ids('refund_status=partially_refunded')).toEqual([id])
    expect(await ids('refund_status=refunded')).toEqual([])
  })

  it('a payment recorded by an instance that knows nothing of refunds leaves them as they are', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 10_000, status: 'succeeded' })
    // a 2.0 instance's PaymentRecorded: no refund field at all
    const v = (await raw().readStream(id, { fromVersion: 0, limit: 1000 })).length
    await raw().append(id, v, [{ type: 'PaymentRecorded', streamId: id, actor: 'test', payload: { amount_cents: 0, amount_paid_cents: 10_000, status: 'paid', method: '', reference: '', document_date: DAY, paid_date: DAY, at: 9 } }], { streamType: 'invoice' })
    expect(await get(id)).toMatchObject({ refunded_cents: 10_000, refund_status: 'refunded' })
    expect(await ids('refund_status=refunded')).toEqual([id])
  })

  it('old invoices read refunded_cents 0 and refund_status none, and take a refund', async () => {
    const id = 'old-inv'
    const OLD_LINES = JSON.stringify([{ description: 'P', quantity: 1, unit_price_cents: 500, amount_cents: 500, product_id: null }])
    await raw().append(id, 0, [
      { type: 'InvoiceDrafted', streamId: id, actor: 'test', payload: { customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'EUR', lines: OLD_LINES, subtotal_cents: 500, total_cents: 500, short_id: 'old003', at: 1 } },
      { type: 'InvoiceFinalized', streamId: id, actor: 'test', payload: { number: 1, lines: OLD_LINES, subtotal_cents: 500, total_cents: 500, document_date: '2026-01-02', at: 2 } },
      { type: 'PaymentRecorded', streamId: id, actor: 'test', payload: { amount_cents: 500, amount_paid_cents: 500, status: 'paid', method: '', reference: '', payment_id: 'pay_old', document_date: '2026-01-03', paid_date: '2026-01-03', at: 3 } },
    ], { streamType: 'invoice' })
    await raw().append('old-txn', 0, [{ type: 'TransactionRecorded', streamId: 'old-txn', actor: 'service:stripe-service', payload: { invoice_id: id, invoice_number: 1, customer_id: 'cus_1', customer_name: 'Acme GmbH', kind: 'payment', amount_cents: 500, currency: 'EUR', method: '', reference: '', payment_id: 'pay_old', document_date: '2026-01-03', at: 3 } }], { streamType: 'transaction' })
    const inv = await get(id)
    expect(inv).toMatchObject({ refunded_cents: 0, refund_status: 'none', payment_status: 'paid' })
    expect(inv.payments).toEqual([expect.objectContaining({ payment_id: 'pay_old', refunded_cents: 0, refunds: [] })])
    expect(await ids('refund_status=none')).toEqual([id])
    expect((await json(await refund(id, 'pay_old', 'stripe:re_old', { amount_cents: 500, status: 'succeeded' }))).invoice).toMatchObject({ refunded_cents: 500, refund_status: 'refunded', payment_status: 'paid' })
  })
})

describe('the upsert rule (pay-service\'s too)', () => {
  it('the same body again writes nothing; an omitted date keeps the stored day', async () => {
    const id = await paidInvoice()
    const body = { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 1) }
    await refund(id, 'pay_1', 'stripe:re_1', body)
    const n = (await events()).length
    expect((await refund(id, 'pay_1', 'stripe:re_1', body)).status).toBe(200)
    expect((await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'succeeded' })).status).toBe(200)
    expect((await events()).length).toBe(n)
    expect((await get(id)).refunded_cents).toBe(2500)
    expect(await ledger()).toHaveLength(1)
  })

  it('the amount never changes after the first write', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'pending' })
    const changed = await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 200, status: 'succeeded' })
    expect(changed.status).toBe(409)
    expect((await json(changed)).error).toBe('refund_mismatch')
  })

  it('pending never overwrites a final status; between final statuses the last write wins', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 1000, status: 'succeeded' })
    const n = (await events()).length
    expect((await json(await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 1000, status: 'pending' }))).invoice.refunded_cents).toBe(1000)
    expect((await events()).length).toBe(n)
    // succeeded → failed: no longer counted
    expect((await json(await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 1000, status: 'failed' }))).invoice).toMatchObject({ refunded_cents: 0, refund_status: 'none' })
    // failed → succeeded: counted again (it was ignored before)
    expect((await json(await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 1000, status: 'succeeded' }))).invoice).toMatchObject({ refunded_cents: 1000, refund_status: 'partially_refunded' })
    // canceled → succeeded too
    await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 500, status: 'canceled' })
    expect((await json(await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 500, status: 'succeeded' }))).invoice.refunded_cents).toBe(1500)
    // and pending after failed is still late news
    await refund(id, 'pay_1', 'stripe:re_3', { amount_cents: 100, status: 'failed' })
    const m = (await events()).length
    await refund(id, 'pay_1', 'stripe:re_3', { amount_cents: 100, status: 'pending' })
    expect((await events()).length).toBe(m)
    const ev = (await events()).filter((e) => e.type === 'InvoicePaymentRefundRecorded' && e.payload['refund_id'] === 'stripe:re_1').map((e) => [e.payload['status'], e.payload['previous_status']])
    expect(ev).toEqual([['succeeded', undefined], ['failed', 'succeeded'], ['succeeded', 'failed']])
  })

  it('pending and succeeded refunds together never exceed the payment', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 6000, status: 'pending' })
    const over = await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 4001, status: 'pending' })
    expect(over.status).toBe(409)
    expect(await json(over)).toMatchObject({ error: 'refund_exceeds_payment', payment_amount_cents: 10_000, held_cents: 6000 })
    expect((await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 4001, status: 'succeeded' })).status).toBe(409)
    // a failed refund holds nothing
    expect((await refund(id, 'pay_1', 'stripe:re_3', { amount_cents: 4001, status: 'failed' })).status).toBe(200)
    expect((await refund(id, 'pay_1', 'stripe:re_4', { amount_cents: 4000, status: 'pending' })).status).toBe(200)
    // the accepted pending one can always succeed
    expect((await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 6000, status: 'succeeded' })).status).toBe(200)
    // failed back to succeeded is checked like any other
    expect((await refund(id, 'pay_1', 'stripe:re_3', { amount_cents: 4001, status: 'succeeded' })).status).toBe(409)
  })

  it('two different refunds racing past the cap: only what fits is counted', async () => {
    const id = await paidInvoice()
    const res = await Promise.all(['stripe:re_a', 'stripe:re_b'].map((r) => refund(id, 'pay_1', r, { amount_cents: 6000, status: 'succeeded' })))
    expect(res.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1)
    expect((await get(id)).refunded_cents).toBe(6000)
  })

  it('racing deliveries of one refund count it once', async () => {
    const id = await paidInvoice()
    const res = await Promise.all([1, 2, 3].map(() => refund(id, 'pay_1', 'stripe:re_r', { amount_cents: 1000, status: 'succeeded' })))
    for (const r of res) expect([200, 409]).toContain(r.status)
    await refund(id, 'pay_1', 'stripe:re_r', { amount_cents: 1000, status: 'succeeded' })
    expect((await get(id)).refunded_cents).toBe(1000)
    expect(await ledger()).toHaveLength(1)
  })
})

describe('which payment, which invoice', () => {
  it('a payment recorded without a payment_id is refunded by the id GET lists it under', async () => {
    const inv = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice.id as string
    await app.post(`/api/invoices/${inv}/finalize`, { document_date: DAY })
    await pay(inv, { amount_cents: 10_000, reference: 'bank-1' })
    const listed = (await get(inv)).payments[0].payment_id as string
    const res = await refund(inv, listed, 'manual:r1', { amount_cents: 1000, status: 'succeeded' }, makeToken('u-ada'))
    expect(res.status).toBe(200)
    expect((await json(res)).invoice.payments[0]).toMatchObject({ payment_id: listed, refunded_cents: 1000 })
  })

  it('an unknown payment, a payment of another invoice, a bad body, a future or early date', async () => {
    const id = await paidInvoice()
    const missing = await refund(id, 'pay_ghost', 'stripe:re_1', { amount_cents: 100, status: 'succeeded' })
    expect(missing.status).toBe(404)
    expect((await json(missing)).error).toBe('payment_not_found')
    const other = await paidInvoice(100, {}, 'pay_2')
    void other
    expect((await json(await refund(id, 'pay_2', 'stripe:re_1', { amount_cents: 100, status: 'succeeded' }))).error).toBe('payment_not_found')
    expect((await refund('nope', 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'succeeded' })).status).toBe(404)
    expect((await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 0, status: 'succeeded' })).status).toBe(400)
    expect((await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'refunded' })).status).toBe(400)
    expect((await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'succeeded', document_date: addDays(todayUtc(), 1) })).status).toBe(400)
    const early = await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'succeeded', document_date: addDays(DAY, -1) })
    expect(early.status).toBe(400)
    expect((await json(early)).error).toBe('date_before_payment')
  })

  it('a refund id is held by one invoice for good, even when two record it at once', async () => {
    const a = await paidInvoice(10_000, {}, 'pay_a')
    const b = await paidInvoice(10_000, {}, 'pay_b')
    const res = await Promise.all([refund(a, 'pay_a', 'stripe:re_x', { amount_cents: 100, status: 'succeeded' }), refund(b, 'pay_b', 'stripe:re_x', { amount_cents: 100, status: 'succeeded' })])
    expect(res.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await json(res.find((r) => r.status === 409)!)).error).toBe('refund_id_taken')
    const holders = [await get(a), await get(b)].filter((i) => i.refunded_cents === 100)
    expect(holders).toHaveLength(1)
    const claim = (await raw().readStream(refundIdStream('stripe:re_x'), { fromVersion: 0, limit: 10 })) as unknown as Array<{ payload: J }>
    expect(claim).toHaveLength(1)
    expect(claim[0]!.payload['invoice_id']).toBe(holders[0]!.id)
  })
})

describe('who may record what', () => {
  it('a provider\'s refund id only by a service; a person needs admin', async () => {
    const id = await paidInvoice()
    const person = await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 100, status: 'succeeded' }, makeToken('u-ada'))
    expect(person.status).toBe(403)
    expect((await json(person)).error).toBe('provider_refund')
    for (const role of ['member', 'viewer']) {
      as(role)
      const res = await refund(id, 'pay_1', 'manual:r1', { amount_cents: 100, status: 'succeeded' }, makeToken('u-ada'))
      expect(res.status).toBe(403)
      expect(await json(res)).toMatchObject({ error: 'forbidden', permission: 'invoice.refund_record' })
    }
    as('none')
    // a service is not asked about, as on the payment route
    const svc = await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 100, status: 'succeeded' })
    expect(svc.status).toBe(200)
    expect((await events()).filter((e) => e.type === 'InvoicePaymentRefundRecorded').at(-1)!.actor).toBe('service:stripe-service')
  })

  it('an admin records manual: refunds on a payment entered by hand, never on a provider\'s payment or a mirror', async () => {
    as('admin')
    const byHand = await paidInvoice(10_000, {}, 'pay_hand', makeToken('u-ada'))
    expect((await refund(byHand, 'pay_hand', 'manual:r1', { amount_cents: 100, status: 'succeeded' }, makeToken('u-ada'))).status).toBe(200)
    const byStripe = await paidInvoice(10_000, {}, 'pay_s', STRIPE)
    const managed = await refund(byStripe, 'pay_s', 'manual:r2', { amount_cents: 100, status: 'succeeded' }, makeToken('u-ada'))
    expect(managed.status).toBe(409)
    expect((await json(managed)).error).toBe('provider_managed')
    const m = (await json(await req('PUT', '/invoices/mirror', MIRROR({ source: 'manual', external_ref: { system: 'paper', id: 'p1' } })))).invoice.id as string
    await pay(m, { amount_cents: 990, payment_id: 'pay_m', document_date: '2026-01-06' }, makeToken('u-ada'))
    const mirrored = await refund(m, 'pay_m', 'manual:r3', { amount_cents: 100, status: 'succeeded' }, makeToken('u-ada'))
    expect(mirrored.status).toBe(409)
    expect((await json(mirrored)).error).toBe('mirrored')
  })

  it('a mirror takes a service\'s refund, exempt from the date order, and keeps it across a replace', async () => {
    const id = (await json(await req('PUT', '/invoices/mirror', MIRROR()))).invoice.id as string
    await pay(id, { amount_cents: 990, payment_id: 'pay_s', document_date: '2026-01-06' }, STRIPE)
    const inv = (await json(await refund(id, 'pay_s', 'stripe:re_s', { amount_cents: 990, status: 'succeeded', document_date: '2026-01-04' }))).invoice as J
    expect(inv).toMatchObject({ source: 'stripe', status: 'paid', payment_status: 'paid', refunded_cents: 990, refund_status: 'refunded' })
    const again = (await json(await req('PUT', '/invoices/mirror', MIRROR({ provider_updated_at: 200, metadata: { x: 1 } })))).invoice as J
    expect(again).toMatchObject({ refunded_cents: 990, refund_status: 'refunded' })
  })
})

describe('the ledger', () => {
  it('a succeeded refund is a row of kind refund, amount negative, with its document_date', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 4) })
    const all = (await json(await app.get('/api/transactions'))).transactions as J[]
    expect(all[0]).toMatchObject({ id: refundTxnId('stripe:re_1'), kind: 'refund', amount_cents: -2500, currency: 'EUR', payment_id: 'pay_1', refund_id: 'stripe:re_1', invoice_id: id, document_date: addDays(DAY, 4) })
    expect(all[1]).toMatchObject({ kind: 'payment', amount_cents: 10_000, refund_id: null })
    expect(((await json(await app.get(`/api/invoices/${id}/payments`))).transactions as J[]).map((t) => t.amount_cents)).toEqual([-2500, 10_000])
    // a pending one moved no money
    await refund(id, 'pay_1', 'stripe:re_2', { amount_cents: 100, status: 'pending' })
    expect(await ledger()).toHaveLength(1)
  })

  it('succeeded → failed keeps the row and adds a reversing one; succeeding again adds another refund', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 1) })
    const first = await ledger()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'failed', document_date: addDays(DAY, 3) })
    const rows = (await ledger()).sort((a, b) => a.id.localeCompare(b.id))
    expect(rows.map((t) => [t.id, t.kind, t.amount_cents, t.document_date])).toEqual([
      [refundTxnId('stripe:re_1'), 'refund', -2500, addDays(DAY, 1)],
      [refundTxnId('stripe:re_1', 1), 'refund_reversal', 2500, addDays(DAY, 3)],
    ])
    expect(rows.find((t) => t.id === first[0]!.id)).toEqual(first[0]) // what a reader saw is unchanged
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 4) })
    const net = (await ledger()).reduce((n, t) => n + t.amount_cents, 0)
    expect([(await ledger()).length, net]).toEqual([3, -2500])
  })

  it('refunds[] is ordered by (document_date, created_at, refund_id)', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_c', { amount_cents: 100, status: 'succeeded', document_date: addDays(DAY, 5) })
    await refund(id, 'pay_1', 'stripe:re_b', { amount_cents: 100, status: 'succeeded', document_date: addDays(DAY, 2) })
    await refund(id, 'pay_1', 'stripe:re_a', { amount_cents: 100, status: 'succeeded', document_date: addDays(DAY, 5) })
    expect((await get(id)).payments[0].refunds.map((r: J) => r.refund_id)).toEqual(['stripe:re_b', 'stripe:re_c', 'stripe:re_a'])
  })

  it('a ledger row a crash left out is written by the next read of the invoice', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 'stripe:re_1', { amount_cents: 2500, status: 'pending' })
    // the invoice says succeeded, and the ledger write was lost
    const row = (await raw().query('invoices', { where: { id: { eq: id } }, limit: 1 })).rows[0] as J
    const [entry] = JSON.parse(row['refunds'])
    const v = (await raw().readStream(id, { fromVersion: 0, limit: 1000 })).length
    const succeeded = { ...entry, status: 'succeeded', movements: [{ kind: 'refund', document_date: entry.document_date, recorded_at: 9 }] }
    await raw().append(id, v, [{ type: 'InvoicePaymentRefundRecorded', streamId: id, actor: 'test', payload: {
      refund_id: 'stripe:re_1', payment_id: 'pay_1', amount_cents: 2500, status: 'succeeded', previous_status: 'pending', document_date: entry.document_date,
      refunded_cents: 2500, refund_status: 'partially_refunded', refunds: JSON.stringify([succeeded]), at: 9,
    } }], { streamType: 'invoice' })
    expect((await raw().query('transactions', { where: { kind: { eq: 'refund' } } })).rows).toEqual([])
    await get(id)
    expect(await ledger()).toMatchObject([{ kind: 'refund', amount_cents: -2500, refund_id: 'stripe:re_1', created_at: 9 }])
  })
})
