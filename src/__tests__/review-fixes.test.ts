/**
 * invoice-service 2.0, review fixes: fencing of claims, claims given back, legacy number-0 invoices, moving an external
 * number, the order of dates between documents, every payment read, the year of `next`.
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { addDays, todayUtc } from '@baseworks/core/document-date'
import { bootTestFoldBase, fakeOrgService, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { createApp, registerDefinitions } from '../app.js'

type J = Record<string, any>
let fb: TestFoldBase
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined
let app: ReturnType<typeof createApp>
const realFetch = globalThis.fetch
/** Runs just before the `skip`+1th write to the stream it names reaches foldbase (the claim is the first, its confirmation the second). */
let hook: { stream: string; skip: number; run: () => Promise<unknown> } | null = null

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  hook = null
  const intercept = (async (input: string | URL | Request, init?: RequestInit) => {
    if (hook && init?.method === 'POST' && String(input).endsWith(`/v1/streams/${hook.stream}`)) {
      if (hook.skip > 0) hook.skip--
      else { const h = hook; hook = null; await h.run() }
    }
    return realFetch(input as never, init)
  }) as typeof fetch
  const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused', fetch: intercept })
  await registerDefinitions(client)
  process.env['INVOICE_PERMISSION_CACHE_SECONDS'] = '0'
  app = createApp(client, 'http://org.test', 'http://customers.test', { claim_lease_ms: 200 }) // a short lease: a stalled write outlives it
  restore = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => { restore?.(); restore = undefined })

