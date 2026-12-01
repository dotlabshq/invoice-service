/**
 * invoice-service 0.3.0: payload fields are snake_case (`customer_id`, not `customerId`), and so are the lines
 * inside `lines`. History is not rewritten, so the log holds both spellings; foldbase reads a snake_case path from a
 * camelCase payload when the snake_case key is absent, and the store, which parses `lines` itself, reads both. For
 * every event type: an old-shaped event appended raw and a new one written through the store fold into the same row;
 * the service carries on from an old-shaped invoice; the wire answers snake_case only and still reads camelCase bodies.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'
import { snake } from '../store.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => restoreOrg())

const json = async <T = Record<string, any>>(res: Response) => (await res.json()) as T
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
let n = 0
const uid = (p: string) => `${p}-${++n}-${Math.random().toString(36).slice(2, 8)}`
const append = (stream: string, version: number, type: string, payload: Record<string, unknown>, streamType = 'invoice') =>
  raw().append(stream, version, [{ type, streamId: stream, actor: 'test', payload }], { streamType })

const OLD_LINES = JSON.stringify([{ description: 'Postgres', quantity: 2, unitPriceCents: 4900, amountCents: 9800, productId: null }])
const NEW_LINES = JSON.stringify([{ description: 'Postgres', quantity: 2, unit_price_cents: 4900, amount_cents: 9800, product_id: null }])

/** An invoice as an older release wrote it: camelCase. */
const OLD_DRAFT = (o: Record<string, unknown> = {}) => ({ customerId: 'cus_1', customerName: 'Acme GmbH', currency: 'EUR', lines: OLD_LINES, subtotalCents: 9800, totalCents: 9800, shortId: 'sh0001', at: 5, ...o })
/** The same as 0.3.0 writes it. */
const NEW_DRAFT = (o: Record<string, unknown> = {}) => ({ customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'EUR', lines: NEW_LINES, subtotal_cents: 9800, total_cents: 9800, short_id: 'sh0002', at: 5, ...o })
const view = ({ id: _i, short_id: _s, updated_at: _u, payments: _p, ...c }: Record<string, any>) => c
const get = async (id: string) => (await json<{ invoice: Record<string, any> }>(await app.get(`/invoices/${id}`))).invoice

