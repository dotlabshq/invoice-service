/**
 * The mounts (workspace ADR 0003) and the permission gate: the API under `/api`, `/healthz` at the root only, the
 * two older mounts kept for now, every route asking org-service for a permission, never for a role, a permission
 * answer remembered per credential and never per person, and customers-service called with the realm token.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generateKeyPairSync } from 'node:crypto'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { FoldBase } from '@baseworks/foldbase'
import {
  realm, bootTestFoldBase, fakeOrgService, makeServiceToken, makeTestApp, makeToken, newOrgId, type FakeOrgOptions, type TestFoldBase,
} from './setup.js'
import { createApp, registerDefinitions } from '../app.js'
import { INVOICE_ACTIONS, orgAccess, registerWithOrg } from '../lib/org.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let orgId: string
let restore: ReturnType<typeof fakeOrgService> | undefined

const json = async <T>(res: Response) => (await res.json()) as T
const as = (role: string, o: FakeOrgOptions = {}) => { restore?.(); restore = fakeOrgService({ [orgId]: role }, o) }
const LINES = [{ description: 'Managed Postgres', quantity: 2, unit_price_cents: 4900 }]
const NEW = { customer_id: 'cus_1', currency: 'EUR', lines: LINES }

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => { orgId = newOrgId(); app = await makeTestApp(fb, orgId); as('owner') })
afterEach(() => { restore?.(); restore = undefined })

describe('the API is under /api', () => {
  it('answers there, discovery and the contract included', async () => {
    expect((await app.post('/api/invoices', NEW)).status).toBe(201)
    expect((await json<{ invoices: unknown[] }>(await app.get('/api/invoices'))).invoices).toHaveLength(1)
    expect((await json<{ name: string }>(await app.unauth('/api/.well-known/service'))).name).toBe('invoice')
    expect((await app.unauth('/api/openapi.yaml')).status).toBe(200)
  })

  it('/healthz is at the root only, so no published prefix reaches it', async () => {
    expect((await app.unauth('/healthz')).status).toBe(200)
    expect((await app.unauth('/api/healthz')).status).toBe(401)
  })

  it('the older mounts still answer, with the same gates', async () => {
    expect((await app.post('/invoices', NEW)).status).toBe(201)
    expect((await app.get('/invoices')).status).toBe(200)
    expect((await app.get('/v1/invoices')).status).toBe(200)
    expect((await app.unauth('/.well-known/service')).status).toBe(200)
    expect((await app.unauth('/openapi.yaml')).status).toBe(200)
    as('viewer')
    expect((await app.post('/v1/invoices', NEW)).status).toBe(403)
  })
})

describe('a route asks for a permission', () => {
  it('a viewer reads, the ledger included, and cannot write', async () => {
    const made = await json<{ invoice: { id: string } }>(await app.post('/api/invoices', NEW))
    as('viewer')
    expect((await app.get('/api/invoices')).status).toBe(200)
    expect((await app.get(`/api/invoices/${made.invoice.id}`)).status).toBe(200)
    expect((await app.get(`/api/invoices/${made.invoice.id}/payments`)).status).toBe(200)
    expect((await app.get('/api/transactions')).status).toBe(200)
    const refused = await app.post('/api/invoices', NEW)
    expect(refused.status).toBe(403)
    expect(await json(refused)).toMatchObject({ error: 'forbidden', permission: 'invoice.write' })
    expect(await json(await app.post(`/api/invoices/${made.invoice.id}/finalize`, {}))).toMatchObject({ permission: 'invoice.finalize' })
  })

  it('a member drafts, finalizes, records a payment and voids', async () => {
    as('member')
    const a = (await json<{ invoice: { id: string } }>(await app.post('/api/invoices', NEW))).invoice.id
    expect((await app.patch(`/api/invoices/${a}`, { lines: LINES })).status).toBe(200)
    expect((await app.post(`/api/invoices/${a}/finalize`, {})).status).toBe(200)
    expect((await app.post(`/api/invoices/${a}/payments`, { amount_cents: 100 })).status).toBe(200)
    const b = (await json<{ invoice: { id: string } }>(await app.post('/api/invoices', NEW))).invoice.id
    await app.post(`/api/invoices/${b}/finalize`, {})
    expect((await app.post(`/api/invoices/${b}/void`, {})).status).toBe(200)
  })

  it('with no manifest registered, a member of the org is refused everything', async () => {
    as('owner', { registered: false })
    expect((await app.get('/api/invoices')).status).toBe(403)
    expect((await app.post('/api/invoices', NEW)).status).toBe(403)
  })

  it('when org-service cannot be asked, the answer is 502 and not yes', async () => {
    as('owner', { permissionsDown: true })
    const res = await app.get('/api/invoices')
    expect(res.status).toBe(502)
    expect((await json<{ error: string }>(res)).error).toBe('authz_unavailable')
  })

  it('a service token the manifest names acts as itself: org-service is not asked, nothing is logged', async () => {
    as('none')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // `stripe` is listed for invoice.read; its client may sign as `stripe-service`
      const res = await app.get('/api/invoices', { token: makeServiceToken('stripe-service') })
      expect(res.status).toBe(200)
      expect(restore!.calls.permissions).toBe(0)
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('service_call_not_listed'))).toEqual([])
    } finally { warn.mockRestore() }
  })

  it('every route of the API names a permission: nothing is allowed by default', async () => {
    as('owner', { registered: false })
    const id = 'whatever'
    const routes: Array<[string, string]> = [
      ['GET', '/api/invoices'], ['GET', '/api/transactions'], ['GET', `/api/invoices/${id}`], ['GET', `/api/invoices/${id}/payments`],
      ['POST', '/api/invoices'], ['PATCH', `/api/invoices/${id}`], ['POST', `/api/invoices/${id}/finalize`], ['POST', `/api/invoices/${id}/payments`], ['POST', `/api/invoices/${id}/void`],
    ]
    for (const [m, p] of routes) {
      const res = m === 'GET' ? await app.get(p) : m === 'PATCH' ? await app.patch(p, {}) : await app.post(p, {})
      expect(res.status, `${m} ${p}`).toBe(403)
    }
  })
})

describe('a permission answer belongs to a credential, not to a person', () => {
  it('with the memory on, a session and a read-only token of the same person get their own answers', async () => {
    const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
    await registerDefinitions(client)
    const cached = createApp(client, 'http://org.test', 'http://customers.test', { org: orgAccess('http://org.test', { INVOICE_PERMISSION_CACHE_SECONDS: '60' }) })
    const call = (token: string, method: string, body?: unknown) => cached.fetch(new Request('http://localhost/api/invoices', {
      method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'X-Org-Id': orgId }, ...(body ? { body: JSON.stringify(body) } : {}),
    }))
    const session = makeToken('u-ada')
    const readOnly = realm.sign({ sub: 'u-ada', type: 'human', kind: 'human', via: 'token', credential_id: 'tok_ro', access: ['read'] }, 3600)
    // the session asks first: its (full) answer is remembered…
    expect((await call(session, 'POST', NEW)).status).toBe(201)
    // …and the same person's read-only token must not inherit it
    expect((await call(readOnly, 'POST', NEW)).status).toBe(403)
    expect((await call(readOnly, 'GET')).status).toBe(200)
    // the other way round: the read-only answer does not shrink the session's
    expect((await call(session, 'POST', NEW)).status).toBe(201)
    expect(restore!.calls.permissions).toBe(2) // one per credential, then remembered
  })
})

describe('customers-service is called with the realm token', () => {
  it('forwards the token the request was authenticated with, and the org it resolved', async () => {
    const t = makeToken('u-ada')
    await app.post('/api/invoices', NEW, { token: t })
    expect(restore!.calls.customers).toEqual([{ auth: `Bearer ${t}`, org: orgId }])
  })

  it('an org named by slug is sent to customers by its id', async () => {
    as('owner', { aliases: { acme: orgId } })
    await app.post('/api/invoices', NEW, { org: 'acme' })
    expect(restore!.calls.customers.map((c) => c.org)).toEqual([orgId])
  })
})

describe('the service registers its own actions', () => {
  type Seen = { url: string; auth: string; body: Record<string, any> }
  /** auth-service's `/service-token` (answering with a realm token for `invoice`) and org-service's register route. */
  const authAndOrg = (seen: Seen[], registerStatus = 201) => (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    seen.push({ url, auth: String(new Headers(init?.headers).get('authorization') ?? ''), body: JSON.parse(String(init?.body)) })
    const json = (b: unknown, status: number) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/service-token')) return json({ token: realm.sign({ sub: 'invoice', type: 'service' }, 300), expires_in: 300 }, 200)
    return json(registerStatus === 201 ? { app: { name: 'invoice' } } : { error: 'forbidden' }, registerStatus)
  }) as typeof fetch

  it('posts its manifest to /_/apps/register as the service invoice, with a token auth issued for its client secret', async () => {
    const seen: Seen[] = []
    const access = orgAccess('http://org.test/api', { AUTH_URL: 'http://auth.test/api', INVOICE_SERVICE_CLIENT_SECRET: 'invoice-secret' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('client_secret')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    expect(seen.map((s) => s.url)).toEqual(['http://auth.test/api/service-token', 'http://org.test/_/apps/register'])
    expect(seen[0]!.body).toEqual({ client_id: 'invoice', client_secret: 'invoice-secret', expires_in: 300 })
    expect(parseJwtPayload(seen[1]!.auth.replace(/^Bearer /, ''))).toMatchObject({ sub: 'invoice', type: 'service' })
    expect(seen[1]!.body['name']).toBe('invoice')
    expect(seen[1]!.body['actions']).toEqual(INVOICE_ACTIONS)
  })

  it('with SERVICE_PRIVATE_KEY it proves itself with a signed assertion and never sends the secret', async () => {
    const seen: Seen[] = []
    const key = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', AUTH_ISSUER: 'https://auth.test', SERVICE_PRIVATE_KEY: key, INVOICE_SERVICE_CLIENT_SECRET: 'invoice-secret', INVOICE_SERVICE_CLIENT_ID: 'invoice-prod' }, authAndOrg(seen))
    expect(access.tokens?.method).toBe('private_key_jwt')
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(true)
    const asked = seen[0]!.body
    expect(asked['client_secret']).toBeUndefined()
    expect(JSON.stringify(seen)).not.toContain('invoice-secret')
    expect(asked).toMatchObject({ client_id: 'invoice-prod', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(parseJwtPayload(asked['client_assertion'])).toMatchObject({ iss: 'invoice-prod', sub: 'invoice-prod', aud: 'https://auth.test' })
  })

  it('without an identity (no credential, or no AUTH_URL) it does not register, and says so; JWT_SECRET is not read', async () => {
    const seen: Seen[] = []
    for (const env of [{ JWT_SECRET: 'test-secret-32-chars-long-enough!', AUTH_URL: 'http://auth.test/api' }, { INVOICE_SERVICE_CLIENT_SECRET: 's' }]) {
      const access = orgAccess('http://org.test', env, authAndOrg(seen))
      expect(access.tokens).toBeNull()
      expect(await access.ownToken()).toBeNull()
      const log = vi.fn()
      expect(await registerWithOrg(access, { attempts: 1, log })).toBe(false)
      expect(log.mock.calls[0]![0]).toMatch(/no service identity/)
    }
    expect(seen).toEqual([])
  })

  it('a refusal is reported, never thrown', async () => {
    const access = orgAccess('http://org.test', { AUTH_URL: 'http://auth.test/api', INVOICE_SERVICE_CLIENT_SECRET: 's' }, authAndOrg([], 403))
    expect(await registerWithOrg(access, { attempts: 1, log: () => {} })).toBe(false)
  })
})
