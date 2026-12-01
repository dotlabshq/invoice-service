import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import {
  bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase,
} from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Invoice = {
  id: string; short_id: string; number: number | null; status: string
  customer_id: string; customer_name: string | null; currency: string
  subtotal_cents: number; total_cents: number; amount_paid_cents: number; balance_cents: number
}

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void

const CUSTOMER = { id: 'cus_1', name: 'Acme GmbH' }
const json = <T>(res: Response) => res.json() as Promise<T>

/** One line, 2 × 49.00 = 98.00. */
const draft = (over: Record<string, unknown> = {}, o?: { org?: string | null }) =>
  app.post('/invoices', {
    customer_id: 'cus_1',
    currency: 'EUR',
    lines: [{ description: 'Managed Postgres', quantity: 2, unit_price_cents: 4900 }],
    ...over,
  }, o)

const arrange = (extra: Record<string, string> = {}) =>
  fakeOrgService({ [orgId]: 'owner', ...extra }, { customers: { cus_1: CUSTOMER } })

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = arrange()
})
afterEach(() => restoreOrg())

// ── the two gates every request passes ───────────────────────────────────────

describe('a request needs an identity and an org', () => {
  it('no token is 401', async () => {
    expect((await app.unauth('/invoices')).status).toBe(401)
  })

  it('no X-Org-Id is 400', async () => {
    const res = await app.get('/invoices', { org: null })
    expect(res.status).toBe(400)
    expect((await json<{ error: string }>(res)).error).toBe('org_required')
  })

  it('an org the caller is not a member of is 403', async () => {
    expect((await app.get('/invoices', { org: 'org-somebody-elses' })).status).toBe(403)
  })
})

// ── the customer an invoice is for ───────────────────────────────────────────

describe('an invoice is addressed to a customer that exists', () => {
  it('resolves the reference and snapshots the name', async () => {
    const res = await draft()
    expect(res.status).toBe(201)
    const { invoice } = await json<{ invoice: Invoice }>(res)
    expect(invoice.customer_id).toBe('cus_1')
    // Snapshotted, not looked up later: an invoice is a point-in-time record,
    // and renaming the customer must not rewrite a document already sent.
    expect(invoice.customer_name).toBe('Acme GmbH')
  })

  it('a customer nobody has is 404, and nothing is written', async () => {
    const res = await draft({ customer_id: 'cus_ghost' })
    expect(res.status).toBe(404)
    expect((await json<{ error: string }>(res)).error).toBe('customer_not_found')

    const list = await json<{ invoices: Invoice[] }>(await app.get('/invoices'))
    expect(list.invoices).toHaveLength(0)
  })
})

// ── the life of an invoice ───────────────────────────────────────────────────

describe('draft → finalized → paid', () => {
  it('a draft has no number and can be edited', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    expect(invoice.status).toBe('draft')
    expect(invoice.number).toBeNull()
    expect(invoice.total_cents).toBe(9800)

    const res = await app.patch(`/invoices/${invoice.short_id}`, {
      lines: [{ description: 'Managed Postgres', quantity: 3, unit_price_cents: 4900 }],
    })
    expect(res.status).toBe(200)
    expect((await json<{ invoice: Invoice }>(res)).invoice.total_cents).toBe(14700)
  })

  it('finalizing gives it a number, and numbers run consecutively per org', async () => {
    const a = (await json<{ invoice: Invoice }>(await draft())).invoice
    const b = (await json<{ invoice: Invoice }>(await draft())).invoice

    const fa = await json<{ invoice: Invoice }>(await app.post(`/invoices/${a.id}/finalize`, {}))
    const fb_ = await json<{ invoice: Invoice }>(await app.post(`/invoices/${b.id}/finalize`, {}))
    expect(fa.invoice.number).toBe(1)
    expect(fb_.invoice.number).toBe(2)
    expect(fa.invoice.status).toBe('finalized')
  })

  it('a finalized invoice is frozen', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    await app.post(`/invoices/${invoice.id}/finalize`, {})

    const res = await app.patch(`/invoices/${invoice.id}`, {
      lines: [{ description: 'Something else', quantity: 1, unit_price_cents: 100 }],
    })
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('not_draft')
  })

  it('a payment moves the balance, and covering the total marks it paid', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    await app.post(`/invoices/${invoice.id}/finalize`, {})

    const part = await json<{ invoice: Invoice }>(
      await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 4000, method: 'bank' }),
    )
    expect(part.invoice.status).toBe('finalized')
    expect(part.invoice.balance_cents).toBe(5800)

    const rest = await json<{ invoice: Invoice }>(
      await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 5800 }),
    )
    expect(rest.invoice.status).toBe('paid')
    expect(rest.invoice.balance_cents).toBe(0)
  })

  it('a draft cannot be paid — nothing was issued', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    const res = await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 100 })
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('not_finalized')
  })

  it('a paid invoice cannot be voided', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    await app.post(`/invoices/${invoice.id}/finalize`, {})
    await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 9800 })

    const res = await app.post(`/invoices/${invoice.id}/void`, {})
    expect(res.status).toBe(409)
    expect((await json<{ error: string }>(res)).error).toBe('already_paid')
  })

  it('a finalized invoice can be', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    await app.post(`/invoices/${invoice.id}/finalize`, {})
    const res = await app.post(`/invoices/${invoice.id}/void`, { reason: 'issued in error' })
    expect(res.status).toBe(200)
    expect((await json<{ invoice: Invoice }>(res)).invoice.status).toBe('void')
  })
})

