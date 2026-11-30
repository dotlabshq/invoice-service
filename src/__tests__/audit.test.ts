/**
 * Workspace ADR 0004 §6: every event says who caused it. For each write route, each kind of principal that can
 * reach it (a signed-in person, the same person by API token, an agent, an organization's key, a service), the stored
 * event is read back raw and its `actor` and the whole `metadata.audit` are asserted: invoice events, and the
 * transaction a payment writes into its own stream.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
type Ev = { type: string; actor?: string; payload: Record<string, any>; metadata?: { audit?: Record<string, unknown> }; correlationId?: string }

let fb: TestFoldBase
let app: App
let orgId: string
let restoreOrg: () => void
let reqN = 0
const USER = 'u-ada'

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' })
})
afterEach(() => restoreOrg())

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const stream = async (id: string) => (await raw().readStream(id)) as unknown as Ev[]

interface Kind { name: string; token: () => string; actor: () => string; audit: () => Record<string, unknown> }
const KINDS: Kind[] = [
  { name: 'a signed-in person', token: () => makeToken(USER), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'session' }) },
  { name: 'the same person by API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 'tok_1', access: ['read', 'write'] }), actor: () => `user:${USER}`,
    audit: () => ({ kind: 'human', actor: `user:${USER}`, actor_id: USER, via: 'token', credential_id: 'tok_1' }) },
  { name: 'an agent', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 'tok_2', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), actor: () => 'agent:dev@ada',
    audit: () => ({ kind: 'agent', actor: 'agent:dev@ada', actor_id: 'agt-1', via: 'token', on_behalf_of: `user:${USER}`, credential_id: 'tok_2' }) },
  { name: 'an organization\'s key', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'member', access: ['read', 'write'] }), actor: () => `machine:key-1@${orgId}`,
    audit: () => ({ kind: 'machine', actor: `machine:key-1@${orgId}`, actor_id: 'key-1', via: 'key', credential_id: 'key-1' }) },
  { name: 'a service', token: () => makeServiceToken('stripe-service'), actor: () => 'service:stripe-service',
    audit: () => ({ kind: 'service', actor: 'service:stripe-service', actor_id: 'stripe-service', via: 'client' }) },
]

async function call(method: string, path: string, token: string, body?: unknown) {
  const id = `req-audit-${String(++reqN).padStart(4, '0')}`
  const res = await app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId, 'X-Request-Id': id },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
  return { res, id, status: res.status }
}
const invoiceOf = async (r: { res: Response }) => ((await r.res.clone().json()) as Record<string, any>)['invoice'].id as string
const LINES = [{ description: 'Managed Postgres', quantity: 2, unit_price_cents: 4900 }]

describe.each(KINDS)('$name writes', (k) => {
  const want = (req: string) => ({ actor: k.actor(), audit: { ...k.audit(), client: 'api', org_id: orgId, request_id: req } })
  const expectAudit = (ev: Ev, req: string) => {
    const w = want(req)
    expect(ev.actor).toBe(w.actor)
    expect(ev.metadata?.audit).toEqual(w.audit)
    expect(ev.correlationId).toBe(req)
  }

  it('draft, update, finalize: every event carries the envelope of its own request', async () => {
    const created = await call('POST', '/api/invoices', k.token(), { customer_id: 'cus_1', currency: 'EUR', lines: LINES })
    expect(created.status).toBe(201)
    const id = await invoiceOf(created)
    expect((await stream(id))[0]!.type).toBe('InvoiceDrafted')
    expectAudit((await stream(id))[0]!, created.id)

    const updated = await call('PATCH', `/api/invoices/${id}`, k.token(), { lines: LINES })
    expect(updated.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('InvoiceUpdated')
    expectAudit((await stream(id)).at(-1)!, updated.id)

    const finalized = await call('POST', `/api/invoices/${id}/finalize`, k.token(), {})
    expect(finalized.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('InvoiceFinalized')
    expectAudit((await stream(id)).at(-1)!, finalized.id)
  })

  it('payment: the invoice event and the transaction it writes both carry the envelope', async () => {
    const id = await invoiceOf(await call('POST', '/api/invoices', makeToken('u-owner'), { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))
    await call('POST', `/api/invoices/${id}/finalize`, makeToken('u-owner'), {})
    const paid = await call('POST', `/api/invoices/${id}/payments`, k.token(), { amount_cents: 1000, method: 'bank' })
    expect(paid.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('PaymentRecorded')
    expectAudit((await stream(id)).at(-1)!, paid.id)

    const txn = ((await raw().query('transactions', {})).rows[0] as { id: string }).id
    expect((await stream(txn))[0]!.type).toBe('TransactionRecorded')
    expectAudit((await stream(txn))[0]!, paid.id)
  })

  it('external number of an issued invoice: carries the envelope', async () => {
    const id = await invoiceOf(await call('POST', '/api/invoices', makeToken('u-owner'), { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))
    await call('POST', `/api/invoices/${id}/finalize`, makeToken('u-owner'), {})
    const set = await call('PUT', `/api/invoices/${id}/external-number`, k.token(), { external_number: `GIB-${reqN}` })
    expect(set.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('InvoiceExternalNumberSet')
    expectAudit((await stream(id)).at(-1)!, set.id)
  })

  it('void: carries the envelope', async () => {
    const id = await invoiceOf(await call('POST', '/api/invoices', makeToken('u-owner'), { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))
    await call('POST', `/api/invoices/${id}/finalize`, makeToken('u-owner'), {})
    const voided = await call('POST', `/api/invoices/${id}/void`, k.token(), { reason: 'oops' })
    expect(voided.status).toBe(200)
    expect((await stream(id)).at(-1)!.type).toBe('InvoiceVoided')
    expectAudit((await stream(id)).at(-1)!, voided.id)
  })
})

describe('no event is written without one', () => {
  it('every event in the log has an actor string and the envelope', async () => {
    const t = makeToken(USER)
    const id = await invoiceOf((await call('POST', '/api/invoices', t, { customer_id: 'cus_1', currency: 'EUR', lines: LINES })))
    await call('POST', `/api/invoices/${id}/finalize`, t, {})
    await call('POST', `/api/invoices/${id}/payments`, t, { amount_cents: 100 })
    const all = (await raw().readAll({ limit: 100_000 })) as unknown as Ev[]
    expect(all.length).toBeGreaterThanOrEqual(4)
    for (const e of all) {
      expect(e.actor, e.type).toMatch(/^(user|agent|machine|service):/)
      expect(e.metadata?.audit, e.type).toMatchObject({ org_id: orgId, client: 'api' })
    }
  })
})
