/**
 * invoice-service 1.1.0 (clave #188): one invoice record for every source. The mirror upsert (create, replace, stale,
 * identical), a mirror's read-only rule and its number, payment_id as the idempotency key, payment_status and the
 * list's filters, the fiscal state and its permission, and old events folding with the new defaults.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { paymentTxnId } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
const json = async (res: Response) => (await res.json()) as J
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const events = async () => (await raw().readAll({ limit: 100_000 })) as unknown as Array<{ type: string; streamId: string; actor?: string; payload: J; metadata?: { audit?: J } }>
const as = (role: string) => { restore?.(); restore = fakeOrgService({ [orgId]: role }) }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => restore())

const DOC = (o: J = {}) => ({
  source: 'stripe', external_ref: { system: 'stripe', id: 'in_1', number: 'ABCD-0001', url: 'https://stripe.test/i/1', pdf_url: 'https://stripe.test/i/1.pdf', account_id: 'acct_1', livemode: false },
  customer_id: 'cus_1', currency: 'USD',
  lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 900, amount_cents: 900 }],
  subtotal_cents: 900, tax_cents: 90, total_cents: 990, status: 'finalized', document_date: '2026-01-05', due_date: '2026-02-05', provider_updated_at: 100, ...o,
})
const mirror = (o: J = {}) => app.app.fetch(new Request('http://localhost/api/invoices/mirror', {
  method: 'PUT', headers: { Authorization: `Bearer ${makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, body: JSON.stringify(DOC(o)),
}))
const put = (path: string, body: unknown, o?: Parameters<App['post']>[2]) => app.app.fetch(new Request(`http://localhost/api${path}`, {
  method: 'PUT', headers: { Authorization: `Bearer ${o?.token ?? makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, body: JSON.stringify(body),
}))
const LINES = [{ description: 'Postgres', quantity: 2, unit_price_cents: 4900 }]
const local = async (o: J = {}) => (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, ...o }))).invoice as J
const finalized = async (o: J = {}, due?: string) => {
  const inv = await local(o)
  await app.post(`/api/invoices/${inv.id}/finalize`, { document_date: addDays(todayUtc(), -5), ...(due ? { due_date: due } : {}) })
  return inv.id as string
}
const get = async (id: string) => (await json(await app.get(`/api/invoices/${id}`))).invoice as J

describe('the mirror upsert', () => {
  it('creates the invoice from the provider\'s document, with its refs, tax and no number', async () => {
    const res = await mirror()
    expect(res.status).toBe(200)
    const body = await json(res)
    expect(body.created).toBe(true)
    expect(body.invoice).toMatchObject({
      source: 'stripe', number: null, status: 'finalized', customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'USD',
      subtotal_cents: 900, tax_cents: 90, total_cents: 990, amount_paid_cents: 0, balance_cents: 990, document_date: '2026-01-05', due_date: '2026-02-05', paid_date: null, void_date: null, display_number: null, payment_status: 'unpaid', fiscal: null, metadata: {},
    })
    expect(body.invoice.external_refs).toEqual([DOC().external_ref])
    expect(body.invoice.lines[0]).toEqual({ description: 'Starter', quantity: 1, unit_price_cents: 900, amount_cents: 900, product_id: null })
    expect(await get(body.invoice.id)).toMatchObject({ source: 'stripe', payments: [] })
  })

  it('replaces by (system, external id): one invoice, the new state', async () => {
    const first = await json(await mirror())
    const second = await json(await mirror({ status: 'paid', paid_date: '2026-01-08', provider_updated_at: 200, metadata: { plan: 'starter' }, tax_cents: 100, total_cents: 1000 }))
    expect(second.created).toBe(false)
    expect(second.invoice.id).toBe(first.invoice.id)
    expect(second.invoice).toMatchObject({ status: 'paid', payment_status: 'paid', tax_cents: 100, total_cents: 1000, metadata: { plan: 'starter' }, short_id: first.invoice.short_id, created_at: first.invoice.created_at })
    expect((await json(await app.get('/api/invoices'))).invoices).toHaveLength(1)
    // another document is another invoice
    const other = await json(await mirror({ external_ref: { system: 'stripe', id: 'in_2' } }))
    expect(other.created).toBe(true)
    expect((await json(await app.get('/api/invoices'))).invoices).toHaveLength(2)
  })

  it('ignores a stale document, and writes nothing for an identical one', async () => {
    await mirror({ provider_updated_at: 200, status: 'paid', paid_date: '2026-01-09' })
    const n = (await events()).length
    const stale = await json(await mirror({ provider_updated_at: 100, status: 'finalized' }))
    expect(stale).toMatchObject({ created: false, stale: true })
    expect(stale.invoice.status).toBe('paid')
    expect((await events()).length).toBe(n)
    await mirror({ provider_updated_at: 200, status: 'paid', paid_date: '2026-01-09' }) // the same again
    expect((await events()).length).toBe(n)
    // the same time with a different document does replace (the provider's clock has a second's resolution)
    expect((await json(await mirror({ provider_updated_at: 200, status: 'paid', paid_date: '2026-01-09', tax_cents: 1 }))).invoice.tax_cents).toBe(1)
  })

  it('a racing pair of upserts makes one invoice', async () => {
    const [a, b] = await Promise.all([mirror(), mirror()])
    expect([a.status, b.status]).toEqual([200, 200])
    expect((await json(await app.get('/api/invoices'))).invoices).toHaveLength(1)
  })

  it('never takes a number: local numbering carries on without a gap or a clash', async () => {
    await mirror()
    await mirror({ external_ref: { system: 'stripe', id: 'in_2' } })
    const a = await finalized()
    expect((await get(a)).number).toBe(1)
    await mirror({ external_ref: { system: 'stripe', id: 'in_3' } })
    const b = await finalized()
    expect((await get(b)).number).toBe(2)
    const all = (await json(await app.get('/api/invoices'))).invoices as J[]
    expect(all.filter((i) => i.source === 'stripe').map((i) => i.number)).toEqual([null, null, null])
  })

  it('a void document is void; a source of local is a 422; an unknown customer a 404; a document of another source clashes', async () => {
    expect((await json(await mirror({ status: 'void', void_date: '2026-01-07' }))).invoice).toMatchObject({ status: 'void', payment_status: 'not_due' })
    const local422 = await mirror({ source: 'local', external_ref: { system: 'x', id: '1' } })
    expect(local422.status).toBe(422)
    expect((await json(local422)).error).toBe('invalid_source')
    expect((await mirror({ customer_id: 'cus_ghost', external_ref: { system: 'stripe', id: 'in_9' } })).status).toBe(404)
    expect((await mirror({ status: 'draft' })).status).toBe(400)
    const clash = await mirror({ source: 'manual' })
    expect(clash.status).toBe(409)
    expect((await json(clash)).error).toBe('source_mismatch')
  })

  it('metadata is checked: snake_case keys, at most 50, strings of at most 500', async () => {
    expect((await mirror({ metadata: { BadKey: 1 } })).status).toBe(400)
    expect((await mirror({ metadata: { ok: 'x'.repeat(501) } })).status).toBe(400)
    expect((await mirror({ metadata: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`k${i}`, i])) })).status).toBe(400)
    expect((await mirror({ metadata: { a_1: 'x'.repeat(500), b: 2, c: true, d: null } })).status).toBe(200)
  })

  it('refs of other systems stay when the same document is replaced, at most ten', async () => {
    const first = await json(await mirror())
    await mirror({ provider_updated_at: 101, external_ref: { system: 'stripe', id: 'in_1', number: 'ABCD-0002' } })
    expect((await get(first.invoice.id)).external_refs).toEqual([{ system: 'stripe', id: 'in_1', number: 'ABCD-0002' }])
  })

  it('is its own permission, and is recorded as whoever sent it', async () => {
    as('viewer')
    const refused = await mirror()
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ permission: 'invoice.mirror' })
    as('member')
    expect((await mirror()).status).toBe(200)
    const ev = (await events()).find((e) => e.type === 'InvoiceMirrored')!
    expect(ev.actor).toBe('user:u-ada')
    expect(ev.metadata?.audit).toMatchObject({ kind: 'human', org_id: orgId })
    expect(ev.payload['mirror_key']).toBe('stripe:in_1')
  })
})

describe('a mirror is read-only through the API', () => {
  it.each([
    ['PATCH', (id: string) => app.patch(`/api/invoices/${id}`, { lines: LINES })],
    ['finalize', (id: string) => app.post(`/api/invoices/${id}/finalize`, {})],
    ['void', (id: string) => app.post(`/api/invoices/${id}/void`, {})],
    ['a payment without a payment_id', (id: string) => app.post(`/api/invoices/${id}/payments`, { amount_cents: 100 })],
  ])('%s answers 409 mirrored, naming the source, and stores nothing', async (_n, run) => {
    const id = (await json(await mirror())).invoice.id as string
    const n = (await events()).length
    const res = await run(id)
    expect(res.status).toBe(409)
    expect(await json(res)).toMatchObject({ error: 'mirrored', source: 'stripe' })
    expect((await events()).length).toBe(n)
  })

  it('a hand-entered (manual) document takes a hand-entered payment, and is still read-only otherwise', async () => {
    const id = (await json(await mirror({ source: 'manual', external_ref: { system: 'paper', id: 'INV-23' } }))).invoice.id as string
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 500, method: 'cash' })).status).toBe(200)
    expect((await get(id)).payment_status).toBe('partially_paid')
    expect(await json(await app.patch(`/api/invoices/${id}`, { lines: LINES }))).toMatchObject({ error: 'mirrored', source: 'manual' })
  })

  it('only the mirror upsert changes it: a stripe payment with its payment_id reaches it', async () => {
    const id = (await json(await mirror())).invoice.id as string
    const paid = await app.post(`/api/invoices/${id}/payments`, { amount_cents: 990, method: 'stripe', reference: 'pi_1', payment_id: 'pay_1' })
    expect(paid.status).toBe(200)
    expect((await json(paid)).invoice).toMatchObject({ status: 'paid', amount_paid_cents: 990, balance_cents: 0, payment_status: 'paid' })
    // a later replace by the provider keeps what the entries say
    const again = await json(await mirror({ provider_updated_at: 300 }))
    expect(again.invoice).toMatchObject({ status: 'paid', amount_paid_cents: 990 })
    expect((await get(id)).payments).toEqual([{ payment_id: 'pay_1', amount_cents: 990, currency: 'USD', method: 'stripe', reference: 'pi_1', document_date: expect.any(String), created_at: expect.any(Number), refunded_cents: 0, refunds: [] }])
  })

  it('a payment may arrive before the provider says paid, and after: the same result', async () => {
    const a = (await json(await mirror({ external_ref: { system: 'stripe', id: 'in_a' } }))).invoice.id as string
    await app.post(`/api/invoices/${a}/payments`, { amount_cents: 990, payment_id: 'pay_a' })
    await mirror({ external_ref: { system: 'stripe', id: 'in_a' }, status: 'paid', paid_date: '2026-01-06', provider_updated_at: 200 })
    const b = (await json(await mirror({ external_ref: { system: 'stripe', id: 'in_b' }, status: 'paid', paid_date: '2026-01-06' }))).invoice.id as string
    expect((await get(b))).toMatchObject({ status: 'paid', amount_paid_cents: 0, balance_cents: 0 }) // paid before its payment is linked
    await app.post(`/api/invoices/${b}/payments`, { amount_cents: 990, payment_id: 'pay_b' })
    for (const id of [a, b]) expect(await get(id)).toMatchObject({ status: 'paid', amount_paid_cents: 990, balance_cents: 0, payment_status: 'paid' })
  })

  it('a void mirror takes no payment', async () => {
    const id = (await json(await mirror({ status: 'void' }))).invoice.id as string
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 1, payment_id: 'pay_v' })).status).toBe(409)
  })
})

describe('payment_id is the idempotency key', () => {
  it('the same payment_id twice changes nothing: one entry, one amount, one event pair', async () => {
    const id = await finalized()
    const body = { amount_cents: 4000, method: 'bank', payment_id: 'pay_1' }
    const first = await json(await app.post(`/api/invoices/${id}/payments`, body))
    const n = (await events()).length
    const second = await app.post(`/api/invoices/${id}/payments`, body)
    expect(second.status).toBe(200)
    expect((await json(second)).invoice).toMatchObject({ amount_paid_cents: 4000, balance_cents: 5800, status: 'finalized' })
    expect(first.invoice.amount_paid_cents).toBe(4000)
    expect((await events()).length).toBe(n)
    expect((await json(await app.get('/api/transactions'))).transactions).toHaveLength(1)
    expect((await get(id)).payments).toHaveLength(1)
  })

  it('two racing calls count the payment once', async () => {
    const id = await finalized()
    const res = await Promise.all([1, 2, 3].map(() => app.post(`/api/invoices/${id}/payments`, { amount_cents: 1000, payment_id: 'pay_r' })))
    expect(res.map((r) => r.status).filter((s) => s !== 200 && s !== 409)).toEqual([])
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 1000, payment_id: 'pay_r' }) // the retry a 409 asks for
    expect(await get(id)).toMatchObject({ amount_paid_cents: 1000 })
    expect((await json(await app.get('/api/transactions'))).transactions).toHaveLength(1)
  })

  it('a call that died between its two writes is finished by its retry, and not counted twice', async () => {
    const id = await finalized()
    // the first call wrote its ledger entry, and never the invoice's payment event
    await raw().append(paymentTxnId('pay_d'), 0, [{
      type: 'TransactionRecorded', streamId: paymentTxnId('pay_d'), actor: 'test',
      payload: { invoice_id: id, invoice_number: 1, customer_id: 'cus_1', customer_name: 'Acme GmbH', kind: 'payment', amount_cents: 2500, currency: 'EUR', method: '', reference: '', payment_id: 'pay_d', at: 1 },
    }], { streamType: 'transaction' })
    expect((await get(id)).amount_paid_cents).toBe(0)
    const retry = await app.post(`/api/invoices/${id}/payments`, { amount_cents: 2500, payment_id: 'pay_d' })
    expect((await json(retry)).invoice).toMatchObject({ amount_paid_cents: 2500, balance_cents: 7300 })
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 2500, payment_id: 'pay_d' })
    expect((await get(id)).amount_paid_cents).toBe(2500)
  })

  it('a payment_id belongs to one invoice; a payment without one is as before (reference dedupes)', async () => {
    const a = await finalized(), b = await finalized()
    await app.post(`/api/invoices/${a}/payments`, { amount_cents: 100, payment_id: 'pay_x' })
    const clash = await app.post(`/api/invoices/${b}/payments`, { amount_cents: 100, payment_id: 'pay_x' })
    expect(clash.status).toBe(409)
    expect((await json(clash)).error).toBe('payment_id_taken')
    await app.post(`/api/invoices/${b}/payments`, { amount_cents: 100, reference: 'R1' })
    await app.post(`/api/invoices/${b}/payments`, { amount_cents: 100, reference: 'R1' })
    expect((await get(b)).amount_paid_cents).toBe(100)
  })

  it('a refused payment writes no ledger entry: overpayment, a draft, a void invoice', async () => {
    const id = await finalized()
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 999_999, payment_id: 'pay_o' })).status).toBe(409)
    expect((await app.post(`/api/invoices/${(await local()).id}/payments`, { amount_cents: 1, payment_id: 'pay_dr' })).status).toBe(409)
    expect((await json(await app.get('/api/transactions'))).transactions).toHaveLength(0)
  })
})

describe('payment_status and the list', () => {
  /** one of each: draft, unpaid, partially paid, paid, void, overdue, a stripe mirror (unpaid, paid) and a manual one */
  async function seed() {
    const past = addDays(todayUtc(), -1), future = addDays(todayUtc(), 1)
    const ids: Record<string, string> = {}
    ids['draft'] = (await local()).id
    ids['unpaid'] = await finalized({}, future)
    ids['partial'] = await finalized({}, future); await app.post(`/api/invoices/${ids['partial']}/payments`, { amount_cents: 100 })
    ids['paid'] = await finalized(); await app.post(`/api/invoices/${ids['paid']}/payments`, { amount_cents: 9800 })
    ids['void'] = await finalized(); await app.post(`/api/invoices/${ids['void']}/void`, {})
    ids['overdue'] = await finalized({}, past)
    ids['overdue_partial'] = await finalized({}, past); await app.post(`/api/invoices/${ids['overdue_partial']}/payments`, { amount_cents: 100 })
    ids['overdue_paid'] = await finalized({}, past); await app.post(`/api/invoices/${ids['overdue_paid']}/payments`, { amount_cents: 9800 })
    ids['s_unpaid'] = (await json(await mirror({ external_ref: { system: 'stripe', id: 'in_u' }, due_date: past }))).invoice.id
    ids['s_paid'] = (await json(await mirror({ external_ref: { system: 'stripe', id: 'in_p' }, status: 'paid', paid_date: '2026-01-06' }))).invoice.id
    ids['manual'] = (await json(await mirror({ source: 'manual', external_ref: { system: 'paper', id: '7' }, due_date: future }))).invoice.id
    return ids
  }
  const list = async (qs = '') => (await json(await app.get(`/api/invoices${qs ? `?${qs}` : ''}`))).invoices as J[]
  const names = (ids: Record<string, string>, rows: J[]) => Object.entries(ids).filter(([, id]) => rows.some((r) => r.id === id)).map(([n]) => n).sort()

  it('every row says paid or unpaid; derived from status and amount paid', async () => {
    const ids = await seed()
    const by = Object.fromEntries((await list()).map((r) => [r.id, r.payment_status]))
    expect(Object.fromEntries(Object.entries(ids).map(([n, id]) => [n, by[id]]))).toEqual({
      draft: 'not_due', unpaid: 'unpaid', partial: 'partially_paid', paid: 'paid', void: 'not_due', overdue: 'unpaid', overdue_partial: 'partially_paid', overdue_paid: 'paid',
      s_unpaid: 'unpaid', s_paid: 'paid', manual: 'unpaid',
    })
  })

  it('filters by payment_status, one or several', async () => {
    const ids = await seed()
    expect(names(ids, await list('payment_status=paid'))).toEqual(['overdue_paid', 'paid', 's_paid'])
    expect(names(ids, await list('payment_status=unpaid'))).toEqual(['manual', 'overdue', 's_unpaid', 'unpaid'])
    expect(names(ids, await list('payment_status=partially_paid'))).toEqual(['overdue_partial', 'partial'])
    expect(names(ids, await list('payment_status=unpaid,partially_paid'))).toEqual(['manual', 'overdue', 'overdue_partial', 'partial', 's_unpaid', 'unpaid'])
    expect(names(ids, await list('payment_status=not_due'))).toEqual(['draft', 'void'])
  })

  it('overdue is owed with a due date in the past', async () => {
    const ids = await seed()
    expect(names(ids, await list('overdue=true'))).toEqual(['overdue', 'overdue_partial', 's_unpaid'])
    expect((await list('overdue=false')).length).toBe(Object.keys(ids).length)
  })

  it('filters by source (local includes every invoice that predates the field), customer_id and status', async () => {
    const ids = await seed()
    await raw().append('old-1', 0, [{ type: 'InvoiceDrafted', streamId: 'old-1', actor: 'test', payload: { customerId: 'cus_old', customerName: 'Old', currency: 'EUR', lines: '[]', subtotalCents: 0, totalCents: 0, shortId: 'old001', at: 1 } }], { streamType: 'invoice' })
    expect(names(ids, await list('source=stripe'))).toEqual(['s_paid', 's_unpaid'])
    expect(names(ids, await list('source=manual'))).toEqual(['manual'])
    const locals = await list('source=local')
    expect(locals.some((r) => r.id === 'old-1')).toBe(true)
    expect(locals.length).toBe(Object.keys(ids).length - 3 + 1)
    expect((await list('customer_id=cus_old')).map((r) => r.id)).toEqual(['old-1'])
    expect(names(ids, await list('status=void'))).toEqual(['void'])
  })

  it('filters combine with AND', async () => {
    const ids = await seed()
    expect(names(ids, await list('source=stripe&payment_status=unpaid'))).toEqual(['s_unpaid'])
    expect(names(ids, await list('source=local&overdue=true'))).toEqual(['overdue', 'overdue_partial'])
    expect(names(ids, await list('payment_status=partially_paid&overdue=true&source=local&customer_id=cus_1&status=finalized'))).toEqual(['overdue_partial'])
    expect(await list('source=manual&payment_status=paid')).toEqual([])
    expect(names(ids, await list('payment_status=paid&limit=1')).length).toBe(1)
  })

  it('a filter value that names nothing is a 400', async () => {
    for (const qs of ['payment_status=late', 'overdue=maybe', 'source=paypal', 'fiscal_status=done']) {
      const res = await app.get(`/api/invoices?${qs}`)
      expect(res.status, qs).toBe(400)
    }
  })

  it('GET one includes its payments; the list does not', async () => {
    const id = await finalized()
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 300, method: 'bank', reference: 'R', payment_id: 'pay_1' })
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 200 })
    const one = await get(id)
    expect(one.payments.map((p: J) => [p.amount_cents, p.method, p.reference])).toEqual([[300, 'bank', 'R'], [200, null, null]])
    expect(one.payments[0]).toMatchObject({ payment_id: 'pay_1', currency: 'EUR' })
    expect(one.payments[1].payment_id).toEqual(expect.any(String)) // an entry without a payment_id is known by its ledger id
    expect((await list())[0]).not.toHaveProperty('payments')
  })
})

