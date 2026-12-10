/**
 * invoice-service 2.1.0: an invoice shows that its payment was refunded. A refund is recorded on one payment entry, keyed
 * by `refund_id`; the invoice stays paid (`amount_paid_cents`, `balance_cents` and `status` are not reversed) and says
 * `refunded_cents` and `payment_status` `partially_refunded` / `refunded`.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { refundTxnId } from '../store.js'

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
const get = async (id: string) => (await json(await app.get(`/api/invoices/${id}`))).invoice as J
const put = (path: string, body: unknown, token?: string) => app.app.fetch(new Request(`http://localhost/api${path}`, {
  method: 'PUT', headers: { Authorization: `Bearer ${token ?? makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, body: JSON.stringify(body),
}))
const refund = (id: string, payment_id: string, refund_id: string, body: J, token?: string) => put(`/invoices/${id}/payments/${payment_id}/refunds/${refund_id}`, body, token)

/** A local invoice of 10000, finalized 10 days ago and paid in full by `payment_id` on that day (unless `paid` says less). */
async function paidInvoice(paid = 10_000, o: J = {}, payment_id = 'pay_1'): Promise<string> {
  const inv = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice as J
  await app.post(`/api/invoices/${inv.id}/finalize`, { document_date: DAY, ...o })
  const res = await app.post(`/api/invoices/${inv.id}/payments`, { amount_cents: paid, payment_id, document_date: DAY })
  expect(res.status).toBe(200)
  return inv.id as string
}
const ids = async (qs: string) => ((await json(await app.get(`/api/invoices?${qs}`))).invoices as J[]).map((i) => i.id).sort()

