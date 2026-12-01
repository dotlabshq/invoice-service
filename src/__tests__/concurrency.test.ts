/**
 * A write decides on the invoice as it is at the version it writes at. Each test lets a competing write run to completion
 * at the worst moment, right before the first write reads the stream's version, and checks that the first one then decides on
 * what the competitor left: no second finalize (and so no hole in the numbers), no lost payment, no edit of an issued invoice.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { bootTestFoldBase, fakeOrgService, makeToken, newOrgId, type TestFoldBase } from './setup.js'
import { createApp, registerDefinitions } from '../app.js'

type J = Record<string, any>
let fb: TestFoldBase
let orgId: string
let restore: () => void
let app: ReturnType<typeof createApp>
/** Runs once, just before the next version read of the stream it names. */
let hook: { stream: string; run: () => Promise<unknown> } | null = null

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  hook = null
  const intercept = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (hook && url.endsWith(`/v1/streams/${hook.stream}/version`)) {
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
  restore = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => restore())
const realFetch = globalThis.fetch

async function call(method: string, path: string, body?: unknown) {
  const res = await app.fetch(new Request(`http://localhost/api${path}`, {
    method, headers: { Authorization: `Bearer ${makeToken('u-ada')}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { status: res.status, body: (await res.json().catch(() => ({}))) as J }
}
const LINES = [{ description: 'x', quantity: 1, unit_price_cents: 1000 }]
const draft = async () => (await call('POST', '/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: LINES })).body.invoice.id as string
const finalized = async () => { const id = await draft(); await call('POST', `/invoices/${id}/finalize`, {}); return id }
const get = async (id: string) => (await call('GET', `/invoices/${id}`)).body.invoice as J

describe('a competing write at the worst moment', () => {
  it('a second finalize is refused, and the numbers have no hole', async () => {
    const id = await draft()
    let first = 0
    hook = { stream: id, run: async () => { first = (await call('POST', `/invoices/${id}/finalize`, {})).status } }
    const second = await call('POST', `/invoices/${id}/finalize`, {})
    expect([first, second.status]).toEqual([200, 409])
    expect((await get(id)).number).toBe(1)
    const next = await finalized()
    expect((await get(next)).number).toBe(2)
  })

  it('two payments both count: neither overwrites the other', async () => {
    const id = await finalized()
    hook = { stream: id, run: () => call('POST', `/invoices/${id}/payments`, { amount_cents: 300, payment_id: 'pay_a' }) }
    const second = await call('POST', `/invoices/${id}/payments`, { amount_cents: 200, payment_id: 'pay_b' })
    expect(second.status).toBe(200)
    expect(await get(id)).toMatchObject({ amount_paid_cents: 500, balance_cents: 500 })
    // the same without payment ids
    const other = await finalized()
    hook = { stream: other, run: () => call('POST', `/invoices/${other}/payments`, { amount_cents: 300 }) }
    await call('POST', `/invoices/${other}/payments`, { amount_cents: 200 })
    expect((await get(other)).amount_paid_cents).toBe(500)
  })

  it('a payment cannot overpay by racing another', async () => {
    const id = await finalized()
    hook = { stream: id, run: () => call('POST', `/invoices/${id}/payments`, { amount_cents: 800 }) }
    const second = await call('POST', `/invoices/${id}/payments`, { amount_cents: 800 })
    expect(second.status).toBe(409)
    expect((await get(id)).amount_paid_cents).toBe(800)
  })

  it('an invoice finalized in between is not edited', async () => {
    const id = await draft()
    hook = { stream: id, run: () => call('POST', `/invoices/${id}/finalize`, {}) }
    const res = await call('PATCH', `/invoices/${id}`, { lines: [{ description: 'y', quantity: 1, unit_price_cents: 5 }] })
    expect(res.status).toBe(409)
    expect(await get(id)).toMatchObject({ status: 'finalized', total_cents: 1000 })
  })

  it('an invoice paid in between is not voided', async () => {
    const id = await finalized()
    hook = { stream: id, run: () => call('POST', `/invoices/${id}/payments`, { amount_cents: 1000 }) }
    const res = await call('POST', `/invoices/${id}/void`, {})
    expect(res.status).toBe(409)
    expect((await get(id)).status).toBe('paid')
  })

  it('a mirror replaced while its payment arrives keeps the payment', async () => {
    const doc = (at: number) => ({
      source: 'stripe', external_ref: { system: 'stripe', id: 'in_c' }, customer_id: 'cus_1', currency: 'EUR',
      lines: [{ description: 'x', quantity: 1, unit_price_cents: 1000, amount_cents: 1000 }], subtotal_cents: 1000, tax_cents: 0, total_cents: 1000,
      status: 'finalized', document_date: '2026-01-05', provider_updated_at: at,
    })
    const id = (await call('PUT', '/invoices/mirror', doc(1))).body.invoice.id as string
    hook = { stream: id, run: () => call('POST', `/invoices/${id}/payments`, { amount_cents: 400, payment_id: 'pay_m' }) }
    const res = await call('PUT', '/invoices/mirror', doc(2))
    if (res.status === 409) expect((await call('PUT', '/invoices/mirror', doc(2))).status).toBe(200) // told to retry
    expect((await get(id)).amount_paid_cents).toBe(400)
  })

  it('a fiscal move is decided on the state it writes over', async () => {
    const id = await finalized()
    await call('PUT', `/invoices/${id}/fiscal`, { status: 'submitted' })
    hook = { stream: id, run: () => call('PUT', `/invoices/${id}/fiscal`, { status: 'cancelled' }) }
    const res = await call('PUT', `/invoices/${id}/fiscal`, { status: 'accepted' })
    expect(res.status).toBe(409)
    expect((await get(id)).fiscal.status).toBe('cancelled')
  })
})