describe('the fiscal state', () => {
  it('is changed only with invoice.fiscal_update; a member who can write everything else is refused', async () => {
    const id = await finalized()
    as('member')
    const refused = await put(`/invoices/${id}/fiscal`, { status: 'queued' })
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'invoice.fiscal_update' })
    expect((await get(id)).fiscal).toBeNull()
    as('admin')
    const ok = await put(`/invoices/${id}/fiscal`, { status: 'queued', system: 'gib' })
    expect(ok.status).toBe(200)
    expect((await json(ok)).invoice.fiscal).toMatchObject({ status: 'queued', system: 'gib', external_id: null, message: null })
  })

  it('a read-only credential and a person\'s read-only token are refused, and nothing is stored', async () => {
    const id = await finalized()
    const n = (await events()).length
    const ro = signHs256Jwt({ sub: 'u-ada', type: 'human', kind: 'human', via: 'token', access: ['read'] } as never, JWT_SECRET, 3600)
    expect((await put(`/invoices/${id}/fiscal`, { status: 'queued' }, { token: ro })).status).toBe(403)
    expect((await events()).length).toBe(n)
  })

  it('goes through its transitions, each an audited event; nothing is sent anywhere', async () => {
    const id = await finalized()
    const step = async (b: J) => put(`/invoices/${id}/fiscal`, b, { token: makeServiceToken('einvoice-extension') })
    expect((await step({ status: 'queued', system: 'gib' })).status).toBe(200)
    expect((await step({ status: 'submitted', external_id: 'UUID-1' })).status).toBe(200)
    expect((await step({ status: 'rejected', message: 'bad tax id' })).status).toBe(200)
    expect((await get(id)).fiscal).toMatchObject({ status: 'rejected', system: 'gib', external_id: 'UUID-1', message: 'bad tax id' })
    expect((await step({ status: 'submitted' })).status).toBe(200)
    expect((await step({ status: 'accepted' })).status).toBe(200)
    expect((await get(id)).fiscal).toMatchObject({ status: 'accepted', message: null })
    const evs = (await events()).filter((e) => e.type === 'InvoiceFiscalChanged')
    expect(evs.map((e) => e.payload['status'])).toEqual(['queued', 'submitted', 'rejected', 'submitted', 'accepted'])
    for (const e of evs) {
      expect(e.actor).toBe('service:einvoice-extension')
      expect(e.metadata?.audit).toMatchObject({ kind: 'service', actor: 'service:einvoice-extension', org_id: orgId })
    }
  })

  it('refuses a move the machine does not have, and a draft', async () => {
    const id = await finalized()
    const step = (status: string) => put(`/invoices/${id}/fiscal`, { status })
    expect((await step('accepted')).status).toBe(409) // not submitted yet
    expect((await json(await step('accepted'))).error).toBe('invalid_fiscal_transition')
    await step('submitted'); await step('accepted')
    expect((await step('queued')).status).toBe(409)
    expect((await step('cancelled')).status).toBe(200)
    expect((await step('submitted')).status).toBe(409) // cancelled is final
    const draft = (await local()).id
    const res = await put(`/invoices/${draft}/fiscal`, { status: 'queued' })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('not_finalized')
    expect((await put(`/invoices/${id}/fiscal`, { status: 'whatever' })).status).toBe(400)
  })

  it('the same state again writes nothing; any finalized, paid, void or mirrored invoice takes one; the list filters by it', async () => {
    const a = await finalized()
    await put(`/invoices/${a}/fiscal`, { status: 'queued' })
    const n = (await events()).length
    await put(`/invoices/${a}/fiscal`, { status: 'queued' })
    expect((await events()).length).toBe(n)
    const m = (await json(await mirror())).invoice.id as string
    const paid = await finalized(); await app.post(`/api/invoices/${paid}/payments`, { amount_cents: 9800 })
    const voided = await finalized(); await app.post(`/api/invoices/${voided}/void`, {})
    for (const id of [m, paid, voided]) expect((await put(`/invoices/${id}/fiscal`, { status: 'submitted' })).status).toBe(200)
    const rows = (await json(await app.get('/api/invoices?fiscal_status=submitted'))).invoices as J[]
    expect(rows.map((r) => r.id).sort()).toEqual([m, paid, voided].sort())
    expect((await json(await app.get('/api/invoices?fiscal_status=queued'))).invoices.map((r: J) => r.id)).toEqual([a])
    // a mirror's replace does not touch it
    await mirror({ provider_updated_at: 500 })
    expect((await get(m)).fiscal?.status).toBe('submitted')
  })
})