describe('recording a refund', () => {
  it('partial, then full: the invoice stays paid, with nothing reversed', async () => {
    const id = await paidInvoice()
    const first = await refund(id, 'pay_1', 're_1', { amount_cents: 3000, status: 'succeeded', document_date: addDays(DAY, 2) })
    expect(first.status).toBe(200)
    const a = (await json(first)).invoice as J
    expect(a).toMatchObject({ status: 'paid', amount_paid_cents: 10_000, balance_cents: 0, refunded_cents: 3000, payment_status: 'partially_refunded', paid_date: DAY })
    expect(a.payments).toEqual([expect.objectContaining({
      payment_id: 'pay_1', amount_cents: 10_000, refunded_cents: 3000,
      refunds: [{ refund_id: 're_1', amount_cents: 3000, status: 'succeeded', document_date: addDays(DAY, 2), created_at: expect.any(Number), updated_at: expect.any(Number) }],
    })])
    const b = (await json(await refund(id, 'pay_1', 're_2', { amount_cents: 7000, status: 'succeeded' }))).invoice as J
    expect(b).toMatchObject({ status: 'paid', amount_paid_cents: 10_000, balance_cents: 0, refunded_cents: 10_000, payment_status: 'refunded' })
    expect(b.payments[0].refunds.map((r: J) => [r.refund_id, r.document_date])).toEqual([['re_1', addDays(DAY, 2)], ['re_2', todayUtc()]])
    // the list answers the same
    expect(((await json(await app.get('/api/invoices'))).invoices as J[])[0]).toMatchObject({ refunded_cents: 10_000, payment_status: 'refunded' })
  })

  it('is idempotent: the same body again writes nothing', async () => {
    const id = await paidInvoice()
    const body = { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 1) }
    await refund(id, 'pay_1', 're_1', body)
    const n = (await events()).length
    const again = await refund(id, 'pay_1', 're_1', body)
    expect(again.status).toBe(200)
    // no date sent: the stored one stands, so a redelivery on another day writes nothing either
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 2500, status: 'succeeded' })).status).toBe(200)
    expect((await events()).length).toBe(n)
    expect((await get(id)).refunded_cents).toBe(2500)
    const txns = ((await json(await app.get('/api/transactions'))).transactions as J[]).filter((t) => t.kind === 'refund')
    expect(txns).toHaveLength(1)
  })

  it('racing deliveries of one refund count it once', async () => {
    const id = await paidInvoice()
    const res = await Promise.all([1, 2, 3].map(() => refund(id, 'pay_1', 're_r', { amount_cents: 1000, status: 'succeeded' })))
    for (const r of res) expect([200, 409]).toContain(r.status)
    await refund(id, 'pay_1', 're_r', { amount_cents: 1000, status: 'succeeded' }) // the retry a 409 asks for
    expect((await get(id)).refunded_cents).toBe(1000)
    expect(((await json(await app.get('/api/transactions'))).transactions as J[]).filter((t) => t.kind === 'refund')).toHaveLength(1)
  })

  it('refuses succeeded refunds of one payment that add up to more than it', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 're_1', { amount_cents: 6000, status: 'succeeded' })
    const over = await refund(id, 'pay_1', 're_2', { amount_cents: 4001, status: 'succeeded' })
    expect(over.status).toBe(409)
    expect(await json(over)).toMatchObject({ error: 'refund_exceeds_payment', payment_amount_cents: 10_000, refunded_cents: 6000 })
    // pending is not counted against it, but it is checked when it succeeds
    expect((await refund(id, 'pay_1', 're_2', { amount_cents: 4001, status: 'pending' })).status).toBe(200)
    expect((await refund(id, 'pay_1', 're_2', { amount_cents: 4001, status: 'succeeded' })).status).toBe(409)
    expect((await refund(id, 'pay_1', 're_3', { amount_cents: 10_001, status: 'succeeded' })).status).toBe(409)
    expect((await get(id)).refunded_cents).toBe(6000)
  })

  it('two different refunds racing past the cap: only what fits is counted', async () => {
    const id = await paidInvoice()
    const res = await Promise.all(['re_a', 're_b'].map((r) => refund(id, 'pay_1', r, { amount_cents: 6000, status: 'succeeded' })))
    expect(res.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1)
    expect((await get(id)).refunded_cents).toBe(6000)
  })

  it('a failed (or canceled) refund is not counted; pending → succeeded is; a succeeded one can still fail', async () => {
    const id = await paidInvoice()
    const f = (await json(await refund(id, 'pay_1', 're_f', { amount_cents: 2000, status: 'failed' }))).invoice as J
    expect(f).toMatchObject({ refunded_cents: 0, payment_status: 'paid' })
    expect(f.payments[0].refunds).toEqual([expect.objectContaining({ refund_id: 're_f', status: 'failed' })])
    await refund(id, 'pay_1', 're_c', { amount_cents: 2000, status: 'canceled' })
    const p = (await json(await refund(id, 'pay_1', 're_p', { amount_cents: 4000, status: 'pending' }))).invoice as J
    expect(p).toMatchObject({ refunded_cents: 0, payment_status: 'paid' })
    const s = (await json(await refund(id, 'pay_1', 're_p', { amount_cents: 4000, status: 'succeeded' }))).invoice as J
    expect(s).toMatchObject({ refunded_cents: 4000, payment_status: 'partially_refunded' })
    // the bank sends it back: no longer counted
    const back = (await json(await refund(id, 'pay_1', 're_p', { amount_cents: 4000, status: 'failed' }))).invoice as J
    expect(back).toMatchObject({ refunded_cents: 0, payment_status: 'paid' })
    // only succeeded refunds are money that moved
    const moved = ((await json(await app.get('/api/transactions'))).transactions as J[]).filter((t) => t.kind === 'refund')
    expect(moved).toEqual([])
    const ev = (await events()).filter((e) => e.type === 'InvoicePaymentRefundRecorded').map((e) => [e.payload['refund_id'], e.payload['status'], e.payload['previous_status']])
    expect(ev).toEqual([['re_f', 'failed', undefined], ['re_c', 'canceled', undefined], ['re_p', 'pending', undefined], ['re_p', 'succeeded', 'pending'], ['re_p', 'failed', 'succeeded']])
  })

  it('is order-proof: a status behind the stored one changes nothing', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 're_1', { amount_cents: 1000, status: 'succeeded', document_date: addDays(DAY, 3) })
    const n = (await events()).length
    const late = await refund(id, 'pay_1', 're_1', { amount_cents: 1000, status: 'pending', document_date: addDays(DAY, 1) })
    expect(late.status).toBe(200)
    expect((await json(late)).invoice).toMatchObject({ refunded_cents: 1000, payment_status: 'partially_refunded' })
    expect((await events()).length).toBe(n)
    // final is final: failed after canceled (and the other way) changes nothing
    await refund(id, 'pay_1', 're_2', { amount_cents: 1000, status: 'canceled' })
    const m = (await events()).length
    await refund(id, 'pay_1', 're_2', { amount_cents: 1000, status: 'succeeded' })
    await refund(id, 'pay_1', 're_2', { amount_cents: 1000, status: 'failed' })
    expect((await events()).length).toBe(m)
    expect((await get(id)).payments[0].refunds.map((r: J) => r.status)).toEqual(['succeeded', 'canceled'])
  })

  it('a partially paid invoice with a refund keeps partially_paid, and stays owed', async () => {
    const id = await paidInvoice(4000, { due_date: addDays(DAY, 1) })
    const inv = (await json(await refund(id, 'pay_1', 're_1', { amount_cents: 4000, status: 'succeeded' }))).invoice as J
    expect(inv).toMatchObject({ status: 'finalized', amount_paid_cents: 4000, balance_cents: 6000, refunded_cents: 4000, payment_status: 'partially_paid' })
    expect(await ids('payment_status=partially_paid')).toEqual([id])
    expect(await ids('overdue=true')).toEqual([id])
  })
})

