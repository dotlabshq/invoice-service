/// <reference types="vitest/globals" />
import { beforeAll, afterEach, afterAll, describe, it, expect } from 'vitest'
import { http, HttpResponse } from 'msw'
import { run, mocks, server } from './helpers.js'
import { TEST_BASE } from './helpers.js'

beforeAll(() => server.listen({ onUnhandledRequest: 'warn' }))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const DRAFT = {
  id: '019f6a3e-1111-7c71-beff-496d1be3fd1f',
  short_id: 'inv9x2',
  number: null,
  number_text: null,
  external_number: null,
  status: 'draft',
  customer_id: 'cst1',
  customer_name: 'Acme Co',
  currency: 'USD',
  lines: [{ description: 'Consulting', quantity: 10, unit_price_cents: 15000, amount_cents: 150000, product_id: null }],
  subtotal_cents: 150000,
  total_cents: 150000,
  amount_paid_cents: 0,
  balance_cents: 150000,
  issued_at: null,
  due_at: null,
  created_at: 1784200000000,
  updatedAt: 1784200000000,
}
const FINAL = { ...DRAFT, number: 1, number_text: '1', status: 'finalized', issued_at: 1784200000000 }
const PAID = { ...FINAL, status: 'paid', amount_paid_cents: 150000, balance_cents: 0 }

describe('dtab invoices (list filters)', () => {
  it('sends every filter, on the bare command and on ls, and shows the payment column', async () => {
    let seen = ''
    server.use(http.get(`${TEST_BASE}/invoices`, ({ request }) => {
      seen = new URL(request.url).search
      return HttpResponse.json({ invoices: [{ ...DRAFT, status: 'finalized', payment_status: 'unpaid' }] })
    }))
    const r = await run(['invoices', '--payment-status', 'unpaid,partially_paid', '--overdue', '--source', 'stripe', '--fiscal-status', 'queued', '--customer-id', 'cst1', '--status', 'finalized'])
    expect(r.exitCode).toBe(0)
    const q = Object.fromEntries(new URLSearchParams(seen))
    expect(q).toEqual({ status: 'finalized', payment_status: 'unpaid,partially_paid', overdue: 'true', source: 'stripe', fiscal_status: 'queued', customer_id: 'cst1' })
    expect(r.stdout).toContain('PAYMENT')
    expect(r.stdout).toContain('unpaid')
    await run(['invoices', 'ls', '--overdue', '--payment-status', 'paid'])
    expect(Object.fromEntries(new URLSearchParams(seen))).toEqual({ payment_status: 'paid', overdue: 'true' })
  })
})