describe('every event type folds the same in either spelling', () => {
  it('InvoiceDrafted: customer_id, customer_name, totals, short_id, and the lines', async () => {
    const a = uid('i'), b = uid('i')
    await append(a, 0, 'InvoiceDrafted', OLD_DRAFT())
    await append(b, 0, 'InvoiceDrafted', NEW_DRAFT())
    const ra = await get(a), rb = await get(b)
    expect(view(ra)).toEqual(view(rb))
    expect(ra).toMatchObject({ short_id: 'sh0001', customer_id: 'cus_1', customer_name: 'Acme GmbH', subtotal_cents: 9800, total_cents: 9800, status: 'draft', created_at: 5 })
    expect(ra.lines[0]).toEqual({ description: 'Postgres', quantity: 2, unit_price_cents: 4900, amount_cents: 9800, product_id: null })
    expect(rb['short_id']).toBe('sh0002')
    // and through the store
    const made = await json<{ invoice: Record<string, any> }>(await app.post('/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'Postgres', quantity: 2, unit_price_cents: 4900 }] }))
    expect(view({ ...made.invoice, created_at: 5 })).toEqual(view(rb))
  })

  it('InvoiceUpdated: an old-shaped update then a new one, on one stream', async () => {
    const id = uid('i')
    await append(id, 0, 'InvoiceDrafted', OLD_DRAFT())
    await append(id, 1, 'InvoiceUpdated', { customerId: 'cus_2', customerName: 'Beta', lines: OLD_LINES, subtotalCents: 1, totalCents: 1, at: 6 })
    expect(await get(id)).toMatchObject({ customer_id: 'cus_2', customer_name: 'Beta', subtotal_cents: 1, total_cents: 1 })
    const res = await app.patch(`/invoices/${id}`, { lines: [{ description: 'x', quantity: 3, unit_price_cents: 100 }] })
    expect(res.status).toBe(200)
    expect(await get(id)).toMatchObject({ customer_id: 'cus_2', subtotal_cents: 300 })
    await append(id, 3, 'InvoiceUpdated', { customerId: 'cus_3', customerName: 'Gamma', lines: OLD_LINES, subtotalCents: 9800, totalCents: 9800, at: 7 })
    expect(await get(id)).toMatchObject({ customer_id: 'cus_3', total_cents: 9800 })
  })

  it('InvoiceFinalized: number, issued_at, due_at', async () => {
    const a = uid('i'), b = uid('i')
    await append(a, 0, 'InvoiceDrafted', OLD_DRAFT())
    await append(a, 1, 'InvoiceFinalized', { number: 1, lines: OLD_LINES, subtotalCents: 9800, totalCents: 9800, issuedAt: 10, dueAt: 20, at: 10 })
    await append(b, 0, 'InvoiceDrafted', NEW_DRAFT())
    await append(b, 1, 'InvoiceFinalized', { number: 2, lines: NEW_LINES, subtotal_cents: 9800, total_cents: 9800, issued_at: 10, due_at: 20, at: 10 })
    const ra = await get(a), rb = await get(b)
    expect(ra).toMatchObject({ number: 1, status: 'finalized', document_date: '1970-01-01', due_date: '1970-01-01', total_cents: 9800 })
    expect(view({ ...ra, number: 0, number_text: '', display_number: '' })).toEqual(view({ ...rb, number: 0, number_text: '', display_number: '' }))
  })

  it('PaymentRecorded and InvoiceVoided: the running total and the status', async () => {
    const a = uid('i'), b = uid('i')
    for (const [id, draft] of [[a, OLD_DRAFT()], [b, OLD_DRAFT({ shortId: 'sh0009' })]] as const) {
      await append(id, 0, 'InvoiceDrafted', draft)
      await append(id, 1, 'InvoiceFinalized', { number: id === a ? 1 : 2, lines: OLD_LINES, subtotalCents: 9800, totalCents: 9800, issuedAt: 10, dueAt: 0, at: 10 })
    }
    await append(a, 2, 'PaymentRecorded', { amountCents: 4000, amountPaidCents: 4000, status: 'finalized', method: 'bank', reference: 'r1', at: 11 })
    expect(await get(a)).toMatchObject({ amount_paid_cents: 4000, balance_cents: 5800, status: 'finalized' })
    await append(a, 3, 'PaymentRecorded', { amount_cents: 5800, amount_paid_cents: 9800, status: 'paid', method: '', reference: '', at: 12 })
    expect(await get(a)).toMatchObject({ amount_paid_cents: 9800, balance_cents: 0, status: 'paid' })
    await append(b, 2, 'InvoiceVoided', { reason: 'oops', at: 12 })
    expect((await get(b)).status).toBe('void')
  })

  it('TransactionRecorded: invoice_id, invoice_number, customer, amount', async () => {
    const a = uid('t'), b = uid('t')
    await append(a, 0, 'TransactionRecorded', { invoiceId: 'inv-1', invoiceNumber: 3, customerId: 'cus_1', customerName: 'Acme', kind: 'payment', amountCents: 700, currency: 'EUR', method: 'bank', reference: 'r', at: 5 }, 'transaction')
    await append(b, 0, 'TransactionRecorded', { invoice_id: 'inv-1', invoice_number: 3, customer_id: 'cus_1', customer_name: 'Acme', kind: 'payment', amount_cents: 700, currency: 'EUR', method: 'bank', reference: 'r', at: 5 }, 'transaction')
    const { transactions } = await json<{ transactions: Array<Record<string, any>> }>(await app.get('/transactions'))
    const strip = ({ id: _i, ...t }: Record<string, any>) => t
    expect(transactions).toHaveLength(2)
    expect(strip(transactions[0]!)).toEqual(strip(transactions[1]!))
    expect(transactions[0]).toMatchObject({ invoice_id: 'inv-1', invoice_number: 3, customer_id: 'cus_1', amount_cents: 700 })
    expect((await json<{ transactions: unknown[] }>(await app.get('/invoices/inv-1/payments'))).transactions).toBeDefined
  })
})

describe('the service carries on from an old-shaped invoice', () => {
  it('finalizing a draft with old-shaped lines writes new-shaped lines and the same totals; payments follow', async () => {
    const id = uid('i')
    await append(id, 0, 'InvoiceDrafted', OLD_DRAFT())
    const fin = await app.post(`/invoices/${id}/finalize`, {})
    expect(fin.status).toBe(200)
    const stored = (await raw().readStream(id) as unknown as Array<{ type: string; payload: Record<string, any> }>).at(-1)!
    expect(stored.type).toBe('InvoiceFinalized')
    expect(Object.keys(stored.payload).sort()).toEqual(['at', 'document_date', 'external_number', 'lines', 'number', 'number_text', 'series_key', 'subtotal_cents', 'total_cents'])
    expect(JSON.parse(stored.payload['lines'])).toEqual(JSON.parse(NEW_LINES))
    const paid = await app.post(`/invoices/${id}/payments`, { amount_cents: 9800, method: 'bank' })
    expect(paid.status).toBe(200)
    expect((await json<{ invoice: Record<string, any> }>(paid)).invoice).toMatchObject({ status: 'paid', balance_cents: 0 })
  })

  it('editing an old-shaped draft, and paying an old-shaped finalized one, work', async () => {
    const d = uid('i'), f = uid('i')
    await append(d, 0, 'InvoiceDrafted', OLD_DRAFT())
    expect((await app.patch(`/invoices/${d}`, { customer_id: 'cus_1' })).status).toBe(200)
    expect((await get(d)).lines[0]).toEqual(JSON.parse(NEW_LINES)[0])
    await append(f, 0, 'InvoiceDrafted', OLD_DRAFT({ shortId: 'sh0003' }))
    await append(f, 1, 'InvoiceFinalized', { number: 1, lines: OLD_LINES, subtotalCents: 9800, totalCents: 9800, issuedAt: 1, dueAt: 0, at: 1 })
    expect((await app.post(`/invoices/${f}/payments`, { amount_cents: 100 })).status).toBe(200)
    expect((await app.post(`/invoices/${f}/finalize`, {})).status).toBe(409)
  })

  it('snake(): camelCase keys become snake_case, snake_case keys stay, both present: the snake_case one', () => {
    expect(snake({ unitPriceCents: 1, amountCents: 2, productId: 'p', description: 'd' })).toEqual({ unit_price_cents: 1, amount_cents: 2, product_id: 'p', description: 'd' })
    expect(snake({ unit_price_cents: 1 })).toEqual({ unit_price_cents: 1 })
    expect(snake({ amountCents: 1, amount_cents: 2 })).toEqual({ amount_cents: 2 })
    expect(snake({})).toEqual({})
  })
})

describe('the wire is snake_case', () => {
  const keys = (v: unknown): string[] => Array.isArray(v) ? v.flatMap(keys) : v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []
  it('answers carry no camelCase name, at any depth', async () => {
    const made = await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 100, product_id: 'p' }] }))
    const id = made['invoice'].id
    await app.post(`/api/invoices/${id}/finalize`, { due_at: 5 })
    await app.post(`/api/invoices/${id}/payments`, { amount_cents: 40 })
    const bodies = [made, await json(await app.get(`/api/invoices/${id}`)), await json(await app.get('/api/invoices')), await json(await app.get('/api/transactions')), await json(await app.get(`/api/invoices/${id}/payments`))]
    for (const b of bodies) expect(keys(b).filter((k) => /[A-Z]/.test(k))).toEqual([])
    expect(made['invoice']).toMatchObject({ short_id: expect.any(String), customer_id: 'cus_1', total_cents: 100 })
  })

  it('a caller still on camelCase is read the way it meant, and answered in snake_case', async () => {
    const made = await app.post('/api/invoices', { customerId: 'cus_1', currency: 'EUR', lines: [{ description: 'x', quantity: 2, unitPriceCents: 250, productId: 'p' }] })
    expect(made.status).toBe(201)
    const inv = (await json<{ invoice: Record<string, any> }>(made)).invoice
    expect(inv).toMatchObject({ customer_id: 'cus_1', subtotal_cents: 500 })
    expect(inv.lines[0]).toEqual({ description: 'x', quantity: 2, unit_price_cents: 250, amount_cents: 500, product_id: 'p' })
    expect((await app.post(`/api/invoices/${inv.id}/finalize`, { issuedAt: Date.UTC(2026, 0, 7), dueAt: Date.UTC(2026, 1, 9) })).status).toBe(200)
    expect(await get(inv.id)).toMatchObject({ document_date: '2026-01-07', due_date: '2026-02-09' })
    const paid = await app.post(`/api/invoices/${inv.id}/payments`, { amountCents: 500, method: 'stripe', reference: 'pi_1' })
    expect((await json<{ invoice: Record<string, any> }>(paid)).invoice).toMatchObject({ status: 'paid', amount_paid_cents: 500 })
    expect((await app.patch(`/api/invoices/${inv.id}`, { customerId: 'cus_1' })).status).toBe(409)
  })

  it('the new name wins when both are sent', async () => {
    const made = await app.post('/api/invoices', { customer_id: 'cus_1', customerId: 'cus_ghost', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 5, unitPriceCents: 9 }] })
    expect(made.status).toBe(201)
    expect((await json<{ invoice: Record<string, any> }>(made)).invoice).toMatchObject({ customer_id: 'cus_1', subtotal_cents: 5 })
  })

  it('a body that is neither is a 400, and writes nothing', async () => {
    const before = (await raw().readAll({ limit: 100_000 })).length
    expect((await app.post('/api/invoices', { currency: 'EUR', lines: [{ description: 'x', quantity: 1 }] })).status).toBe(400)
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 1.5 }] })).status).toBe(400)
    expect((await raw().readAll({ limit: 100_000 })).length).toBe(before)
  })
})