describe('refusals', () => {
  it('an unknown payment, a payment of another invoice, a bad body, a future or early date', async () => {
    const id = await paidInvoice()
    const missing = await refund(id, 'pay_ghost', 're_1', { amount_cents: 100, status: 'succeeded' })
    expect(missing.status).toBe(404)
    expect((await json(missing)).error).toBe('payment_not_found')
    const other = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice.id as string
    await app.post(`/api/invoices/${other}/finalize`, { document_date: DAY })
    await app.post(`/api/invoices/${other}/payments`, { amount_cents: 100, payment_id: 'pay_2', document_date: DAY })
    expect((await json(await refund(id, 'pay_2', 're_1', { amount_cents: 100, status: 'succeeded' }))).error).toBe('payment_not_found')
    expect((await refund('nope', 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded' })).status).toBe(404)
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 0, status: 'succeeded' })).status).toBe(400)
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'refunded' })).status).toBe(400)
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded', document_date: addDays(todayUtc(), 1) })).status).toBe(400)
    const early = await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded', document_date: addDays(DAY, -1) })
    expect(early.status).toBe(400)
    expect((await json(early)).error).toBe('date_before_payment')
    expect((await get(id)).refunded_cents).toBe(0)
  })

  it('a refund_id is one refund: its amount does not change, and it is not reused on another payment or invoice', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'pending' })
    const changed = await refund(id, 'pay_1', 're_1', { amount_cents: 200, status: 'succeeded' })
    expect(changed.status).toBe(409)
    expect((await json(changed)).error).toBe('refund_mismatch')
    const other = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice.id as string
    await app.post(`/api/invoices/${other}/finalize`, { document_date: DAY })
    await app.post(`/api/invoices/${other}/payments`, { amount_cents: 100, payment_id: 'pay_2', document_date: DAY })
    const reused = await refund(other, 'pay_2', 're_1', { amount_cents: 100, status: 'pending' })
    expect(reused.status).toBe(409)
    expect((await json(reused)).error).toBe('refund_id_taken')
  })

  it('needs invoice.refund_record; a service caller passes as on the payment route', async () => {
    const id = await paidInvoice()
    for (const role of ['viewer', 'none']) {
      as(role)
      const res = await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded' })
      expect(res.status).toBe(403)
    }
    as('viewer')
    expect(await json(await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded' }))).toMatchObject({ error: 'forbidden', permission: 'invoice.refund_record' })
    as('member')
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 100, status: 'succeeded' })).status).toBe(200)
    as('none')
    const svc = await refund(id, 'pay_1', 're_2', { amount_cents: 100, status: 'succeeded' }, makeServiceToken('stripe-service'))
    expect(svc.status).toBe(200)
    const ev = (await events()).filter((e) => e.type === 'InvoicePaymentRefundRecorded').at(-1)!
    expect(ev.actor).toBe('service:stripe-service')
  })
})

