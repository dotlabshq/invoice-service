/**
 * The number another system gave an invoice that is already issued (the e-Arşiv / GİB portal's): set, changed and
 * cleared (2.0), by its own permission. Every state of an invoice, the permission, uniqueness, the races, and old events.
 */
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { createApp, registerDefinitions } from '../app.js'

type J = Record<string, any>
let fb: TestFoldBase
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined
let app: ReturnType<typeof createApp>
const realFetch = globalThis.fetch
/** Runs once, just before the next write to the stream it names reaches foldbase. */
let hook: { stream: string; run: () => Promise<unknown> } | null = null

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  hook = null
  const intercept = (async (input: string | URL | Request, init?: RequestInit) => {
    if (hook && init?.method === 'POST' && String(input).endsWith(`/v1/streams/${hook.stream}`)) {
      const h = hook
      hook = null
      await h.run()
    }
    return realFetch(input as never, init)
  }) as typeof fetch
  const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused', fetch: intercept })
  await registerDefinitions(client)
  process.env['INVOICE_PERMISSION_CACHE_SECONDS'] = '0'
  app = createApp(client, 'http://org.test', 'http://customers.test')
  as('owner')
})
afterEach(() => { restore?.(); restore = undefined })

const as = (role: string) => { restore?.(); restore = fakeOrgService({ [orgId]: role }) }
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const eventCount = async () => (await raw().readAll({ limit: 100_000 })).length
const stream = async (id: string) => (await raw().readStream(id)) as unknown as Array<{ type: string; actor?: string; payload: J; metadata?: { audit?: J } }>

