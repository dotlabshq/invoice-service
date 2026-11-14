/**
 * @baseworks/invoice 0.3.0: the wire is snake_case. Options are `base_url` and `org_id` (`baseUrl`, `orgId`
 * still read, deprecated). A caller that still speaks camelCase (billing, stripe) is sent as snake_case, and
 * reads the old names on what comes back, without the old names appearing in the data.
 */
import { describe, expect, it } from 'vitest'
import { InvoiceClient, createInvoiceClient } from '../client.js'

const seen: Array<{ method: string; url: string; org: string | null; auth: string | null; body: unknown }> = []
const INVOICE = {
  id: 'i1', short_id: 'sh1', number: 7, status: 'finalized', customer_id: 'c1', customer_name: 'Acme', currency: 'EUR',
  lines: [{ description: 'x', quantity: 2, unit_price_cents: 500, amount_cents: 1000, product_id: null }],
  subtotal_cents: 1000, total_cents: 1000, amount_paid_cents: 250, balance_cents: 750, issued_at: 5, due_at: null, created_at: 1, updated_at: 2,
}
const TXN = { id: 't1', invoice_id: 'i1', invoice_number: 7, customer_id: 'c1', customer_name: 'Acme', kind: 'payment', amount_cents: 250, currency: 'EUR', method: null, reference: 'R', created_at: 3 }
const f = (async (url: string, init?: RequestInit) => {
  const h = new Headers(init?.headers)
  seen.push({ method: init?.method ?? 'GET', url: String(url), org: h.get('x-org-id'), auth: h.get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined })
  const path = new URL(String(url)).pathname
  if (path.endsWith('/payments') && init?.method === 'GET') return new Response(JSON.stringify({ transactions: [TXN] }))
  if (path.endsWith('/transactions')) return new Response(JSON.stringify({ transactions: [TXN] }))
  if (path.endsWith('/invoices') && init?.method === 'GET') return new Response(JSON.stringify({ invoices: [INVOICE] }))
  return new Response(JSON.stringify({ invoice: INVOICE }), { status: init?.method === 'POST' && path.endsWith('/invoices') ? 201 : 200 })
}) as unknown as typeof fetch

describe('options', () => {
  it.each([
    ['snake_case', { base_url: 'http://i.test/api/', org_id: 'org-1' }],
    ['deprecated camelCase', { baseUrl: 'http://i.test/api/', orgId: 'org-1' }],
  ])('%s: the base, the org header and the token are the same', async (_n, o) => {
    seen.length = 0
    await createInvoiceClient({ ...o, token: 't', fetch: f }).list()
    expect(seen).toEqual([{ method: 'GET', url: 'http://i.test/api/invoices', org: 'org-1', auth: 'Bearer t', body: undefined }])
  })
  it('withOrg moves to another org, whichever spelling the client was built with', async () => {
    for (const o of [{ base_url: 'http://i.test' }, { baseUrl: 'http://i.test' }]) {
      seen.length = 0
      await new InvoiceClient({ ...o, org_id: 'org-1', fetch: f }).withOrg('org-2').list()
      expect(seen[0]!.org).toBe('org-2')
    }
  })
  it('needs a base', () => { expect(() => new InvoiceClient({})).toThrow(/base_url/) })
})

describe('what comes back', () => {
  it('is the service\'s snake_case, and the old names read the same values', async () => {
    const c = new InvoiceClient({ base_url: 'http://i.test', fetch: f })
    const inv = await c.get('i1')
    expect(inv.total_cents).toBe(1000)
    expect(inv.totalCents).toBe(1000) // deprecated
    expect(inv.shortId).toBe('sh1')
    expect(inv.customerName).toBe('Acme')
    expect(inv.balanceCents).toBe(750)
    expect(inv.dueAt).toBeNull()
    expect(inv.lines[0]!.unitPriceCents).toBe(500)
    expect(inv.lines[0]!.unit_price_cents).toBe(500)
    expect((await c.list())[0]!.createdAt).toBe(1)
    const [t] = await c.invoiceTransactions('i1')
    expect([t!.amountCents, t!.invoiceNumber, t!.customerId, t!.createdAt]).toEqual([250, 7, 'c1', 3])
    expect((await c.transactions())[0]!.amount_cents).toBe(250)
  })
  it('the old names are not data: JSON and equality see the snake_case object only', async () => {
    const inv = await new InvoiceClient({ base_url: 'http://i.test', fetch: f }).get('i1')
    expect(JSON.parse(JSON.stringify(inv))).toEqual(INVOICE)
    expect(inv).toEqual(INVOICE)
    expect(Object.keys(inv).some((k) => /[A-Z]/.test(k))).toBe(false)
  })
})

describe('what goes out', () => {
  const c = () => new InvoiceClient({ base_url: 'http://i.test', fetch: f })
  it('camelCase input is sent as snake_case', async () => {
    seen.length = 0
    await c().create({ customerId: 'c1', currency: 'EUR', lines: [{ description: 'x', quantity: 2, unitPriceCents: 500, productId: 'p' }] })
    await c().update('i1', { customerId: 'c2', lines: [{ description: 'y', quantity: 1, unitPriceCents: 1 }] })
    await c().finalize('i1', { issuedAt: 5, dueAt: 9 })
    await c().recordPayment('i1', { amountCents: 100, method: 'bank' })
    expect(seen.map((s) => s.body)).toEqual([
      { customer_id: 'c1', currency: 'EUR', lines: [{ description: 'x', quantity: 2, unit_price_cents: 500, product_id: 'p' }] },
      { customer_id: 'c2', lines: [{ description: 'y', quantity: 1, unit_price_cents: 1 }] },
      { issued_at: 5, due_at: 9 },
      { amount_cents: 100, method: 'bank' },
    ])
  })
  it('snake_case input is sent as it is, and the new name wins when both are given', async () => {
    seen.length = 0
    await c().create({ customer_id: 'c1', customerId: 'old', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 5, unitPriceCents: 9 }] })
    await c().recordPayment('i1', { amount_cents: 7, amountCents: 8 })
    expect(seen.map((s) => s.body)).toEqual([
      { customer_id: 'c1', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 5 }] },
      { amount_cents: 7 },
    ])
  })
})

describe('the source is snake_case', () => {
  it('compat.ts is the only place the old names live', async () => {
    const { readdirSync, readFileSync } = await import('node:fs')
    const { resolve, join, dirname } = await import('node:path')
    const { fileURLToPath } = await import('node:url')
    const src = resolve(dirname(fileURLToPath(import.meta.url)), '..')
    const OLD = /\.(customerId|customerName|shortId|subtotalCents|totalCents|amountPaidCents|balanceCents|issuedAt|dueAt|createdAt|updatedAt|unitPriceCents|amountCents|productId|invoiceId|invoiceNumber|userId|orgId|baseUrl)\b/
    for (const f of readdirSync(src).filter((x) => x.endsWith('.ts') && !['compat.ts', 'graphql.ts'].includes(x))) {
      const hits = readFileSync(join(src, f), 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLD.test(l) && !/deprecated|Deprecated/i.test(l))
      expect(hits, f).toEqual([])
    }
  })
})