describe('a mirror', () => {
  const DOC = (o: J = {}) => ({
    source: 'stripe', external_ref: { system: 'stripe', id: 'in_1' }, customer_id: 'cus_1', currency: 'USD',
    lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 990, amount_cents: 990 }],
    subtotal_cents: 990, tax_cents: 0, total_cents: 990, status: 'paid', document_date: '2026-01-05', paid_date: '2026-01-06', provider_updated_at: 100, ...o,
  })
  it('takes a refund of its payment (a payment fact), exempt from the date order, and keeps it across a replace', async () => {
    const id = (await json(await put('/invoices/mirror', DOC()))).invoice.id as string
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 990, payment_id: 'pay_s', document_date: '2026-01-06' })
    // the provider's facts in the order they came: a refund dated before the payment is taken
    const inv = (await json(await refund(id, 'pay_s', 're_s', { amount_cents: 990, status: 'succeeded', document_date: '2026-01-04' }, makeServiceToken('stripe-service')))).invoice as J
    expect(inv).toMatchObject({ source: 'stripe', status: 'paid', amount_paid_cents: 990, refunded_cents: 990, payment_status: 'refunded' })
    // the provider's next document does not touch the refund
    const again = (await json(await put('/invoices/mirror', DOC({ provider_updated_at: 200, metadata: { x: 1 } })))).invoice as J
    expect(again).toMatchObject({ refunded_cents: 990, payment_status: 'refunded' })
    expect(await ids('payment_status=refunded')).toEqual([id])
  })
})

describe('lists and the ledger', () => {
  it('payment_status filters refunded and partially_refunded; paid leaves them out; overdue never returns them', async () => {
    const due = { due_date: addDays(DAY, 1) } // past due
    const full = await paidInvoice(10_000, due, 'pay_full')
    const part = await paidInvoice(10_000, due, 'pay_part')
    const plain = await paidInvoice(10_000, due, 'pay_plain')
    await refund(full, 'pay_full', 're_full', { amount_cents: 10_000, status: 'succeeded' })
    await refund(part, 'pay_part', 're_part', { amount_cents: 1, status: 'succeeded' })
    const owed = (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))).invoice.id as string
    await app.post(`/api/invoices/${owed}/finalize`, { document_date: DAY, ...due })
    expect(await ids('payment_status=refunded')).toEqual([full])
    expect(await ids('payment_status=partially_refunded')).toEqual([part])
    expect(await ids('payment_status=paid')).toEqual([plain])
    expect(await ids('status=paid')).toEqual([full, part, plain].sort())
    expect(await ids('overdue=true')).toEqual([owed])
    expect(await ids('payment_status=refunded,unpaid')).toEqual([full, owed].sort())
    expect((await app.get('/api/invoices?payment_status=refundd')).status).toBe(400)
  })

  it('the refund is a transaction of kind refund, amount negative, with its document_date', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 're_1', { amount_cents: 2500, status: 'succeeded', document_date: addDays(DAY, 4) })
    const all = (await json(await app.get('/api/transactions'))).transactions as J[]
    expect(all[0]).toMatchObject({ id: refundTxnId('re_1'), kind: 'refund', amount_cents: -2500, currency: 'EUR', payment_id: 'pay_1', refund_id: 're_1', invoice_id: id, document_date: addDays(DAY, 4) })
    expect(all[1]).toMatchObject({ kind: 'payment', amount_cents: 10_000, refund_id: null })
    const own = (await json(await app.get(`/api/invoices/${id}/payments`))).transactions as J[]
    expect(own.map((t) => t.amount_cents)).toEqual([-2500, 10_000])
    expect(((await json(await app.get(`/api/transactions?from=${addDays(DAY, 4)}`))).transactions as J[]).map((t) => t.kind)).toEqual(['refund'])
  })

  it('a ledger entry a crash left behind is written by the next delivery', async () => {
    const id = await paidInvoice()
    await refund(id, 'pay_1', 're_1', { amount_cents: 2500, status: 'pending' })
    // the invoice moved on and the ledger write was lost: the invoice says succeeded, the ledger says pending
    const inv = await get(id)
    const entry = inv.payments[0].refunds[0]
    const v = (await raw().readStream(id, { fromVersion: 0, limit: 1000 })).length
    await raw().append(id, v, [{ type: 'InvoicePaymentRefundRecorded', streamId: id, actor: 'test', payload: {
      refund_id: 're_1', payment_id: 'pay_1', amount_cents: 2500, status: 'succeeded', previous_status: 'pending', document_date: entry.document_date,
      refunded_cents: 2500, refund_state: 'partial', refunds: JSON.stringify([{ ...entry, payment_id: 'pay_1', status: 'succeeded' }]), at: 9,
    } }], { streamType: 'invoice' })
    expect(((await json(await app.get('/api/transactions'))).transactions as J[]).filter((t) => t.kind === 'refund')).toEqual([])
    expect((await refund(id, 'pay_1', 're_1', { amount_cents: 2500, status: 'succeeded' })).status).toBe(200)
    expect(((await json(await app.get('/api/transactions'))).transactions as J[]).filter((t) => t.kind === 'refund')).toMatchObject([{ amount_cents: -2500, refund_id: 're_1' }])
  })
})