async function call(method: string, path: string, body?: unknown, token = makeToken('u-ada')) {
  const res = await app.fetch(new Request(`http://localhost/api${path}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: res.status, body: (await res.json().catch(() => ({}))) as J }
}
const LINES = [{ description: 'Postgres', quantity: 2, unit_price_cents: 4900 }]
const draft = async (o: J = {}) => (await call('POST', '/invoices', { customer_id: 'cus_1', currency: 'TRY', lines: LINES, ...o })).body['invoice'].id as string
const finalized = async (o: J = {}) => { const id = await draft(o); await call('POST', `/invoices/${id}/finalize`, {}); return id }
const get = async (id: string) => (await call('GET', `/invoices/${id}`)).body['invoice'] as J
const setNumber = (id: string, external_number: unknown, token?: string) => call('PUT', `/invoices/${id}/external-number`, { external_number }, token)
const mirrorDoc = (source: 'stripe' | 'manual', id: string, o: J = {}) => ({
  source, external_ref: { system: source === 'stripe' ? 'stripe' : 'gib', id }, customer_id: 'cus_1', currency: 'TRY',
  lines: [{ description: 'x', quantity: 1, unit_price_cents: 100, amount_cents: 100 }], subtotal_cents: 100, tax_cents: 0, total_cents: 100, status: 'finalized', document_date: '2026-01-05', provider_updated_at: 1, ...o,
})
const mirror = async (source: 'stripe' | 'manual', id: string, o: J = {}) => (await call('PUT', '/invoices/mirror', mirrorDoc(source, id, o))).body['invoice'] as J

describe('by state', () => {
  it('a finalized invoice takes it; number, number_text and the series stay as issued', async () => {
    await call('PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: false, next: 148 })
    const id = await finalized()
    const before = await get(id)
    const next = (await call('GET', '/settings/numbering')).body['numbering'].next
    const res = await setNumber(id, 'GIB2026000000001')
    expect(res.status).toBe(200)
    expect(res.body['invoice']).toMatchObject({ status: 'finalized', external_number: 'GIB2026000000001', number: before['number'], number_text: before['number_text'], total_cents: before['total_cents'], lines: before['lines'], document_date: before['document_date'], display_number: 'GIB2026000000001' })
    expect((await get(id))['external_number']).toBe('GIB2026000000001')
    expect(((await call('GET', '/invoices?external_number=GIB2026000000001')).body['invoices'] as J[]).map((i) => i['id'])).toEqual([id])
    expect((await call('GET', '/settings/numbering')).body['numbering'].next).toBe(next)
    const events = await stream(id)
    expect(events.map((e) => e.type)).toEqual(['InvoiceDrafted', 'InvoiceFinalized', 'InvoiceExternalNumberSet'])
    expect(events[2]!.payload).toEqual({ external_number: 'GIB2026000000001', previous: '', at: expect.any(Number) })
    // the short id names it too
    expect((await setNumber(before['short_id'], 'GIB2026000000001')).status).toBe(200)
  })

  it('a paid invoice takes it, and stays paid', async () => {
    const id = await finalized()
    await call('POST', `/invoices/${id}/payments`, { amount_cents: 9800 })
    const res = await setNumber(id, 'GIB-PAID')
    expect(res.status).toBe(200)
    expect(res.body['invoice']).toMatchObject({ status: 'paid', payment_status: 'paid', external_number: 'GIB-PAID', amount_paid_cents: 9800, number: 1 })
  })

  it('a draft is use_update, with or without a number, and nothing is stored', async () => {
    const bare = await draft(), had = await draft({ external_number: 'D-1' })
    const before = await eventCount()
    for (const [id, n] of [[bare, 'D-2'], [had, 'D-1'], [had, 'D-3']] as const) {
      const res = await setNumber(id, n)
      expect(res.status).toBe(409)
      expect(res.body['error']).toBe('use_update')
    }
    expect(await eventCount()).toBe(before)
  })

  it('a void invoice takes it too, and stays void', async () => {
    const id = await finalized()
    await call('POST', `/invoices/${id}/void`, {})
    const res = await setNumber(id, 'V-2')
    expect(res.status).toBe(200)
    expect(res.body['invoice']).toMatchObject({ status: 'void', external_number: 'V-2', number: 1, display_number: 'V-2' })
  })

  it('a stripe mirror is mirrored (and says the source); a hand-entered one takes it and keeps it through an upsert', async () => {
    const s = await mirror('stripe', 'in_1')
    const refused = await setNumber(s['id'], 'S-1')
    expect(refused.status).toBe(409)
    expect(refused.body).toMatchObject({ error: 'mirrored', source: 'stripe' })
    expect((await get(s['id']))['external_number']).toBeNull()
    expect((await call('DELETE', `/invoices/${s['id']}/external-number`)).body).toMatchObject({ error: 'mirrored', source: 'stripe' })

    const m = await mirror('manual', 'doc-1')
    const res = await setNumber(m['id'], 'M-1')
    expect(res.status).toBe(200)
    expect(res.body['invoice']).toMatchObject({ source: 'manual', external_number: 'M-1', number: null, number_text: null })
    expect(await mirror('manual', 'doc-1', { provider_updated_at: 2, status: 'paid', paid_date: '2026-01-06' })).toMatchObject({ status: 'paid', external_number: 'M-1' })
  })

  it('the same number again answers 200 and writes nothing; another one replaces it, and the event keeps the previous', async () => {
    const id = await finalized()
    await setNumber(id, 'ONE')
    const before = await eventCount()
    expect((await setNumber(id, 'ONE')).status).toBe(200)
    expect(await eventCount()).toBe(before)
    const changed = await setNumber(id, 'TWO')
    expect(changed.body['invoice']).toMatchObject({ external_number: 'TWO', display_number: 'TWO', number: 1, number_text: '1' })
    const last = (await stream(id)).at(-1)!
    expect(last).toMatchObject({ type: 'InvoiceExternalNumberSet', payload: { external_number: 'TWO', previous: 'ONE' } })
    expect(last.actor).toBe('user:u-ada')
    // the old one is free again
    expect((await setNumber(await finalized(), 'ONE')).status).toBe(200)
    // and update stays closed on an issued invoice
    expect((await call('PATCH', `/invoices/${id}`, { external_number: 'THREE' })).body['error']).toBe('not_draft')
  })

  it('DELETE clears it from a finalized, paid or void invoice, once, with the previous value in the event', async () => {
    const open = await finalized({ external_number: 'C-1' }), paid = await finalized({ external_number: 'C-2' }), voided = await finalized({ external_number: 'C-3' })
    await call('POST', `/invoices/${paid}/payments`, { amount_cents: 9800 })
    await call('POST', `/invoices/${voided}/void`, {})
    for (const [id, previous] of [[open, 'C-1'], [paid, 'C-2'], [voided, 'C-3']] as const) {
      const res = await call('DELETE', `/invoices/${id}/external-number`)
      expect(res.status).toBe(200)
      expect(res.body['invoice']).toMatchObject({ external_number: null, display_number: res.body['invoice'].number_text })
      expect((await stream(id)).at(-1)).toMatchObject({ type: 'InvoiceExternalNumberCleared', payload: { previous } })
    }
    const before = await eventCount()
    expect((await call('DELETE', `/invoices/${open}/external-number`)).status).toBe(200) // nothing to clear
    expect((await call('DELETE', `/invoices/${await draft()}/external-number`)).body['error']).toBe('use_update')
    expect((await call('DELETE', '/invoices/nope/external-number')).status).toBe(404)
    expect(await eventCount()).toBe(before + 1) // the draft only
  })

  it('moves from a void invoice to the one that replaces it, by clearing first', async () => {
    const a = await finalized({ external_number: 'MOVE-1' })
    await call('POST', `/invoices/${a}/void`, {})
    const b = await finalized()
    expect((await setNumber(b, 'MOVE-1')).body['error']).toBe('external_number_taken')
    await call('DELETE', `/invoices/${a}/external-number`)
    expect((await setNumber(b, 'MOVE-1')).status).toBe(200)
  })

  it('refuses a missing, empty, too long or padded number, and an unknown invoice', async () => {
    const id = await finalized()
    const before = await eventCount()
    for (const bad of [undefined, null, '', 'x'.repeat(65), ' padded ', 7]) {
      expect((await setNumber(id, bad)).status, JSON.stringify(bad)).toBe(400)
    }
    expect((await setNumber('nope', 'N-1')).status).toBe(404)
    expect(await eventCount()).toBe(before)
    expect((await setNumber(id, 'x'.repeat(64))).status).toBe(200)
  })
})

describe('the permission is invoice.fiscal_update', () => {
  const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)

  it('who can write, finalize and void but lacks it is refused and nothing is stored; an admin has it', async () => {
    const id = await finalized()
    const before = await eventCount()
    for (const role of ['member', 'viewer']) {
      as(role)
      const res = await setNumber(id, 'P-1')
      expect(res.status, role).toBe(403)
      expect(res.body).toMatchObject({ error: 'forbidden', permission: 'invoice.fiscal_update' })
      expect((await call('DELETE', `/invoices/${id}/external-number`)).status, role).toBe(403)
    }
    as('admin')
    const readOnly = await setNumber(id, 'P-1', sign({ sub: 'u-ada', type: 'human', kind: 'human', via: 'token', credential_id: 't1', access: ['read'] }))
    expect(readOnly.status).toBe(403)
    expect(await eventCount()).toBe(before)
    expect((await setNumber(id, 'P-1')).status).toBe(200)
  })
})

describe('unique among the invoices that hold one', () => {
  it('a number another invoice holds is external_number_taken: a draft\'s, an issued one\'s, one set this way', async () => {
    await draft({ external_number: 'U-draft' })
    await finalized({ external_number: 'U-issued' })
    const first = await finalized()
    await setNumber(first, 'U-set')
    const id = await finalized()
    for (const n of ['U-draft', 'U-issued', 'U-set']) {
      const res = await setNumber(id, n)
      expect(res.status, n).toBe(409)
      expect(res.body['error']).toBe('external_number_taken')
    }
    expect((await get(id))['external_number']).toBeNull()
    // and it is taken for everyone else too
    expect((await call('POST', '/invoices', { customer_id: 'cus_1', currency: 'TRY', lines: LINES, external_number: 'U-set' })).body['error']).toBe('external_number_taken')
    // voiding the holder does not let go of it; clearing does
    await call('POST', `/invoices/${first}/void`, {})
    expect((await setNumber(id, 'U-set')).status).toBe(409)
    await call('DELETE', `/invoices/${first}/external-number`)
    expect((await setNumber(id, 'U-set')).status).toBe(200)
  })

  it('another organization\'s number is not this one\'s', async () => {
    await setNumber(await finalized(), 'ORG-1')
    orgId = newOrgId()
    as('owner')
    expect((await setNumber(await finalized(), 'ORG-1')).status).toBe(200)
  })
})

describe('races', () => {
  it('two invoices set to the same number at once: exactly one wins, every time', async () => {
    for (let round = 0; round < 8; round++) {
      const a = await finalized(), b = await finalized()
      const res = await Promise.all([setNumber(a, `RACE-${round}`), setNumber(b, `RACE-${round}`)])
      expect(res.map((r) => r.status).sort(), JSON.stringify(res.map((r) => r.body))).toEqual([200, 409])
      expect(res.find((r) => r.status === 409)!.body['error']).toBe('external_number_taken')
      expect((await call('GET', `/invoices?external_number=RACE-${round}`)).body['invoices']).toHaveLength(1)
    }
  }, 60_000)

  it('ten invoices at once: one wins', async () => {
    const ids: string[] = []
    for (let i = 0; i < 10; i++) ids.push(await finalized())
    const res = await Promise.all(ids.map((id) => setNumber(id, 'RACE-10')))
    expect(res.filter((r) => r.status === 200)).toHaveLength(1)
    expect(res.every((r) => r.status === 200 || r.status === 409)).toBe(true)
    expect((await call('GET', '/invoices?external_number=RACE-10')).body['invoices']).toHaveLength(1)
  }, 60_000)

  /** The second write arrives while the first has claimed the number and not yet written its invoice. */
  async function between(firstStream: string, first: () => Promise<{ status: number; body: J }>, second: () => Promise<{ status: number; body: J }>) {
    let other: Promise<{ status: number; body: J }> | undefined
    hook = { stream: firstStream, run: async () => { other = second(); await new Promise((r) => setTimeout(r, 300)) } }
    const one = await first()
    return [one, await other!] as const
  }

  it('a claim whose write is still in flight is waited for, not taken over: set, edit and finalize', async () => {
    const a = await finalized(), b = await finalized()
    const [one, two] = await between(a, () => setNumber(a, 'FLY-1'), () => setNumber(b, 'FLY-1'))
    expect([one.status, two.status, two.body['error']]).toEqual([200, 409, 'external_number_taken'])
    const c = await draft(), d = await draft()
    const [three, four] = await between(c, () => call('PATCH', `/invoices/${c}`, { external_number: 'FLY-2' }), () => call('PATCH', `/invoices/${d}`, { external_number: 'FLY-2' }))
    expect([three.status, four.status, four.body['error']]).toEqual([200, 409, 'external_number_taken'])
    const e = await draft(), f = await finalized()
    const [five, six] = await between(e, () => call('POST', `/invoices/${e}/finalize`, { external_number: 'FLY-3' }), () => setNumber(f, 'FLY-3'))
    expect([five.status, six.status, six.body['error']]).toEqual([200, 409, 'external_number_taken'])
  }, 30_000)

  it('a set that loses to another write of its invoice leaves the number free at once', async () => {
    const a = await finalized(), b = await finalized()
    hook = { stream: a, run: () => call('POST', `/invoices/${a}/payments`, { amount_cents: 100 }) }
    const lost = await setNumber(a, 'LOST-1')
    expect([lost.status, lost.body['error']]).toEqual([409, 'conflict'])
    expect((await get(a))['external_number']).toBeNull()
    expect((await setNumber(b, 'LOST-1')).status).toBe(200)
  }, 4_000)

  it('a claim written before 1.2.1 (no invoice_version) by an invoice that does not hold the number is taken over', async () => {
    const a = await finalized(), b = await finalized()
    const claim = `ext-${createHash('sha256').update('OLD-CLAIM').digest('hex').slice(0, 40)}`
    await raw().append(claim, 0, [{ type: 'ExternalNumberClaimed', streamId: claim, actor: 'test', payload: { external_number: 'OLD-CLAIM', invoice_id: a, at: Date.now() } }], { streamType: 'numbering' })
    expect((await setNumber(b, 'OLD-CLAIM')).status).toBe(200)
  }, 4_000)
})

describe('old events', () => {
  it('an invoice written before (camelCase, no external_number) folds unchanged, takes one, and folds on', async () => {
    const OLD = JSON.stringify([{ description: 'P', quantity: 1, unitPriceCents: 500, amountCents: 500, productId: null }])
    await raw().append('old-x', 0, [
      { type: 'InvoiceDrafted', streamId: 'old-x', actor: 'test', payload: { customerId: 'cus_1', customerName: 'Acme GmbH', currency: 'EUR', lines: OLD, subtotalCents: 500, totalCents: 500, shortId: 'oldx01', at: 1 } },
      { type: 'InvoiceFinalized', streamId: 'old-x', actor: 'test', payload: { number: 7, lines: OLD, subtotalCents: 500, totalCents: 500, issuedAt: 2, dueAt: 0, at: 2 } },
    ], { streamType: 'invoice' })
    const before = await get('old-x')
    expect(before).toMatchObject({ status: 'finalized', number: 7, number_text: '7', external_number: null, total_cents: 500 })
    expect((await setNumber('old-x', 'GIB-OLD')).status).toBe(200)
    const { updated_at: _a, ...was } = before
    const { updated_at: _b, ...now } = await get('old-x')
    expect(was).toMatchObject({ document_date: '1970-01-01', due_date: null, display_number: '7' })
    expect(now).toEqual({ ...was, external_number: 'GIB-OLD', display_number: 'GIB-OLD' })
    await call('POST', '/invoices/old-x/payments', { amount_cents: 500 })
    expect(await get('old-x')).toMatchObject({ status: 'paid', external_number: 'GIB-OLD', number: 7 })
  })
})