// ── payments are visible as money movements ──────────────────────────────────

describe('transactions', () => {
  it('every payment shows up in the org ledger', async () => {
    const { invoice } = await json<{ invoice: Invoice }>(await draft())
    await app.post(`/invoices/${invoice.id}/finalize`, {})
    await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 4000 })
    await app.post(`/invoices/${invoice.id}/payments`, { amount_cents: 1000 })

    const { transactions } = await json<{ transactions: { amount_cents: number }[] }>(
      await app.get('/transactions'),
    )
    expect(transactions.map((t) => t.amount_cents).sort((a, b) => a - b)).toEqual([1000, 4000])
  })
})

// ── org isolation ────────────────────────────────────────────────────────────

describe('one organization, one ledger', () => {
  it('lists what this org billed, and nothing another org billed', async () => {
    const other = newOrgId()
    restoreOrg()
    restoreOrg = arrange({ [other]: 'owner' })

    await draft()
    await draft({}, { org: other })

    const ours = await json<{ invoices: Invoice[] }>(await app.get('/invoices'))
    const theirs = await json<{ invoices: Invoice[] }>(await app.get('/invoices', { org: other }))
    expect(ours.invoices).toHaveLength(1)
    expect(theirs.invoices).toHaveLength(1)
    expect(ours.invoices[0]!.id).not.toBe(theirs.invoices[0]!.id)
  })

  it('numbering restarts per organization', async () => {
    const other = newOrgId()
    restoreOrg()
    restoreOrg = arrange({ [other]: 'owner' })

    const a = (await json<{ invoice: Invoice }>(await draft())).invoice
    await app.post(`/invoices/${a.id}/finalize`, {})

    const b = (await json<{ invoice: Invoice }>(await draft({}, { org: other }))).invoice
    const fb_ = await json<{ invoice: Invoice }>(await app.post(`/invoices/${b.id}/finalize`, {}, { org: other }))
    expect(fb_.invoice.number).toBe(1)
  })

  it('an invoice added under a slug is found under the id', async () => {
    restoreOrg()
    restoreOrg = fakeOrgService({ [orgId]: 'owner' }, { aliases: { acme: orgId }, customers: { cus_1: CUSTOMER } })

    await draft({}, { org: 'acme' })
    const byId = await json<{ invoices: Invoice[] }>(await app.get('/invoices', { org: orgId }))
    expect(byId.invoices).toHaveLength(1)
  })
})

// ── where the routes live ────────────────────────────────────────────────────

describe('mount paths', () => {
  it('serves the same resource at the root and under the legacy /v1 prefix', async () => {
    await draft()
    const root = await app.get('/invoices')
    const legacy = await app.get('/v1/invoices')
    expect(root.status).toBe(200)
    expect(await root.json()).toEqual(await legacy.json())
  })

  it('answers the manifest without a token', async () => {
    const res = await app.app.fetch(new Request('http://localhost/.well-known/service'))
    expect(res.status).toBe(200)
    expect(await json<{ name: string; api_version: string }>(res)).toMatchObject({
      name: 'invoice', api_version: '2.0',
    })
  })
})