describe('old invoices', () => {
  it('read refunded_cents 0, and their payments no refunds', async () => {
    const id = 'old-inv'
    const OLD_LINES = JSON.stringify([{ description: 'P', quantity: 1, unit_price_cents: 500, amount_cents: 500, product_id: null }])
    await raw().append(id, 0, [
      { type: 'InvoiceDrafted', streamId: id, actor: 'test', payload: { customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'EUR', lines: OLD_LINES, subtotal_cents: 500, total_cents: 500, short_id: 'old003', at: 1 } },
      { type: 'InvoiceFinalized', streamId: id, actor: 'test', payload: { number: 1, lines: OLD_LINES, subtotal_cents: 500, total_cents: 500, document_date: '2026-01-02', at: 2 } },
      { type: 'PaymentRecorded', streamId: id, actor: 'test', payload: { amount_cents: 500, amount_paid_cents: 500, status: 'paid', method: '', reference: '', payment_id: 'pay_old', document_date: '2026-01-03', paid_date: '2026-01-03', at: 3 } },
    ], { streamType: 'invoice' })
    await raw().append('old-txn', 0, [{ type: 'TransactionRecorded', streamId: 'old-txn', actor: 'test', payload: { invoice_id: id, invoice_number: 1, customer_id: 'cus_1', customer_name: 'Acme GmbH', kind: 'payment', amount_cents: 500, currency: 'EUR', method: '', reference: '', payment_id: 'pay_old', document_date: '2026-01-03', at: 3 } }], { streamType: 'transaction' })
    const inv = await get(id)
    expect(inv).toMatchObject({ refunded_cents: 0, payment_status: 'paid' })
    expect(inv.payments).toEqual([expect.objectContaining({ payment_id: 'pay_old', refunded_cents: 0, refunds: [] })])
    expect(await ids('payment_status=paid')).toEqual([id])
    // and it takes a refund
    expect((await json(await refund(id, 'pay_old', 're_old', { amount_cents: 500, status: 'succeeded' }))).invoice).toMatchObject({ refunded_cents: 500, payment_status: 'refunded' })
    expect(await ids('payment_status=paid')).toEqual([])
  })
})