const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const stream = async (id: string) => (await raw().readStream(id)) as unknown as Array<{ type: string; actor?: string; payload: J }>
async function call(method: string, path: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://localhost/api${path}`, {
    method, headers: { Authorization: `Bearer ${makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: res.status, body: (await res.json().catch(() => ({}))) as J }
}
const LINES = [{ description: 'Postgres', quantity: 2, unit_price_cents: 4900 }]
const draft = async (o: J = {}) => (await call('POST', '/invoices', { customer_id: 'cus_1', currency: 'TRY', lines: LINES, ...o })).body['invoice'] as J
const finalize = (id: string, o: J = {}) => call('POST', `/invoices/${id}/finalize`, o)
const finalized = async (o: J = {}, f: J = {}) => (await finalize((await draft(o)).id, f)).body['invoice'] as J
const get = async (id: string) => (await call('GET', `/invoices/${id}`)).body['invoice'] as J
const setNumber = (id: string, external_number: unknown, from_invoice_id?: string) => call('PUT', `/invoices/${id}/external-number`, { external_number, ...(from_invoice_id ? { from_invoice_id } : {}) })
const counterStream = (key: string, n: number) => `num-${createHash('sha256').update(`${key}\u0000${n}`).digest('hex').slice(0, 40)}`
const externalStream = (ext: string) => `ext-${createHash('sha256').update(ext).digest('hex').slice(0, 40)}`
const holders = async (ext: string) => ((await call('GET', `/invoices?external_number=${ext}`)).body['invoices'] as J[]).map((i) => i['id'])

describe('fencing: a claim whose lease ran out while its write was stalled is lost, and the write does not happen', () => {
  it('internal number: the stalled finalize is 409 claim_lost, the one that took over keeps the number, no gap', async () => {
    const a = await draft(), b = await draft()
    let other: Awaited<ReturnType<typeof finalize>> | undefined
    // A has claimed number 1; before it confirms (the second write to that stream), 600 ms pass and B takes the claim over
    hook = { stream: counterStream('', 1), skip: 1, run: async () => { other = await finalize(b.id) } }
    const lost = await finalize(a.id)
    expect([lost.status, lost.body['error']]).toEqual([409, 'claim_lost'])
    expect(other!.status).toBe(200)
    expect(other!.body['invoice']).toMatchObject({ number: 1 })
    expect(await get(a.id)).toMatchObject({ status: 'draft', number: null })
    expect((await finalize(a.id)).body['invoice']).toMatchObject({ number: 2 })
    const numbers = ((await call('GET', '/invoices?limit=500')).body['invoices'] as J[]).map((i) => i['number']).sort()
    expect(numbers).toEqual([1, 2])
  }, 20_000)

  it('external number at finalize: the stalled finalize loses it, its number goes back, the holder stays unique', async () => {
    const holder = await finalized()
    let other: Awaited<ReturnType<typeof setNumber>> | undefined
    const b = await draft()
    hook = { stream: externalStream('FENCE-2'), skip: 1, run: async () => { other = await setNumber(holder['id'], 'FENCE-2') } }
    const lost = await finalize(b.id, { external_number: 'FENCE-2' })
    expect([lost.status, lost.body['error']]).toEqual([409, 'claim_lost'])
    expect(other!.status).toBe(200)
    expect(await holders('FENCE-2')).toEqual([holder['id']])
    expect(await get(b.id)).toMatchObject({ status: 'draft', external_number: null })
    // the internal number it had taken went back: the next finalize gets it
    expect((await finalized()).number).toBe(2) // the holder has 1: nothing was burned
  }, 20_000)

  it('setExternalNumber has the same fence', async () => {
    const a = await finalized(), b = await finalized()
    let other: Awaited<ReturnType<typeof setNumber>> | undefined
    hook = { stream: externalStream('FENCE-3'), skip: 1, run: async () => { other = await setNumber(b['id'], 'FENCE-3') } }
    const lost = await setNumber(a['id'], 'FENCE-3')
    expect([lost.status, lost.body['error']]).toEqual([409, 'claim_lost'])
    expect(other!.status).toBe(200)
    expect(await holders('FENCE-3')).toEqual([b['id']])
  }, 20_000)
})

describe('two writes of one invoice do not cancel each other out', () => {
  it('the same draft finalized twice at once, with an external number: one wins, the invoice is never left a draft', async () => {
    for (let round = 0; round < 10; round++) {
      const d = await draft()
      const res = await Promise.all([finalize(d.id, { external_number: `TWICE-${round}` }), finalize(d.id, { external_number: `TWICE-${round}` })])
      expect(res.map((r) => r.status).filter((s) => s === 200), JSON.stringify(res.map((r) => r.body))).toHaveLength(1)
      expect(res.filter((r) => r.status !== 200).every((r) => r.status === 409)).toBe(true)
      expect(await get(d.id)).toMatchObject({ status: 'finalized', external_number: `TWICE-${round}`, number: round + 1 })
    }
  }, 60_000)
})

describe('a failed or refused write gives its external number back at once', () => {
  it('a finalize that fails on the series (all numbers used) frees the external number it had claimed', async () => {
    await call('PUT', '/settings/numbering', { prefix: 'ABC', digits: 1, yearly: false, next: 9 })
    await finalized({}, { document_date: '2026-06-01' })
    const d = await draft()
    const refused = await finalize(d.id, { document_date: '2026-06-01', external_number: 'BACK-1' })
    expect([refused.status, refused.body['error']]).toEqual([409, 'series_exhausted'])
    const t = Date.now()
    expect((await call('POST', '/invoices', { customer_id: 'cus_1', currency: 'TRY', lines: LINES, external_number: 'BACK-1' })).status).toBe(201)
    expect(Date.now() - t).toBeLessThan(150) // not waited for: with a 200 ms lease the claim would still be in flight otherwise
    const events = await stream(externalStream('BACK-1'))
    expect(events.map((e) => e.type)).toEqual(['ExternalNumberClaimed', 'ExternalNumberReleased', 'ExternalNumberClaimed'])
  })
})

describe('invoices finalized by 1.2.x with an external number (number 0)', () => {
  const OLD = JSON.stringify([{ description: 'P', quantity: 1, unit_price_cents: 500, amount_cents: 500 }])
  async function legacy(id: string, ext: string, void_it = false) {
    await raw().append(id, 0, [
      { type: 'InvoiceDrafted', streamId: id, actor: 'test', payload: { customer_id: 'cus_1', customer_name: 'Acme GmbH', currency: 'EUR', lines: OLD, subtotal_cents: 500, total_cents: 500, short_id: `s-${id}`, external_number: ext, at: 1 } },
      { type: 'InvoiceFinalized', streamId: id, actor: 'test', payload: { number: 0, number_text: ext, series_key: '', external_number: ext, lines: OLD, subtotal_cents: 500, total_cents: 500, issued_at: Date.UTC(2026, 0, 5), due_at: 0, at: 2 } },
      ...(void_it ? [{ type: 'InvoiceVoided', streamId: id, actor: 'test', payload: { reason: 'x', at: 3 } }] : []),
    ], { streamType: 'invoice' })
    const claim = externalStream(ext)
    await raw().append(claim, 0, [{ type: 'ExternalNumberClaimed', streamId: claim, actor: 'test', payload: { external_number: ext, invoice_id: id, at: 1 } }], { streamType: 'numbering' })
  }

  it('answers no internal number, and a display_number that follows the external number as it is now', async () => {
    await legacy('old-0', 'PORTAL-1')
    expect(await get('old-0')).toMatchObject({ number: null, number_text: null, external_number: 'PORTAL-1', display_number: 'PORTAL-1' })
    const changed = (await setNumber('old-0', 'PORTAL-2')).body['invoice']
    expect(changed).toMatchObject({ number: null, number_text: null, external_number: 'PORTAL-2', display_number: 'PORTAL-2' })
    const cleared = (await call('DELETE', '/invoices/old-0/external-number')).body['invoice']
    expect(cleared).toMatchObject({ number: null, number_text: null, external_number: null, display_number: null })
    expect((await get('old-0')).display_number).toBeNull()
    expect((await call('GET', '/invoices?limit=5')).body['invoices'][0]).toMatchObject({ number_text: null, display_number: null })
  })

  it('a number moves from a void one to a new invoice', async () => {
    await legacy('old-v', 'PORTAL-9', true)
    const next = await finalized()
    const moved = await setNumber(next['id'], 'PORTAL-9', 'old-v')
    expect(moved.status).toBe(200)
    expect(moved.body['invoice']).toMatchObject({ external_number: 'PORTAL-9', display_number: 'PORTAL-9', number: 1 })
    expect(await get('old-v')).toMatchObject({ status: 'void', external_number: null, display_number: null, number_text: null })
  })
})

describe('moving an external number is one operation', () => {
  it('from a void invoice to another, with one event on each side and the previous values', async () => {
    const a = await finalized({ external_number: 'MV-1' }), b = await finalized({ external_number: 'MV-OLD' })
    await call('POST', `/invoices/${a['id']}/void`, { reason: 'wrong' })
    const res = await setNumber(b['id'], 'MV-1', a['id'])
    expect(res.status).toBe(200)
    expect(res.body['invoice']).toMatchObject({ external_number: 'MV-1', display_number: 'MV-1' })
    expect(await get(a['id'])).toMatchObject({ external_number: null, status: 'void' })
    expect((await stream(a['id'])).at(-1)).toMatchObject({ type: 'InvoiceExternalNumberCleared', actor: 'user:u-ada', payload: { previous: 'MV-1', moved_to: b['id'] } })
    expect((await stream(b['id'])).at(-1)).toMatchObject({ type: 'InvoiceExternalNumberSet', actor: 'user:u-ada', payload: { external_number: 'MV-1', previous: 'MV-OLD', moved_from: a['id'] } })
    expect(await holders('MV-1')).toEqual([b['id']])
    expect((await setNumber((await finalized())['id'], 'MV-1')).body['error']).toBe('external_number_taken')
  })

  it('refuses a source that is not void, does not hold it, is this invoice or a stripe mirror, and changes nothing', async () => {
    const a = await finalized({ external_number: 'MV-2' }), b = await finalized(), c = await finalized({ external_number: 'MV-3' })
    await call('POST', `/invoices/${c['id']}/void`, {})
    const before = (await raw().readAll({ limit: 100_000 })).length
    expect((await setNumber(b['id'], 'MV-2', a['id'])).body['error']).toBe('from_not_void')
    expect((await setNumber(b['id'], 'MV-2', c['id'])).body['error']).toBe('from_number_mismatch')
    expect((await setNumber(c['id'], 'MV-3', c['id'])).status).toBe(400)
    expect((await setNumber(b['id'], 'MV-2')).body['error']).toBe('external_number_taken')
    expect((await raw().readAll({ limit: 100_000 })).length).toBe(before)
    expect(await holders('MV-2')).toEqual([a['id']])
  })

  it('two moves of one number at once: one wins, the number is held once', async () => {
    const a = await finalized({ external_number: 'MV-4' })
    await call('POST', `/invoices/${a['id']}/void`, {})
    const b = await finalized(), c = await finalized()
    const res = await Promise.all([setNumber(b['id'], 'MV-4', a['id']), setNumber(c['id'], 'MV-4', a['id'])])
    expect(res.map((r) => r.status).filter((s) => s === 200)).toHaveLength(1)
    expect(await holders('MV-4')).toHaveLength(1)
  }, 20_000)

  it('a draft keeps the previous external number in its update event', async () => {
    const d = await draft({ external_number: 'DR-1' })
    await call('PATCH', `/invoices/${d['id']}`, { external_number: 'DR-2' })
    await call('PATCH', `/invoices/${d['id']}`, { metadata: { k: 'v' } })
    const updates = (await stream(d['id'])).filter((e) => e.type === 'InvoiceUpdated')
    expect(updates[0]!.payload).toMatchObject({ external_number: 'DR-2', previous_external_number: 'DR-1' })
    expect(updates[1]!.payload).not.toHaveProperty('previous_external_number')
  })
})

describe('dates between documents', () => {
  const today = todayUtc()
  it('a payment, a void and a due date are not before the invoice date', async () => {
    const inv = await finalized({}, { document_date: '2026-03-10' })
    const before = (await raw().readAll({ limit: 100_000 })).length
    const pay = await call('POST', `/invoices/${inv['id']}/payments`, { amount_cents: 100, document_date: '2026-03-09' })
    expect([pay.status, pay.body['error']]).toEqual([400, 'date_before_invoice'])
    const vd = await call('POST', `/invoices/${inv['id']}/void`, { void_date: '2026-03-09' })
    expect([vd.status, vd.body['error']]).toEqual([400, 'date_before_invoice'])
    const due = await finalize((await draft()).id, { document_date: '2026-03-10', due_date: '2026-03-09' })
    expect([due.status, due.body['error']]).toEqual([400, 'due_before_document_date'])
    expect((await raw().readAll({ limit: 100_000 })).length).toBe(before + 1) // the draft only
    expect((await call('POST', `/invoices/${inv['id']}/payments`, { amount_cents: 100, document_date: '2026-03-10' })).status).toBe(200)
    expect((await finalize((await draft()).id, { document_date: '2026-03-10', due_date: '2026-03-10' })).status).toBe(200)
  })

  it('a mirror is exempt: the provider\'s facts, in any order', async () => {
    const doc = { source: 'manual', external_ref: { system: 'gib', id: 'd1' }, customer_id: 'cus_1', currency: 'TRY', lines: [{ description: 'x', quantity: 1, unit_price_cents: 100, amount_cents: 100 }], subtotal_cents: 100, tax_cents: 0, total_cents: 100, provider_updated_at: 1 }
    const m = (await call('PUT', '/invoices/mirror', { ...doc, status: 'paid', document_date: '2026-03-10', due_date: '2026-03-01', paid_date: '2026-03-02' })).body['invoice']
    expect(m).toMatchObject({ due_date: '2026-03-01', paid_date: '2026-03-02' })
    const open = (await call('PUT', '/invoices/mirror', { ...doc, external_ref: { system: 'gib', id: 'd2' }, status: 'finalized', document_date: '2026-03-10' })).body['invoice']
    expect((await call('POST', `/invoices/${open['id']}/payments`, { amount_cents: 100, document_date: '2026-03-01' })).status).toBe(200)
    expect(addDays(today, 0)).toBe(today)
  })
})

describe('every payment is read', () => {
  it('an invoice with more than 500 payment entries lists them all', async () => {
    const inv = await finalized()
    const n = 520
    for (let from = 0; from < n; from += 40) {
      await Promise.all(Array.from({ length: Math.min(40, n - from) }, (_, k) => {
        const i = from + k
        const id = `txn-many-${i}`
        return raw().append(id, 0, [{ type: 'TransactionRecorded', streamId: id, actor: 'test', payload: { invoice_id: inv['id'], invoice_number: 1, customer_id: 'cus_1', customer_name: 'Acme', kind: 'payment', amount_cents: 1, currency: 'TRY', method: '', reference: `r${i}`, document_date: '2026-03-01', at: 1000 + i } }], { streamType: 'transaction' })
      }))
    }
    const got = (await get(inv['id']))['payments'] as J[]
    expect(got).toHaveLength(n)
    expect(got[0]!['reference' as never] ?? got[0]!['created_at']).toBeDefined()
    expect(got.map((p) => p['created_at'])).toEqual([...got.map((p) => p['created_at'])].sort((x, y) => x - y)) // oldest first
    expect(got[0]!['created_at']).toBe(1000)
  }, 60_000)
})

describe('the year of `next`', () => {
  it('applies to the year given, default the current UTC year; a plain series takes none', async () => {
    const set = await call('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 })
    expect(set.status).toBe(200)
    expect((await finalized({}, { document_date: '2025-03-01' })).number_text).toBe('BSF2025000000500')
    expect((await finalized({}, { document_date: '2026-03-01' })).number_text).toBe('BSF2026000000001')
    const behind = await call('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 })
    expect([behind.status, behind.body['error']]).toEqual([409, 'next_behind']) // 2025 has issued 500
    const thisYear = Number(today().slice(0, 4))
    const cur = await call('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 700 })
    expect(cur.body['numbering'].next_text).toBe(`BSF${thisYear}000000700`)
    for (const bad of [{ year: 0 }, { year: 10000 }, { year: 2026.5 }, { year: 2026, yearly: false }]) {
      expect((await call('PUT', '/settings/numbering', { prefix: 'XYZ', digits: 4, yearly: true, next: 2, ...bad })).status, JSON.stringify(bad)).toBe(400)
    }
  })
})
function today() { return todayUtc() }