// ── nothing in src still speaks the old names ────────────────────────────────
// Not read: the GraphQL schema of the client (camelCase is that contract's own), compat.ts, where the old names are the
// point, and cli.ts, where `opts.customerId` is the name commander gives `--customer-id`.

const here = dirname(fileURLToPath(import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? (f === '__tests__' || f === 'node_modules' || f === 'dist' ? [] : walk(p)) : p.endsWith('.ts') ? [p] : []
  })

describe('the source is snake_case', () => {
  const OLDNAMES = new RegExp(
    String.raw`\.(userId|orgId|orgRole|scopeId|tokenType|requestId|realmToken)\b` +
    String.raw`|get\('(orgId|orgRole|scopeId|requestId|realmToken)'\)` +
    String.raw`|\.(customerId|customerName|shortId|subtotalCents|totalCents|amountPaidCents|balanceCents|issuedAt|dueAt|createdAt|amountCents|unitPriceCents|productId|invoiceId|invoiceNumber)\b` +
    String.raw`|[Hh]eader\('[Aa]uthorization'\)|headers\.get\('[Aa]uthorization'\)`,
  )
  const files = [
    ...walk(resolve(here, '..')),
    ...walk(resolve(here, '../../clients/ts/src')).filter((f) => !f.endsWith('graphql.ts') && !f.endsWith('compat.ts') && !f.endsWith('cli.ts')),
  ]
  it.each(files.map((f) => [f.slice(resolve(here, '../..').length + 1), f] as const))('%s', (_n, f) => {
    const hits = readFileSync(f, 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLDNAMES.test(l) && !/deprecated/i.test(l))
    expect(hits).toEqual([])
  })
})
