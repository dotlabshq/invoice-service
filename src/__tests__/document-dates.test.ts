/**
 * invoice-service 2.0 (workspace ADR 0010): one `document_date` per document, calendar days everywhere, the old ms
 * inputs for one release, and events written before folding to days.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { assertDocumentDateContract, type ContractRecord } from '@baseworks/core/testing'
import { readInvoices } from '@baseworks/invoice/projections'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
const json = async (res: Response) => (await res.json()) as J
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => { restore(); vi.useRealTimers() })

const LINES = [{ description: 'Postgres', quantity: 1, unit_price_cents: 1000 }]
const draft = async (o: J = {}) => (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, ...o }))).invoice as J
const act = async (id: string, what: string, body: J = {}) => { const res = await app.post(`/api/invoices/${id}/${what}`, body); return { status: res.status, body: await json(res) } }
const issue = async (body: J = {}) => (await act((await draft()).id, 'finalize', body)).body['invoice'] as J
const get = async (id: string) => (await json(await app.get(`/api/invoices/${id}`))).invoice as J
const list = async (qs = '') => (await json(await app.get(`/api/invoices?limit=500${qs ? `&${qs}` : ''}`))).invoices as J[]
const payments = async (qs = '') => (await json(await app.get(`/api/transactions${qs ? `?${qs}` : ''}`))).transactions as J[]
const mirror = async (o: J = {}) => {
  const res = await app.put('/api/invoices/mirror', {
    source: 'stripe', external_ref: { system: 'stripe', id: 'in_1' }, customer_id: 'cus_1', currency: 'EUR',
    lines: [{ description: 'x', quantity: 1, unit_price_cents: 1000, amount_cents: 1000 }], subtotal_cents: 1000, tax_cents: 0, total_cents: 1000,
    status: 'finalized', provider_updated_at: 1, ...o,
  })
  return { status: res.status, body: await json(res) }
}
const at = (day: string, time = '12:00:00') => Date.parse(`${day}T${time}Z`)
const today = todayUtc()

describe('the document date contract', () => {
  it('holds', async () => {
    let series = 0
    // The contract creates a later day first. Numbers and dates rise together inside a series, so each record takes a
    // series of its own: the rule is tested in numbering.test.ts.
    const create = async ({ document_date }: { document_date?: string }): Promise<ContractRecord> => {
      const prefix = `C${String(++series).padStart(2, '0')}`
      expect((await app.put('/api/settings/numbering', { prefix, digits: 4, yearly: true })).status).toBe(200)
      const d = await draft()
      const res = await act(d.id, 'finalize', document_date === undefined ? {} : { document_date })
      if (res.status !== 200) throw Object.assign(new Error(JSON.stringify(res.body)), { status: res.status })
      return res.body['invoice'] as ContractRecord
    }
    // a draft is not yet a document with a date: a refused finalize leaves one, so the list is of what was issued
    const window = async (w: { from?: string; to?: string }) => (await list([w.from ? `from=${w.from}` : '', w.to ? `to=${w.to}` : ''].filter(Boolean).join('&')))
      .filter((i) => i.status !== 'draft') as ContractRecord[]

    // The test's back door: no event of the service changes `created_at`, so the read model learns one more rule.
    const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId })
    await client.putProjection({ ...readInvoices.def, on: { ...readInvoices.def.on, TestCreatedAtSet: { op: 'upsert', set: { created_at: '$.created_at' } } } })

    await assertDocumentDateContract({
      create,
      list: window,
      read_period: async (p) => (await window(p)).map((i) => ({ ...i, updated_at: 0 })).map(({ id, document_date, ...rest }) => ({ id, document_date, total: (rest as J)['total_cents'] })),
      set_created_at: async (id, created_at) => {
        const { version } = await raw().streamVersion(id)
        await raw().append(id, version, [{ type: 'TestCreatedAtSet', streamId: id, actor: 'test', payload: { created_at } }], { streamType: 'invoice' })
      },
    }, { order: 'desc', is_refusal: (e) => (e as { status?: number }).status === 400 })
  }, 60_000)
})

describe('finalize, pay, void', () => {
  it('takes document_date and due_date as days; today (UTC) without one; answers carry only the new names', async () => {
    const inv = await issue({ document_date: '2026-03-05', due_date: '2030-01-01' })
    expect(inv).toMatchObject({ document_date: '2026-03-05', due_date: '2030-01-01', paid_date: null, void_date: null, void_reason: null })
    for (const old of ['issued_at', 'due_at', 'paid_at', 'voided_at']) expect(inv).not.toHaveProperty(old)
    expect(await draft()).toMatchObject({ document_date: null, due_date: null })
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(at('2027-02-01', '23:59:59'))
    expect(await issue()).toMatchObject({ document_date: '2027-02-01', due_date: null })
  })

  it('refuses a future document date, a day that does not exist and a time', async () => {
    const d = await draft()
    for (const bad of [{ document_date: addDays(today, 1) }, { document_date: '2026-02-30' }, { document_date: '2026-03-05T10:00:00Z' }, { due_date: '2026-13-01' }, { issued_at: at(addDays(today, 2)) }]) {
      expect((await act(d.id, 'finalize', bad)).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await get(d.id)).status).toBe('draft')
  })

  it('reads the old ms names as UTC days for this release, never together with the new ones', async () => {
    expect(await issue({ issued_at: at('2026-03-05', '23:59:59'), due_at: at('2026-04-05', '00:00:00') })).toMatchObject({ document_date: '2026-03-05', due_date: '2026-04-05' })
    expect(await issue({ issued_at: at('2026-03-06'), due_at: 0 })).toMatchObject({ due_date: null })
    const d = await draft()
    for (const both of [{ document_date: '2026-03-07', issued_at: at('2026-03-07') }, { due_date: '2026-03-07', due_at: 5 }]) {
      const res = await act(d.id, 'finalize', both)
      expect([res.status, res.body['error']]).toEqual([400, 'bad_request'])
    }
  })

  it('a payment has a document date, and the settling one gives the paid date', async () => {
    const inv = await issue({ document_date: '2026-03-01' })
    await act(inv.id, 'payments', { amount_cents: 400, document_date: '2026-03-10', reference: 'a' })
    expect((await get(inv.id)).paid_date).toBeNull()
    expect((await act(inv.id, 'payments', { amount_cents: 600, document_date: addDays(today, 1) })).status).toBe(400)
    await act(inv.id, 'payments', { amount_cents: 600, document_date: '2026-03-08', reference: 'b' })
    const paid = await get(inv.id)
    expect(paid).toMatchObject({ status: 'paid', paid_date: '2026-03-08' })
    expect(paid.payments.map((p: J) => p.document_date)).toEqual(['2026-03-08', '2026-03-10'])
    expect((await payments()).map((t) => t.document_date)).toEqual(['2026-03-10', '2026-03-08'])
    expect((await payments('from=2026-03-09&to=2026-03-10')).map((t) => t.reference)).toEqual(['a'])
    expect(((await json(await app.get(`/api/invoices/${inv.id}/payments?to=2026-03-08`))).transactions as J[]).map((t) => t.reference)).toEqual(['b'])
    const other = await issue({ document_date: '2026-03-01' })
    await act(other.id, 'payments', { amount_cents: 1000 })
    expect(await get(other.id)).toMatchObject({ paid_date: today })
  })

  it('a payment_id retry keeps the day of the first', async () => {
    const inv = await issue({ document_date: '2026-03-01' })
    await act(inv.id, 'payments', { amount_cents: 1000, payment_id: 'p1', document_date: '2026-03-02' })
    await act(inv.id, 'payments', { amount_cents: 1000, payment_id: 'p1', document_date: '2026-03-09' })
    expect(await get(inv.id)).toMatchObject({ paid_date: '2026-03-02', amount_paid_cents: 1000 })
  })

  it('a void has a date and shows it with the reason', async () => {
    const a = await issue({ document_date: '2026-03-01' }), b = await issue({ document_date: '2026-03-01' })
    expect((await act(a.id, 'void', { void_date: addDays(today, 1) })).status).toBe(400)
    expect((await act(a.id, 'void', { reason: 'wrong customer', void_date: '2026-03-04' })).body['invoice']).toMatchObject({ status: 'void', void_date: '2026-03-04', void_reason: 'wrong customer' })
    expect((await act(b.id, 'void')).body['invoice']).toMatchObject({ void_date: today, void_reason: null })
  })

  it('overdue is a due date before today', async () => {
    const late = await issue({ document_date: addDays(today, -5), due_date: addDays(today, -1) })
    await issue({ due_date: today })
    await issue()
    expect((await list('overdue=true')).map((i) => i.id)).toEqual([late.id])
  })
})

describe('mirrors say days', () => {
  it('takes and answers the same names as local invoices', async () => {
    const { body } = await mirror({ document_date: '2026-03-01', due_date: '2026-03-31', paid_date: '2026-03-02', status: 'paid' })
    expect(body['invoice']).toMatchObject({ document_date: '2026-03-01', due_date: '2026-03-31', paid_date: '2026-03-02', void_date: null, number: null, display_number: null })
    const gone = await mirror({ external_ref: { system: 'stripe', id: 'in_2' }, document_date: '2026-03-01', status: 'void', void_date: '2026-03-05' })
    expect(gone.body['invoice']).toMatchObject({ void_date: '2026-03-05' })
  })

  it('reads the old ms names for this release; the same document again writes nothing', async () => {
    const old = { issued_at: at('2026-03-01'), due_at: at('2026-03-31'), paid_at: at('2026-03-02'), voided_at: 0, status: 'paid' }
    const first = await mirror(old)
    expect(first.body['invoice']).toMatchObject({ document_date: '2026-03-01', due_date: '2026-03-31', paid_date: '2026-03-02' })
    const events = async () => (await raw().readStream(first.body['invoice'].id)).length
    const before = await events()
    await mirror(old)
    await mirror({ document_date: '2026-03-01', due_date: '2026-03-31', paid_date: '2026-03-02', status: 'paid' })
    expect(await events()).toBe(before)
  })

  it('needs a date, never both names, never a future one', async () => {
    expect((await mirror()).status).toBe(400)
    expect((await mirror({ document_date: '2026-03-01', issued_at: 1 })).status).toBe(400)
    expect((await mirror({ document_date: addDays(today, 1) })).status).toBe(400)
  })

  it('a mirror paid by a linked payment takes its day', async () => {
    const m = (await mirror({ document_date: '2026-03-01' })).body['invoice']
    await act(m.id, 'payments', { amount_cents: 1000, payment_id: 'p9', document_date: '2026-03-03' })
    expect(await get(m.id)).toMatchObject({ status: 'paid', paid_date: '2026-03-03' })
    // the provider calls it paid without a day: the payment's stays
    await mirror({ document_date: '2026-03-01', status: 'paid', provider_updated_at: 2 })
    expect((await get(m.id)).paid_date).toBe('2026-03-03')
  })
})

describe('lists: from / to, newest first by (document_date, created_at, id)', () => {
  const LINE = JSON.stringify([{ description: 'P', quantity: 1, unit_price_cents: 1000, amount_cents: 1000 }])
  /** An invoice as written before 2.0: epoch millis, no days. */
  async function old(id: string, number: number, issued_at: number, created_at: number, extra: Array<{ type: string; payload: J }> = []) {
    const events = [
      { type: 'InvoiceDrafted', payload: { customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'EUR', lines: LINE, subtotal_cents: 1000, total_cents: 1000, short_id: `s-${id}`, at: created_at } },
      { type: 'InvoiceFinalized', payload: { number, lines: LINE, subtotal_cents: 1000, total_cents: 1000, issued_at, due_at: issued_at + 86_400_000, at: created_at } },
      ...extra,
    ]
    await raw().append(id, 0, events.map((e) => ({ ...e, streamId: id, actor: 'test' })), { streamType: 'invoice' })
  }

  it('puts old and new invoices in one order, drafts first, and pages through them', async () => {
    // two old ones on one day: the later instant was created first, so created_at must decide
    await old('o-a', 1, at('2026-03-02', '20:00:00'), 100)
    await old('o-b', 2, at('2026-03-02', '08:00:00'), 200)
    await old('o-c', 3, at('2026-03-04'), 300)
    const n = await issue({ document_date: '2026-03-04' })
    await app.put('/api/settings/numbering', { prefix: 'NEW', digits: 4, yearly: false })
    const m = await issue({ document_date: '2026-03-03' })
    const d = await draft()
    const want = [d.id, n.id, 'o-c', m.id, 'o-b', 'o-a']
    expect((await list()).map((i) => i.id)).toEqual(want)
    for (const limit of [1, 2, 4]) {
      const seen: string[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page: J = await json(await app.get(`/api/invoices?limit=${limit}&offset=${offset}`))
        seen.push(...(page['invoices'] as J[]).map((i) => i.id))
        offset = page['next_offset'] as number | null
      }
      expect(seen, `limit ${limit}`).toEqual(want)
    }
    expect((await list('from=2026-03-02&to=2026-03-02')).map((i) => i.id)).toEqual(['o-b', 'o-a'])
    expect((await list('from=2026-03-03')).map((i) => i.id)).toEqual([n.id, 'o-c', m.id])
    expect((await list('to=2026-03-03')).map((i) => i.id)).toEqual([m.id, 'o-b', 'o-a'])
    expect((await list('to=2026-03-03&status=finalized&overdue=true')).map((i) => i.id)).toEqual(['o-b', 'o-a'])
  })

  it('refuses a window that is not one', async () => {
    for (const qs of ['from=2026-03-02&to=2026-03-01', 'from=yesterday', 'to=2026-02-30', 'from=']) {
      expect((await app.get(`/api/invoices?${qs}`)).status, qs).toBe(400)
      expect((await app.get(`/api/transactions?${qs}`)).status, qs).toBe(400)
    }
  })

  it('old events read as days: issued and due, a payment, the paid date, a void with its reason', async () => {
    await old('o-paid', 1, at('2026-03-02', '23:30:00'), 100, [{ type: 'PaymentRecorded', payload: { amountCents: 1000, amountPaidCents: 1000, status: 'paid', method: 'bank', reference: 'r', at: at('2026-03-09') } }])
    await raw().append('o-txn', 0, [{ type: 'TransactionRecorded', streamId: 'o-txn', actor: 'test', payload: { invoice_id: 'o-paid', invoice_number: 1, customer_id: 'cus_1', customer_name: 'Acme GmbH', kind: 'payment', amount_cents: 1000, currency: 'EUR', method: 'bank', reference: 'r', at: at('2026-03-09') } }], { streamType: 'transaction' })
    await old('o-void', 2, at('2026-03-03'), 200, [{ type: 'InvoiceVoided', payload: { reason: 'twice', at: at('2026-03-07') } }])
    expect(await get('o-paid')).toMatchObject({ document_date: '2026-03-02', due_date: '2026-03-03', paid_date: '2026-03-09' })
    expect((await get('o-paid')).payments).toEqual([expect.objectContaining({ document_date: '2026-03-09' })])
    expect(await get('o-void')).toMatchObject({ document_date: '2026-03-03', void_date: '2026-03-07', void_reason: 'twice' })
    expect((await list()).map((i) => [i.id, i.paid_date, i.void_date])).toEqual([['o-void', null, '2026-03-07'], ['o-paid', '2026-03-09', null]])
    await issue({ document_date: '2026-03-04' })
    await act((await list('from=2026-03-04'))[0]!.id, 'payments', { amount_cents: 1000, document_date: '2026-03-05' })
    expect((await payments()).map((t) => t.document_date)).toEqual(['2026-03-09', '2026-03-05'])
    expect((await payments('from=2026-03-09')).map((t) => t.id)).toEqual(['o-txn'])
  })
})
