/**
 * invoice-service 1.2.0: the organization's numbering series (e-Fatura shape), gap-free and race-free numbers, and the
 * external number of an invoice.
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type J = Record<string, any>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService>
const json = async (res: Response) => (await res.json()) as J
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const as = (role: string) => { restore?.(); restore = fakeOrgService({ [orgId]: role }) }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); restore = fakeOrgService({ [orgId]: 'owner' }) })
afterEach(() => { restore(); vi.useRealTimers() })

const LINES = [{ description: 'Postgres', quantity: 2, unit_price_cents: 4900 }]
const Y26 = Date.UTC(2026, 5, 1), Y27 = Date.UTC(2027, 2, 1)
const draft = async (o: J = {}) => (await json(await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, ...o }))).invoice as J
const finalize = async (id: string, body: J = {}) => app.post(`/api/invoices/${id}/finalize`, body)
const issue = async (body: J = {}, create: J = {}) => (await json(await finalize((await draft(create)).id, body))).invoice as J
const setSeries = (o: J) => app.put('/api/settings/numbering', o)
const getSeries = async () => (await json(await app.get('/api/settings/numbering'))).numbering as J | null
const counterStream = (key: string, n: number) => `num-${createHash('sha256').update(`${key}\u0000${n}`).digest('hex').slice(0, 40)}`

describe('without a series: 1, 2, 3 as before', () => {
  it('numbers count from 1, number_text is the number, and the settings say none', async () => {
    expect(await getSeries()).toBeNull()
    const a = await issue(), b = await issue()
    expect([a.number, a.number_text, b.number, b.number_text]).toEqual([1, '1', 2, '2'])
    expect(a.external_number).toBeNull()
  })
})

describe('the series', () => {
  it('is set with invoice.configure, read with invoice.read; a member who writes everything else cannot set it', async () => {
    as('member')
    const refused = await setSeries({ prefix: 'BSF', digits: 9, yearly: true })
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'invoice.configure' })
    expect((await app.get('/api/settings/numbering')).status).toBe(200)
    as('viewer')
    expect((await app.get('/api/settings/numbering')).status).toBe(200)
    as('admin')
    expect((await setSeries({ prefix: 'BSF', digits: 9, yearly: true })).status).toBe(200)
    as('viewer')
    expect((await app.app.fetch(new Request('http://localhost/api/settings/numbering', { method: 'DELETE', headers: { Authorization: 'Bearer x' } }))).status).toBe(401)
  })

  it('validates the shape: 3 uppercase letters or digits, 1 to 12 digits, a counter that fits', async () => {
    for (const bad of [
      { prefix: 'bsf', digits: 9, yearly: true }, { prefix: 'BS', digits: 9, yearly: true }, { prefix: 'BSFX', digits: 9, yearly: true }, { prefix: 'B-F', digits: 9, yearly: true },
      { prefix: 'BSF', digits: 0, yearly: true }, { prefix: 'BSF', digits: 13, yearly: true }, { prefix: 'BSF', digits: 2.5, yearly: true },
      { prefix: 'BSF', digits: 9, yearly: 'yes' }, { prefix: 'BSF', digits: 3, yearly: true, next: 0 }, { prefix: 'BSF', digits: 3, yearly: true, next: 1000 }, { prefix: 'BSF', digits: 3, yearly: true, next: 1.5 },
    ]) {
      const res = await setSeries(bad)
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
    expect(await getSeries()).toBeNull()
    expect((await setSeries({ prefix: 'A1B', digits: 1, yearly: false, next: 9 })).status).toBe(200)
  })

  it('continues an existing e-Fatura series: BSF + the issue year + 9 digits, from `next`', async () => {
    const set = await json(await setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 148 }))
    expect(set.numbering).toMatchObject({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })
    expect(set.numbering.next_text).toMatch(/^BSF\d{4}000000148$/)
    const a = await issue({ issued_at: Y26 })
    expect([a.number, a.number_text]).toEqual([148, 'BSF2026000000148'])
    const b = await issue({ issued_at: Y26 })
    expect(b.number_text).toBe('BSF2026000000149')
    expect(a.number_text).toHaveLength(16)
    expect((await json(await app.get(`/api/invoices/${a.id}`))).invoice.number_text).toBe('BSF2026000000148')
  })

  it('yearly restarts the counter each calendar year; a back-dated invoice takes its own year\'s counter', async () => {
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })
    const t = Date.UTC(2026, 0, 1)
    expect((await issue({ issued_at: t })).number_text).toBe('BSF2026000000148')
    expect((await issue({ issued_at: Y27 })).number_text).toBe('BSF2027000000001')
    expect((await issue({ issued_at: Y27 })).number_text).toBe('BSF2027000000002')
    expect((await issue({ issued_at: t })).number_text).toBe('BSF2026000000149')
  })

  it('not yearly: the counter carries on across years while the year in the number is the issue year', async () => {
    await setSeries({ prefix: 'INV', digits: 4, yearly: false })
    expect((await issue({ issued_at: Y26 })).number_text).toBe('INV20260001')
    expect((await issue({ issued_at: Y27 })).number_text).toBe('INV20270002')
  })

  it('changing the series never renumbers a finalized invoice; the counter only goes forward', async () => {
    await setSeries({ prefix: 'BSF', digits: 9, yearly: false, next: 10 })
    const a = await issue({ issued_at: Y26 })
    await setSeries({ prefix: 'XYZ', digits: 6, yearly: false })
    expect((await json(await app.get(`/api/invoices/${a.id}`))).invoice).toMatchObject({ number: 10, number_text: 'BSF2026000000010' })
    // another prefix is another series: it starts at 1 (or at `next`)
    expect((await issue({ issued_at: Y26 })).number_text).toBe('XYZ2026000001')
    // the same series cannot be moved back onto numbers it has issued
    const behind = await setSeries({ prefix: 'XYZ', digits: 6, yearly: false, next: 1 })
    expect(behind.status).toBe(409)
    expect((await json(behind)).error).toBe('next_behind')
    // omitting next keeps going; a bigger next skips ahead
    expect((await setSeries({ prefix: 'XYZ', digits: 7, yearly: false })).status).toBe(200)
    expect((await issue({ issued_at: Y26 })).number_text).toBe('XYZ20260000002')
    await setSeries({ prefix: 'XYZ', digits: 7, yearly: false, next: 100 })
    expect((await issue({ issued_at: Y26 })).number_text).toBe('XYZ20260000100')
  })

  it('without a series again after DELETE: plain counters, and nothing finalized changes', async () => {
    await issue()
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 500 })
    const s = await issue({ issued_at: Y26 })
    expect((await app.del('/api/settings/numbering')).status).toBe(200)
    expect(await getSeries()).toBeNull()
    const plain = await issue()
    expect(plain.number_text).toBe('2') // the plain counter carries on from its own numbers
    expect((await json(await app.get(`/api/invoices/${s.id}`))).invoice.number_text).toBe('BSF2026000000500')
  })

  it('a series that has used all its numbers refuses the next finalize, and burns nothing', async () => {
    await setSeries({ prefix: 'ABC', digits: 1, yearly: false, next: 9 })
    expect((await issue({ issued_at: Y26 })).number_text).toBe('ABC20269')
    const d = await draft()
    const res = await finalize(d.id, { issued_at: Y26 })
    expect(res.status).toBe(409)
    expect((await json(res)).error).toBe('series_exhausted')
    expect((await json(await app.get(`/api/invoices/${d.id}`))).invoice.status).toBe('draft')
  })

  it('every change is an audited event', async () => {
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true })
    const ev = ((await raw().readStream('numbering-settings')) as unknown as Array<{ type: string; actor?: string; payload: J; metadata?: { audit?: J } }>)[0]!
    expect(ev.type).toBe('NumberingConfigured')
    expect(ev.actor).toMatch(/^user:/)
    expect(ev.metadata?.audit).toMatchObject({ org_id: orgId, client: 'api' })
  })
})

describe('the year follows the issue date in the organization\'s time zone', () => {
  // Istanbul is UTC+3 all year: its new year begins at 21:00 UTC on 31 December.
  const IST_LAST = Date.UTC(2026, 11, 31, 20, 59, 59, 999) // 31 Dec 2026 23:59:59.999 in Istanbul
  const IST_FIRST = Date.UTC(2026, 11, 31, 21, 0, 0, 0) // 1 Jan 2027 00:00:00 in Istanbul
  // New York is UTC-5 in winter: its new year begins at 05:00 UTC on 1 January.
  const NY_LAST = Date.UTC(2027, 0, 1, 4, 59, 59, 999)
  const NY_FIRST = Date.UTC(2027, 0, 1, 5, 0, 0, 0)
  const set = (o: J = {}) => setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 148, ...o })

  it('Europe/Istanbul: 23:30 on 31 December is the old year, 00:00 on 1 January the new one, and the counter restarts there', async () => {
    const res = await json(await set({ time_zone: 'Europe/Istanbul' }))
    expect(res.numbering.time_zone).toBe('Europe/Istanbul')
    expect((await issue({ issued_at: Date.UTC(2026, 11, 31, 20, 30) })).number_text).toBe('BSF2026000000148') // 23:30 in Istanbul
    expect((await issue({ issued_at: IST_LAST })).number_text).toBe('BSF2026000000149')
    expect((await issue({ issued_at: IST_FIRST })).number_text).toBe('BSF2027000000001')
    expect((await issue({ issued_at: Date.UTC(2026, 11, 31, 23, 30) })).number_text).toBe('BSF2027000000002') // 02:30 on 1 Jan in Istanbul, still 2026 in UTC
    expect((await issue({ issued_at: Date.UTC(2027, 0, 1, 1) })).number_text).toBe('BSF2027000000003')
    expect((await issue({ issued_at: IST_LAST })).number_text).toBe('BSF2026000000150') // a back-dated one takes the old year's counter
  })

  it('a zone west of UTC: the first hours of 1 January UTC are still the old year there', async () => {
    await set({ time_zone: 'America/New_York' })
    expect((await issue({ issued_at: Date.UTC(2027, 0, 1, 0, 30) })).number_text).toBe('BSF2026000000148')
    expect((await issue({ issued_at: NY_LAST })).number_text).toBe('BSF2026000000149')
    expect((await issue({ issued_at: NY_FIRST })).number_text).toBe('BSF2027000000001')
  })

  it('UTC when no zone is set', async () => {
    const res = await json(await set())
    expect(res.numbering.time_zone).toBe('UTC')
    expect((await issue({ issued_at: Date.UTC(2026, 11, 31, 23, 59, 59, 999) })).number_text).toBe('BSF2026000000148')
    expect((await issue({ issued_at: Date.UTC(2027, 0, 1) })).number_text).toBe('BSF2027000000001')
  })

  it('without an issue date, and in what the settings preview, the same year as the clock in that zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(IST_LAST)
    await set({ time_zone: 'Europe/Istanbul' })
    expect((await getSeries())!['next_text']).toBe('BSF2026000000148')
    vi.setSystemTime(IST_FIRST) // still 31 December in UTC
    expect((await getSeries())!['next_text']).toBe('BSF2027000000001')
    expect((await issue()).number_text).toBe('BSF2027000000001')
    expect((await getSeries())!['next']).toBe(2)
  })

  it('not yearly: the counter carries on, the year printed is still the zone\'s', async () => {
    await setSeries({ prefix: 'INV', digits: 4, yearly: false, time_zone: 'Europe/Istanbul' })
    expect((await issue({ issued_at: IST_LAST })).number_text).toBe('INV20260001')
    expect((await issue({ issued_at: IST_FIRST })).number_text).toBe('INV20270002')
  })

  it('refuses what is not a zone name; keeps the zone when a change does not name one', async () => {
    for (const bad of ['Istanbul', 'Europe/Nowhere', '+03:00', 'GMT+3 ', 'x'.repeat(65), '']) {
      const res = await set({ time_zone: bad })
      expect(res.status, JSON.stringify(bad)).toBe(400)
    }
    expect(await getSeries()).toBeNull()
    expect((await json(await set({ time_zone: 'europe/istanbul' }))).numbering.time_zone).toBe('Europe/Istanbul')
    expect((await json(await setSeries({ prefix: 'BSF', digits: 10, yearly: true }))).numbering.time_zone).toBe('Europe/Istanbul')
    expect((await json(await setSeries({ prefix: 'BSF', digits: 10, yearly: true, time_zone: 'UTC' }))).numbering.time_zone).toBe('UTC')
  })

  it('changing the zone never renumbers, and keeps a starting point not yet reached', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.UTC(2026, 5, 1))
    await set() // next 148, nothing issued yet
    const changed = await json(await setSeries({ prefix: 'BSF', digits: 9, yearly: true, time_zone: 'Europe/Istanbul' }))
    expect(changed.numbering.next).toBe(148)
    const a = await issue()
    expect(a.number_text).toBe('BSF2026000000148')
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true, time_zone: 'America/New_York' })
    expect((await json(await app.get(`/api/invoices/${a.id}`))).invoice.number_text).toBe('BSF2026000000148')
    expect((await issue()).number_text).toBe('BSF2026000000149')
  })
})

describe('numbers are gap-free and race-free', () => {
  const numbers = async () => ((await json(await app.get('/api/invoices?limit=500'))).invoices as J[]).filter((i) => i.number).map((i) => i.number as number).sort((a, b) => a - b)

  it('20 finalizes at once get 1..20, each once', async () => {
    const drafts = await Promise.all(Array.from({ length: 20 }, () => draft()))
    const res = await Promise.all(drafts.map((d) => finalize(d.id)))
    expect(res.map((r) => r.status)).toEqual(Array(20).fill(200))
    expect(await numbers()).toEqual(Array.from({ length: 20 }, (_, i) => i + 1))
  }, 60_000)

  it('the same under a series, with a year boundary in the middle', async () => {
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })
    const drafts = await Promise.all(Array.from({ length: 16 }, () => draft()))
    const res = await Promise.all(drafts.map((d, i) => finalize(d.id, { issued_at: i % 2 ? Y27 : Y26 })))
    expect(res.map((r) => r.status)).toEqual(Array(16).fill(200))
    const all = (await json(await app.get('/api/invoices?limit=500'))).invoices as J[]
    expect(all.map((i) => i.number_text).sort()).toEqual([
      ...Array.from({ length: 8 }, (_, i) => `BSF2026${String(148 + i).padStart(9, '0')}`),
      ...Array.from({ length: 8 }, (_, i) => `BSF2027${String(1 + i).padStart(9, '0')}`),
    ].sort())
  }, 60_000)

  it('the same invoice finalized by five callers at once: one wins, and no number is burned', async () => {
    const d = await draft()
    const res = await Promise.all(Array.from({ length: 5 }, () => finalize(d.id)))
    expect(res.filter((r) => r.status === 200)).toHaveLength(1)
    expect(res.filter((r) => r.status !== 200).map((r) => r.status).every((s) => s === 409)).toBe(true)
    expect(await numbers()).toEqual([1])
    const next = await issue()
    expect(next.number).toBe(2) // no hole where a losing call had taken a number
  }, 60_000)

  it('two writers racing for the next number never share it, even with failures mixed in', async () => {
    const drafts = await Promise.all(Array.from({ length: 12 }, () => draft()))
    const jobs = drafts.flatMap((d) => [finalize(d.id), finalize(d.id)]) // each invoice twice, concurrently
    const res = await Promise.all(jobs)
    const bodies = await Promise.all(res.map(async (r) => (r.status === 200 ? 'ok' : JSON.stringify(await r.clone().json()))))
    // each call either wins or is told it lost (409); nothing else may happen, and no invoice may be left without a number
    expect(res.map((r) => r.status).filter((s) => s !== 200 && s !== 409), bodies.join('\n')).toEqual([])
    const left = ((await json(await app.get('/api/invoices?status=draft&limit=500'))).invoices as J[])
    expect(left.length, bodies.join('\n')).toBe(0)
    expect(await numbers()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1))
  }, 60_000)

  it('a claim left behind by a crash is taken over once its lease is over: no gap', async () => {
    const a = await issue()
    expect(a.number).toBe(1)
    const ghost = await draft()
    // a call took number 2 for `ghost` and died before it finalized, long ago
    await raw().append(counterStream('', 2), 0, [{ type: 'NumberClaimed', streamId: counterStream('', 2), actor: 'test', payload: { invoice_id: ghost.id, series_key: '', number: 2, at: Date.now() - 60_000 } }], { streamType: 'numbering' })
    const b = await issue()
    expect(b.number).toBe(2)
    expect(await numbers()).toEqual([1, 2])
  })

  it('a claim whose invoice finalized under another number is dead: it does not block the series', async () => {
    const first = (await issue()).id as string // number 1
    // a release that got lost: counter 2 is still claimed for an invoice that is finalized with 1
    await raw().append(counterStream('', 2), 0, [{ type: 'NumberClaimed', streamId: counterStream('', 2), actor: 'test', payload: { invoice_id: first, series_key: '', number: 2, at: Date.now() } }], { streamType: 'numbering' })
    expect((await issue()).number).toBe(2)
  }, 8_000)

  it('a number given back by a failed finalize is the next one handed out', async () => {
    const d = await draft()
    const other = await draft()
    // one claims 1 and is then found to be finalized by the other: whoever loses releases it
    const [r1, r2] = await Promise.all([finalize(d.id), finalize(d.id)])
    expect([r1.status, r2.status].sort()).toEqual([200, 409])
    expect((await issue()).number).toBe(2)
    expect((await json(await finalize(other.id))).invoice.number).toBe(3)
  })

  it('finalize a voided-then-numbered history: a void invoice keeps its number, and the series does not reuse it', async () => {
    const a = await issue()
    await app.post(`/api/invoices/${a.id}/void`, {})
    expect((await issue()).number).toBe(2)
  })
})

describe('the external number', () => {
  it('is set on create, shown in every answer, and found by an exact filter', async () => {
    const d = await draft({ external_number: 'BSF2026000000148' })
    expect(d).toMatchObject({ external_number: 'BSF2026000000148', number: null, number_text: null })
    expect((await json(await app.get(`/api/invoices/${d.id}`))).invoice.external_number).toBe('BSF2026000000148')
    const other = await draft()
    const list = async (qs: string) => ((await json(await app.get(`/api/invoices?${qs}`))).invoices as J[]).map((i) => i.id)
    expect(await list('external_number=BSF2026000000148')).toEqual([d.id])
    expect(await list('external_number=BSF2026000000')).toEqual([]) // exact
    expect(await list('')).toEqual(expect.arrayContaining([d.id, other.id]))
    expect((await list('external_number=BSF2026000000148&status=draft'))).toEqual([d.id])
    expect((await list('external_number=BSF2026000000148&status=paid'))).toEqual([])
  })

  it('is the invoice\'s number once finalized, and the series does not advance', async () => {
    await setSeries({ prefix: 'BSF', digits: 9, yearly: true, next: 149 })
    const ext = await issue({ issued_at: Y26 }, { external_number: 'BSF2026000000148' })
    expect(ext).toMatchObject({ status: 'finalized', number: null, number_text: 'BSF2026000000148', external_number: 'BSF2026000000148' })
    expect((await getSeries())!['next']).toBe(149) // untouched
    expect((await issue({ issued_at: Y26 })).number_text).toBe('BSF2026000000149')
    // given at finalize
    const d = await draft()
    const fin = await json(await finalize(d.id, { issued_at: Y26, external_number: 'PORTAL-77' }))
    expect(fin.invoice).toMatchObject({ number: null, number_text: 'PORTAL-77', external_number: 'PORTAL-77' })
    expect((await issue({ issued_at: Y26 })).number_text).toBe('BSF2026000000150')
  })

  it('is unique among non-void invoices: drafts and finalized refuse a second, a void one lets go', async () => {
    const a = await draft({ external_number: 'X-1' })
    const dup = await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'X-1' })
    expect(dup.status).toBe(409)
    expect((await json(dup)).error).toBe('external_number_taken')
    const b = await draft()
    expect((await finalize(b.id, { external_number: 'X-1' })).status).toBe(409)
    expect((await app.patch(`/api/invoices/${b.id}`, { external_number: 'X-1' })).status).toBe(409)
    expect((await json(await app.get(`/api/invoices/${b.id}`))).invoice.status).toBe('draft')
    await finalize(a.id)
    await app.post(`/api/invoices/${a.id}/void`, {})
    const again = await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'X-1' })
    expect(again.status).toBe(201)
  })

  it('ten creates with the same number at once: one wins', async () => {
    const res = await Promise.all(Array.from({ length: 10 }, () => app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'RACE-1' })))
    expect(res.filter((r) => r.status === 201)).toHaveLength(1)
    expect(res.filter((r) => r.status !== 201).every((r) => r.status === 409)).toBe(true)
    expect(((await json(await app.get('/api/invoices?external_number=RACE-1'))).invoices as J[])).toHaveLength(1)
  }, 60_000)

  it('can be set, changed and cleared on a draft; it cannot change at finalize once the invoice has one', async () => {
    const d = await draft()
    expect((await json(await app.patch(`/api/invoices/${d.id}`, { external_number: 'A-1' }))).invoice.external_number).toBe('A-1')
    expect((await json(await app.patch(`/api/invoices/${d.id}`, { external_number: 'A-2' }))).invoice.external_number).toBe('A-2')
    // A-1 is free again
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'A-1' })).status).toBe(201)
    const clash = await finalize(d.id, { external_number: 'A-3' })
    expect(clash.status).toBe(409)
    expect((await json(clash)).error).toBe('external_number_set')
    expect((await finalize(d.id, { external_number: 'A-2' })).status).toBe(200) // the same one is fine
    const e = await draft({ external_number: 'B-1' })
    expect((await json(await app.patch(`/api/invoices/${e.id}`, { external_number: null }))).invoice.external_number).toBeNull()
    expect((await json(await finalize(e.id))).invoice.number).toBe(1) // no external number: the series
  })

  it('is at most 64 characters, with no stray spaces; metadata and lines are untouched by a patch of it', async () => {
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'x'.repeat(65) })).status).toBe(400)
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: ' padded ' })).status).toBe(400)
    expect((await app.post('/api/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES, external_number: 'x'.repeat(64) })).status).toBe(201)
    const d = await draft({ metadata: { k: 'v' } })
    const p = await json(await app.patch(`/api/invoices/${d.id}`, { external_number: 'M-1' }))
    expect(p.invoice).toMatchObject({ metadata: { k: 'v' }, subtotal_cents: 9800 })
  })

  it('a mirror keeps its external_refs as they are, and is not touched by external numbers', async () => {
    const m = await json(await app.put('/api/invoices/mirror', {
      source: 'stripe', external_ref: { system: 'stripe', id: 'in_1', number: 'S-0001' }, customer_id: 'cus_1', currency: 'USD',
      lines: [{ description: 'x', quantity: 1, unit_price_cents: 100, amount_cents: 100 }], subtotal_cents: 100, tax_cents: 0, total_cents: 100, status: 'finalized', issued_at: 1, provider_updated_at: 1,
    }))
    expect(m.invoice).toMatchObject({ source: 'stripe', number: null, number_text: null, external_number: null, external_refs: [{ system: 'stripe', id: 'in_1', number: 'S-0001' }] })
    expect((await draft({ external_number: 'S-0001' })).external_number).toBe('S-0001')
  })

  it('old invoices read null for it, and an old finalized invoice reads its counter as its text', async () => {
    const OLD = JSON.stringify([{ description: 'P', quantity: 1, unitPriceCents: 500, amountCents: 500, productId: null }])
    await raw().append('old-n', 0, [
      { type: 'InvoiceDrafted', streamId: 'old-n', actor: 'test', payload: { customerId: 'cus_1', customerName: 'Acme GmbH', currency: 'EUR', lines: OLD, subtotalCents: 500, totalCents: 500, shortId: 'oldn01', at: 1 } },
      { type: 'InvoiceFinalized', streamId: 'old-n', actor: 'test', payload: { number: 7, lines: OLD, subtotalCents: 500, totalCents: 500, issuedAt: 2, dueAt: 0, at: 2 } },
    ], { streamType: 'invoice' })
    expect((await json(await app.get('/api/invoices/old-n'))).invoice).toMatchObject({ number: 7, number_text: '7', external_number: null })
    expect((await issue()).number).toBe(8) // the plain counter continues from the old numbers
  })
})