describe('dtab invoices (list)', () => {
  it('columns incl. NO/STATUS/TOTAL/BALANCE, draft NO shows —', async () => {
    mocks.mockGet('/invoices', { invoices: [DRAFT, FINAL] })
    const r = await run(['invoices'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('inv9x2')
    expect(r.stdout).toContain('Acme Co')
    expect(r.stdout).toContain('1500.00 USD') // 150000 cents
    expect(r.stdout).toContain('#1') // finalized number
    expect(r.stdout).toContain('—') // draft number
  })

  it('inv + invoice aliases list', async () => {
    mocks.mockGet('/invoices', { invoices: [DRAFT] })
    expect((await run(['inv'])).stdout).toContain('inv9x2')
    mocks.mockGet('/invoices', { invoices: [DRAFT] })
    expect((await run(['invoice'])).stdout).toContain('inv9x2')
  })

  it('--status filter passes through', async () => {
    let seen = ''
    server.use(http.get(`${TEST_BASE}/invoices`, ({ request }) => {
      seen = new URL(request.url).search
      return HttpResponse.json({ invoices: [] })
    }))
    await run(['invoices', '--status', 'finalized'])
    expect(seen).toContain('status=finalized')
  })
})

describe('dtab invoices create', () => {
  it('parses --line "desc|qty|price" → cents, sends customer + currency', async () => {
    const cap = mocks.mockPostCapture('/invoices', { invoice: DRAFT })
    const r = await run(['invoices', 'create', '--customer', 'cst1', '--currency', 'USD', '--line', 'Consulting|10|150.00'])
    expect(r.exitCode).toBe(0)
    const body = cap.body as Record<string, unknown>
    expect(body.customer_id).toBe('cst1')
    expect(body.currency).toBe('USD')
    expect(body.lines).toEqual([{ description: 'Consulting', quantity: 10, unit_price_cents: 15000 }])
  })

  it('rejects malformed --line', async () => {
    const r = await run(['invoices', 'create', '--customer', 'c', '--currency', 'USD', '--line', 'bad-line'])
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr).toContain('description|qty|unitPrice')
  })

  it('rejects sub-cent unit price', async () => {
    const r = await run(['invoices', 'create', '--customer', 'c', '--currency', 'USD', '--line', 'X|1|1.999'])
    expect(r.exitCode).not.toBe(0)
    expect(r.stderr).toContain('sub-cent')
  })
})

describe('dtab invoices get / finalize / pay / void', () => {
  it('get shows lines table + totals + balance', async () => {
    mocks.mockGet('/invoices/inv9x2', { invoice: FINAL })
    const r = await run(['invoices', 'get', 'inv9x2'])
    expect(r.stdout).toContain('Consulting')
    expect(r.stdout).toContain('1500.00 USD')
    expect(r.stdout).toContain('#1')
  })

  it('finalize posts to /finalize, shows number', async () => {
    mocks.mockPost('/invoices/inv9x2/finalize', { invoice: FINAL })
    const r = await run(['invoices', 'finalize', 'inv9x2'])
    expect(r.stdout).toContain('#1')
  })

  it('pay converts --amount to cents, posts payment', async () => {
    const cap = mocks.mockPostCapture('/invoices/inv9x2/payments', { invoice: PAID })
    const r = await run(['invoices', 'pay', 'inv9x2', '--amount', '1500.00', '--method', 'bank'])
    expect(r.exitCode).toBe(0)
    const body = cap.body as Record<string, unknown>
    expect(body.amount_cents).toBe(150000)
    expect(body.method).toBe('bank')
    expect(r.stdout).toContain('paid')
  })

  it('void posts to /void', async () => {
    mocks.mockPost('/invoices/inv9x2/void', { invoice: { ...FINAL, status: 'void' } })
    const r = await run(['invoices', 'void', 'inv9x2', '--reason', 'mistake'])
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toContain('inv9x2')
  })
})

describe('dtab invoices (numbers)', () => {
  it('create and finalize pass --number as the external number; the list filters by --external-number', async () => {
    const cap = mocks.mockPostCapture('/invoices', { invoice: DRAFT })
    await run(['invoices', 'create', '--customer', 'cst1', '--currency', 'USD', '--line', 'x|1|1.00', '--number', 'BSF2026000000148'])
    expect(cap.body).toMatchObject({ external_number: 'BSF2026000000148' })
    const fin = mocks.mockPostCapture('/invoices/inv9x2/finalize', { invoice: { ...FINAL, number: null, number_text: 'PORTAL-1', external_number: 'PORTAL-1' } })
    const r = await run(['invoices', 'finalize', 'inv9x2', '--number', 'PORTAL-1'])
    expect(fin.body).toMatchObject({ external_number: 'PORTAL-1' })
    expect(r.stdout).toContain('PORTAL-1')
    let seen = ''
    server.use(http.get(`${TEST_BASE}/invoices`, ({ request }) => { seen = new URL(request.url).search; return HttpResponse.json({ invoices: [{ ...FINAL, number_text: 'BSF2026000000148' }] }) }))
    const list = await run(['invoices', '--external-number', 'BSF2026000000148'])
    expect(Object.fromEntries(new URLSearchParams(seen))).toEqual({ external_number: 'BSF2026000000148' })
    expect(list.stdout).toContain('BSF2026000000148')
  })

  it('set-external-number puts the number on an issued invoice, through either name of the group', async () => {
    let body: unknown
    server.use(http.put(`${TEST_BASE}/invoices/inv9x2/external-number`, async ({ request }) => {
      body = await request.json()
      return HttpResponse.json({ invoice: { ...FINAL, external_number: 'GIB2026000000001' } })
    }))
    for (const group of ['invoices', 'invoice']) {
      body = undefined
      const r = await run([group, 'set-external-number', 'inv9x2', 'GIB2026000000001'])
      expect(r.exitCode).toBe(0)
      expect(body).toEqual({ external_number: 'GIB2026000000001' })
      expect(r.stdout).toContain('GIB2026000000001')
    }
  })

  it('numbering shows the series, sets it, clears it', async () => {
    mocks.mockGet('/settings/numbering', { numbering: { prefix: 'BSF', digits: 9, yearly: true, next: 149, next_text: 'BSF2026000000149', updated_at: 1 } })
    const shown = await run(['invoices', 'numbering'])
    expect(shown.exitCode).toBe(0)
    expect(shown.stdout).toContain('BSF2026000000149')
    let body: unknown
    server.use(http.put(`${TEST_BASE}/settings/numbering`, async ({ request }) => {
      body = await request.json()
      return HttpResponse.json({ numbering: { prefix: 'BSF', digits: 9, yearly: true, next: 148, next_text: 'BSF2026000000148', updated_at: 2 } })
    }))
    const set = await run(['invoices', 'numbering', 'set', '--prefix', 'BSF', '--digits', '9', '--yearly', '--next', '148', '--time-zone', 'Europe/Istanbul'])
    expect(set.exitCode).toBe(0)
    expect(body).toEqual({ prefix: 'BSF', digits: 9, yearly: true, next: 148, time_zone: 'Europe/Istanbul' })
    mocks.mockGet('/settings/numbering', { numbering: null })
    expect((await run(['invoices', 'numbering'])).stdout).toContain('1, 2, 3')
  })
})