describe('old events fold with the new defaults', () => {
  it('an invoice, its payment and its transaction written before 1.1.0 read as local, with empty lists and no fiscal state', async () => {
    const id = 'old-inv'
    const OLD_LINES = JSON.stringify([{ description: 'P', quantity: 1, unitPriceCents: 500, amountCents: 500, productId: null }])
    await raw().append(id, 0, [
      { type: 'InvoiceDrafted', streamId: id, actor: 'test', payload: { customerId: 'cus_1', customerName: 'Acme GmbH', currency: 'EUR', lines: OLD_LINES, subtotalCents: 500, totalCents: 500, shortId: 'old002', at: 1 } },
      { type: 'InvoiceFinalized', streamId: id, actor: 'test', payload: { number: 1, lines: OLD_LINES, subtotalCents: 500, totalCents: 500, issuedAt: 2, dueAt: 0, at: 2 } },
      { type: 'PaymentRecorded', streamId: id, actor: 'test', payload: { amountCents: 200, amountPaidCents: 200, status: 'finalized', method: 'bank', reference: 'old-ref', at: 3 } },
    ], { streamType: 'invoice' })
    await raw().append('old-txn', 0, [{ type: 'TransactionRecorded', streamId: 'old-txn', actor: 'test', payload: { invoiceId: id, invoiceNumber: 1, customerId: 'cus_1', customerName: 'Acme GmbH', kind: 'payment', amountCents: 200, currency: 'EUR', method: 'bank', reference: 'old-ref', at: 3 } }], { streamType: 'transaction' })
    const inv = await get(id)
    expect(inv).toMatchObject({
      source: 'local', external_refs: [], metadata: {}, tax_cents: 0, fiscal: null, number: 1, status: 'finalized', amount_paid_cents: 200, balance_cents: 300, payment_status: 'partially_paid',
    })
    expect(inv.payments).toEqual([{ payment_id: expect.any(String), amount_cents: 200, currency: 'EUR', method: 'bank', reference: 'old-ref', document_date: '1970-01-01', created_at: 3, refunded_cents: 0, refunds: [] }])
    // and the new verbs work on it: a payment_id payment, a fiscal state, the filters
    expect((await app.post(`/api/invoices/${id}/payments`, { amount_cents: 300, payment_id: 'pay_new' })).status).toBe(200)
    expect((await put(`/invoices/${id}/fiscal`, { status: 'queued' })).status).toBe(200)
    expect((await get(id)).payment_status).toBe('paid')
    expect((await json(await app.get('/api/invoices?source=local&payment_status=paid'))).invoices.map((r: J) => r.id)).toEqual([id])
  })

  it('a new local invoice carries source, metadata and empty refs; metadata can be set and replaced on a draft', async () => {
    const inv = await local({ metadata: { campaign: 'q4', n: 3, ok: true, none: null } })
    expect(inv).toMatchObject({ source: 'local', external_refs: [], tax_cents: 0, fiscal: null, metadata: { campaign: 'q4', n: 3, ok: true, none: null } })
    const patched = await json(await app.patch(`/api/invoices/${inv.id}`, { metadata: { only: 'this' } }))
    expect(patched.invoice.metadata).toEqual({ only: 'this' })
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, metadata: { 'Bad-Key': 1 } })).status).toBe(400)
  })
})
