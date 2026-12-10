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
  subtotal_cents: 1000, total_cents: 1000, amount_paid_cents: 250, balance_cents: 750, document_date: '2027-01-05', due_date: null, created_at: 1, updated_at: 2,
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
    expect(inv).not.toHaveProperty('dueAt')
    expect([inv.document_date, inv.due_date]).toEqual(['2027-01-05', null])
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

describe('1.1.0: the list filters, the mirror, the fiscal state', () => {
  const sent: Array<{ method: string; url: string; body: unknown }> = []
  const g = (async (url: string, init?: RequestInit) => {
    sent.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (String(url).includes('/mirror')) return new Response(JSON.stringify({ invoice: INVOICE, created: true }))
    if (init?.method === 'POST' || String(url).includes('/refunds/')) return new Response(JSON.stringify({ invoice: INVOICE }))
    if (String(url).includes('/fiscal')) return new Response(JSON.stringify({ invoice: { ...INVOICE, fiscal: { status: 'queued' } } }))
    return new Response(JSON.stringify({ invoices: [INVOICE] }))
  }) as unknown as typeof fetch
  const c = () => new InvoiceClient({ base_url: 'http://i.test/api', fetch: g })

  it('setExternalNumber PUTs the number and reads the invoice', async () => {
    const seen: Array<{ method?: string; url: string; body: unknown }> = []
    const f = (async (url: string, init?: RequestInit) => { seen.push({ method: init?.method, url: String(url), body: JSON.parse(String(init?.body)) }); return new Response(JSON.stringify({ invoice: { ...INVOICE, external_number: 'GIB-1' } })) }) as unknown as typeof fetch
    const inv = await new InvoiceClient({ base_url: 'http://i.test/api', fetch: f }).setExternalNumber('i1', 'GIB-1')
    expect(seen).toEqual([{ method: 'PUT', url: 'http://i.test/api/invoices/i1/external-number', body: { external_number: 'GIB-1' } }])
    expect(inv.external_number).toBe('GIB-1')
  })

  it('list sends every filter, several payment statuses comma-separated', async () => {
    sent.length = 0
    await c().list({ status: 'finalized', payment_status: ['unpaid', 'partially_paid'], overdue: true, source: 'stripe', fiscal_status: 'queued', customer_id: 'c1', limit: 5 })
    const q = new URL(sent[0]!.url).searchParams
    expect(Object.fromEntries(q)).toEqual({ limit: '5', status: 'finalized', payment_status: 'unpaid,partially_paid', overdue: 'true', source: 'stripe', fiscal_status: 'queued', customer_id: 'c1' })
    sent.length = 0
    await c().list({ payment_status: 'paid', overdue: false })
    expect(Object.fromEntries(new URL(sent[0]!.url).searchParams)).toEqual({ payment_status: 'paid', overdue: 'false' })
  })
  it('mirror PUTs the whole document; setFiscal PUTs the state; both read the old names too', async () => {
    sent.length = 0
    const doc = { source: 'stripe' as const, external_ref: { system: 'stripe', id: 'in_1' }, customer_id: 'c1', currency: 'USD', lines: [], subtotal_cents: 0, tax_cents: 0, total_cents: 0, status: 'finalized' as const, issued_at: 1, provider_updated_at: 2 }
    const r = await c().mirror(doc)
    expect(sent[0]).toEqual({ method: 'PUT', url: 'http://i.test/api/invoices/mirror', body: doc })
    expect(r.created).toBe(true)
    expect(r.invoice.totalCents).toBe(1000)
    const inv = await c().setFiscal('i1', { status: 'queued', system: 'gib' })
    expect(sent[1]).toEqual({ method: 'PUT', url: 'http://i.test/api/invoices/i1/fiscal', body: { status: 'queued', system: 'gib' } })
    expect(inv.fiscal?.status).toBe('queued')
  })
  it('2.0: dates go as days, lists take from and to, the external number can be cleared', async () => {
    const sent: Array<[string, string, unknown]> = []
    const fetcher = (async (url: string, init?: RequestInit) => {
      sent.push([init?.method ?? 'GET', url.replace('http://i.test/api', ''), init?.body ? JSON.parse(String(init.body)) : undefined])
      return new Response(JSON.stringify({ invoice: { lines: [] }, invoices: [], transactions: [] }))
    }) as unknown as typeof fetch
    const client = createInvoiceClient({ base_url: 'http://i.test/api', fetch: fetcher })
    await client.finalize('i1', { document_date: '2027-01-05', due_date: '2027-02-05' })
    await client.recordPayment('i1', { amount_cents: 1, document_date: '2027-01-06' })
    await client.void('i1', 'twice', { void_date: '2027-01-07' })
    await client.void('i1')
    await client.list({ from: '2027-01-01', to: '2027-01-31' })
    await client.transactions({ from: '2027-01-01' })
    await client.invoiceTransactionsPage('i1', { to: '2027-01-31' })
    await client.clearExternalNumber('i1')
    await client.setExternalNumber('i2', 'N-1', { from_invoice_id: 'i1' })
    await client.setExternalNumber('i2', 'N-2')
    await client.setNumbering({ prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 })
    expect(sent).toEqual([
      ['POST', '/invoices/i1/finalize', { document_date: '2027-01-05', due_date: '2027-02-05' }],
      ['POST', '/invoices/i1/payments', { amount_cents: 1, document_date: '2027-01-06' }],
      ['POST', '/invoices/i1/void', { reason: 'twice', void_date: '2027-01-07' }],
      ['POST', '/invoices/i1/void', { reason: '' }],
      ['GET', '/invoices?from=2027-01-01&to=2027-01-31', undefined],
      ['GET', '/transactions?from=2027-01-01', undefined],
      ['GET', '/invoices/i1/payments?to=2027-01-31', undefined],
      ['DELETE', '/invoices/i1/external-number', undefined],
      ['PUT', '/invoices/i2/external-number', { external_number: 'N-1', from_invoice_id: 'i1' }],
      ['PUT', '/invoices/i2/external-number', { external_number: 'N-2' }],
      ['PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 }],
    ])
  })

  it('numbering: get, set and clear; list filters by external_number', async () => {
    sent.length = 0
    const h = (async (url: string, init?: RequestInit) => {
      sent.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined })
      if (init?.method === 'DELETE') return new Response(JSON.stringify({ numbering: null }))
      return new Response(JSON.stringify({ numbering: { prefix: 'BSF', digits: 9, yearly: true, next: 148, next_text: 'BSF2026000000148', updated_at: 1 }, invoices: [] }))
    }) as unknown as typeof fetch
    const cl = new InvoiceClient({ base_url: 'http://i.test/api', fetch: h })
    expect((await cl.getNumbering())?.next_text).toBe('BSF2026000000148')
    await cl.setNumbering({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })
    await cl.clearNumbering()
    await cl.list({ external_number: 'X-1' })
    expect(sent.map((s) => [s.method, s.url.replace('http://i.test/api', ''), s.body])).toEqual([
      ['GET', '/settings/numbering', undefined],
      ['PUT', '/settings/numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 148 }],
      ['DELETE', '/settings/numbering', undefined],
      ['GET', '/invoices?external_number=X-1', undefined],
    ])
  })
  it('recordPayment sends payment_id', async () => {
    sent.length = 0
    await c().recordPayment('i1', { amount_cents: 5, payment_id: 'pay_1' })
    expect(sent[0]!.body).toEqual({ amount_cents: 5, payment_id: 'pay_1' })
  })
  it('2.1: recordRefund puts the refund at the payment, the ids escaped; the list filters by refund_status', async () => {
    sent.length = 0
    await c().recordRefund('i1', 'pi_1/x', 'stripe:re_1', { amount_cents: 5, status: 'succeeded', document_date: '2026-12-01' })
    await c().list({ refund_status: ['refunded', 'partially_refunded'] })
    expect(sent.map((s) => [s.method, s.url.replace('http://i.test/api', ''), s.body])).toEqual([
      ['PUT', '/invoices/i1/payments/pi_1%2Fx/refunds/stripe%3Are_1', { amount_cents: 5, status: 'succeeded', document_date: '2026-12-01' }],
      ['GET', '/invoices?refund_status=refunded%2Cpartially_refunded', undefined],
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
    // cli.ts is left out: `opts.customerId` is the name commander gives `--customer-id`
    for (const f of readdirSync(src).filter((x) => x.endsWith('.ts') && !['compat.ts', 'graphql.ts', 'cli.ts'].includes(x))) {
      const hits = readFileSync(join(src, f), 'utf8').split('\n').map((l, i) => [i + 1, l] as const).filter(([, l]) => OLD.test(l) && !/deprecated|Deprecated/i.test(l))
      expect(hits, f).toEqual([])
    }
  })
})
