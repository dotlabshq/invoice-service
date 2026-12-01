/**
 * Who may write (workspace ADR 0004): every write route against every kind of principal. For each, the answer is
 * asserted, and a refused write must store nothing: the log does not move.
 *
 * org-service is stood in for by setup.ts: it answers with the actions the person's role allows, and drops the
 * ones that write when the credential says `access: ['read']`, as the real one does.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FoldBase } from '@baseworks/foldbase'
import { signHs256Jwt } from '@baseworks/auth/jwt'
import { JWT_SECRET, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let other: string
let restoreOrg: () => void
const USER = 'u-ada'

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  orgId = newOrgId(); other = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'member', [other]: 'owner' })
})
afterEach(() => restoreOrg())

const sign = (claims: Record<string, unknown>) => signHs256Jwt(claims as never, JWT_SECRET, 3600)
const raw = () => new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: orgId }).withAuth({ uid: 'invoice-service', role: 'admin' })
const json = async (res: Response) => (await res.json()) as Record<string, any>

async function call(method: string, path: string, token: string, body?: unknown, org = orgId) {
  return app.app.fetch(new Request(`http://localhost${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': org },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }))
}

const LINES = [{ description: 'Managed Postgres', quantity: 2, unit_price_cents: 4900 }]
const events = async () => (await raw().readAll({ limit: 100_000 })).length

interface Kind { name: string; token: () => string; org?: () => string; allowed: boolean }
const KINDS: Kind[] = [
  { name: 'a signed-in person', token: () => makeToken(USER), allowed: true },
  { name: 'the same person by a read-only API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't1', access: ['read'] }), allowed: false },
  { name: 'the same person by a write API token', token: () => sign({ sub: USER, type: 'human', kind: 'human', via: 'token', credential_id: 't2', access: ['read', 'write'] }), allowed: true },
  { name: 'an agent of that person, read-only', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't3', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read'] }), allowed: false },
  { name: 'an agent of that person, write', token: () => sign({ sub: 'agt-1', type: 'assistant', kind: 'agent', via: 'token', credential_id: 't4', on_behalf_of: `user:${USER}`, actor: 'agent:dev@ada', access: ['read', 'write'] }), allowed: true },
  { name: 'an organization key, read', token: () => sign({ sub: 'key-1', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-1', org_id: orgId, role: 'member', access: ['read'] }), allowed: false },
  { name: 'an organization key, write', token: () => sign({ sub: 'key-2', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-2', org_id: orgId, role: 'member', access: ['read', 'write'] }), allowed: true },
  { name: 'a service', token: () => makeServiceToken('stripe-service'), allowed: true },
  { name: 'a credential of another organization', token: () => sign({ sub: 'key-9', type: 'service', kind: 'machine', via: 'key', credential_id: 'key-9', org_id: other, role: 'owner', access: ['read', 'write'] }), allowed: false },
]

/** The write routes, each with what it needs to exist before it is called. */
const MIRROR = {
  source: 'stripe', external_ref: { system: 'stripe', id: 'in_1' }, customer_id: 'cus_1', currency: 'EUR', lines: [{ description: 'x', quantity: 1, unit_price_cents: 100, amount_cents: 100 }],
  subtotal_cents: 100, tax_cents: 0, total_cents: 100, status: 'finalized', document_date: '2026-01-05', provider_updated_at: 5,
}
const ROUTES: Array<{ name: string; setup: 'none' | 'draft' | 'finalized'; run: (token: string, ref: string) => Promise<Response>; ok: number }> = [
  { name: 'POST /invoices', setup: 'none', ok: 201, run: (t) => call('POST', '/api/invoices', t, { customer_id: 'cus_1', currency: 'EUR', lines: LINES }) },
  { name: 'PATCH /invoices/:ref', setup: 'draft', ok: 200, run: (t, ref) => call('PATCH', `/api/invoices/${ref}`, t, { lines: [{ description: 'x', quantity: 1, unit_price_cents: 100 }] }) },
  { name: 'POST /invoices/:ref/finalize', setup: 'draft', ok: 200, run: (t, ref) => call('POST', `/api/invoices/${ref}/finalize`, t, {}) },
  { name: 'POST /invoices/:ref/payments', setup: 'finalized', ok: 200, run: (t, ref) => call('POST', `/api/invoices/${ref}/payments`, t, { amount_cents: 100 }) },
  { name: 'PUT /invoices/mirror', setup: 'none', ok: 200, run: (t) => call('PUT', '/api/invoices/mirror', t, MIRROR) },
  { name: 'POST /invoices/:ref/void', setup: 'finalized', ok: 200, run: (t, ref) => call('POST', `/api/invoices/${ref}/void`, t, {}) },
]

async function arrange(setup: 'none' | 'draft' | 'finalized'): Promise<string> {
  if (setup === 'none') return ''
  const made = await json(await call('POST', '/api/invoices', makeToken('u-owner'), { customer_id: 'cus_1', currency: 'EUR', lines: LINES }))
  const id = made['invoice'].id as string
  if (setup === 'finalized') await call('POST', `/api/invoices/${id}/finalize`, makeToken('u-owner'), {})
  return id
}

describe.each(KINDS)('$name', (k) => {
  it.each(ROUTES)(`$name: ${'allowed or refused as the manifest says, and a refusal stores nothing'}`, async (r) => {
    const ref = await arrange(r.setup)
    const before = await events()
    const res = await r.run(k.token(), ref)
    if (k.allowed) {
      expect(res.status).toBe(r.ok)
      expect(await events()).toBeGreaterThan(before)
    } else {
      expect(res.status).toBe(403)
      expect(await events()).toBe(before)
    }
  })

  it('reads: allowed for everything that is a member of the organization', async () => {
    const ref = await arrange('draft')
    const res = await call('GET', '/api/invoices', k.token())
    const allowedToRead = k.name !== 'a credential of another organization'
    expect(res.status).toBe(allowedToRead ? 200 : 403)
    if (allowedToRead) expect((await json(await call('GET', `/api/invoices/${ref}`, k.token())))['invoice'].id).toBe(ref)
  })
})

describe('what is refused is refused by permission, and says which', () => {
  it('names the action a read-only credential lacked', async () => {
    const ro = sign({ sub: USER, type: 'human', kind: 'human', via: 'token', access: ['read'] })
    const ref = await arrange('finalized')
    const cases: Array<[Promise<Response>, string]> = [
      [call('POST', '/api/invoices', ro, { customer_id: 'cus_1', currency: 'EUR', lines: LINES }), 'invoice.write'],
      [call('PATCH', `/api/invoices/${ref}`, ro, { customer_id: 'cus_1' }), 'invoice.write'],
      [call('POST', `/api/invoices/${ref}/finalize`, ro, {}), 'invoice.finalize'],
      [call('POST', `/api/invoices/${ref}/payments`, ro, { amount_cents: 1 }), 'invoice.record_payment'],
      [call('POST', `/api/invoices/${ref}/void`, ro, {}), 'invoice.void'],
    ]
    for (const [p, action] of cases) {
      const res = await p
      expect(res.status).toBe(403)
      expect(await json(res)).toMatchObject({ error: 'forbidden', permission: action })
    }
  })

  it('a refused write does not even reach customers-service', async () => {
    restoreOrg()
    const fake = fakeOrgService({ [orgId]: 'member' })
    restoreOrg = fake
    const ro = sign({ sub: USER, type: 'human', kind: 'human', via: 'token', access: ['read'] })
    await call('POST', '/api/invoices', ro, { customer_id: 'cus_1', currency: 'EUR', lines: LINES })
    expect(fake.calls.customers).toEqual([])
  })
})
