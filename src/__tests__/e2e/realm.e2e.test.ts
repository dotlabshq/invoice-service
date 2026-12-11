/**
 * invoice-service in the realm, end to end, in one process (workspace ADR 0004).
 *
 * ONE foldbase binary, and five real services built in-process: auth, iam, org,
 * customers and invoice. A `fetch` router sends each service's base URL to its app, so
 * they call each other the way they do on a network: invoice → org, invoice →
 * customers → org, iam → org, org → iam, auth → iam, and every service → auth's
 * JWKS and `/exchange-key`. The realm is ES256-only (no shared secret exists), with
 * service clients in AUTH_SERVICE_CLIENTS. Everything is generated here: no
 * `.env*` file is read, no running service or dev data is touched.
 *
 * foldbase too has no secret (workspace ADR 0013, invoice 2.2.0): the Go binary
 * (0.6.0) verifies tokens through auth-service's JWKS only
 * (`FOLDBASE_REQUIRE_JWKS=1`), and auth-service is also served on a real local
 * port so foldbase can fetch it. invoice is given no `FOLDBASE_TOKEN`: its
 * foldbase client is built by its own `invoiceFoldbase()` and asks auth for a
 * token for audience `foldbase` with its client secret (scenarios 1–8) and, in a
 * second invoice, with a key pair (`AUTH_SERVICE_KEYS` + `SERVICE_PRIVATE_KEY`,
 * scenario 9). Scenario 10 shows foldbase refusing a realm-audience token and an
 * HS256 one. The other services' foldbase clients use the test's own client
 * (`e2e-services`), also through auth.
 *
 * What is NOT driven: a browser sign-in. A person "signs in" by auth-service
 * being told the identity the way it tells iam after an OIDC callback (iam
 * `/_/sync`, with a REAL service token from auth's `/api/service-token`), and
 * the session token is minted by auth-service's own mint function (the one its
 * callback uses). From there every step is a real HTTP route.
 *
 * The caches are off (role cache, permission cache, exchange memory) except
 * where a scenario is about one.
 *
 * The scenarios run in order and share the world they build.
 */
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { serve, type ServerType } from '@hono/node-server'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { FoldBase } from '../../../../foldbase/clients/ts/dist/index.js'
// @ts-expect-error — plain ESM helper, no types
import { bootServer } from '../../../../foldbase/conformance/harness.mjs'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { hs256 } from '@baseworks/auth/testing'
import { serviceToken } from '@baseworks/auth/service-token'
import { resetAuthExchange, resetAuthVerifier } from '@baseworks/auth/hono'
import { createApp as createAuth } from '../../../../auth-service/src/app.js'
import { mintIdentityToken } from '../../../../auth-service/src/lib/mint.js'
import { resetRealm } from '../../../../auth-service/src/lib/realm.js'
import { createApp as createIam, registerDefinitions as iamDefinitions } from '../../../../iam-service/src/app.js'
import { orgAccess as iamOrgAccess, registerWithOrg as iamRegister } from '../../../../iam-service/src/lib/org.js'
import { createApp as createOrg, registerDefinitions as orgDefinitions } from '../../../../org-service/src/app.js'
import { createApp as createCustomers, registerDefinitions as customersDefinitions } from '../../../../customers-service/src/app.js'
import { orgAccess as customersOrgAccess } from '../../../../customers-service/src/lib/org.js'
import { createApp as createInvoice, registerDefinitions as invoiceDefinitions } from '../../app.js'
import { orgAccess as invoiceOrgAccess } from '../../lib/org.js'
import { invoiceFoldbase, registerDefinitionsWithRetry } from '../../lib/foldbase.js'
import { readiness } from '../../lib/ready.js'

const here = dirname(fileURLToPath(import.meta.url))
const ISSUER = 'https://auth.e2e.test'
const AUDIENCE = 'e2e-realm'
const CLIENT_SECRETS = { 'auth-service': 's0-' + randomBytes(8).toString('hex'), customers: 's1-' + randomBytes(8).toString('hex'), invoice: 's4-' + randomBytes(8).toString('hex'), iam: 's2-' + randomBytes(8).toString('hex'), e2eapp: 's3-' + randomBytes(8).toString('hex'), stripe: 's5-' + randomBytes(8).toString('hex'), 'e2e-services': 's6-' + randomBytes(8).toString('hex') }
/** invoice's key pair (method B): the private half for invoice's environment, the public half for auth's `AUTH_SERVICE_KEYS`. */
const INV_KEY = generateKeyPairSync('ec', { namedCurve: 'P-256' })
const INV_PRIVATE_PEM = INV_KEY.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
const INV_PUBLIC_B64 = Buffer.from(createPublicKey(INV_KEY.privateKey).export({ type: 'spki', format: 'pem' }) as string).toString('base64')

class Kv {
  private m = new Map<string, string>()
  async get(k: string) { return this.m.get(k) ?? null }
  async set(k: string, v: string) { this.m.set(k, v); return this }
  async del(k: string) { this.m.delete(k); return this }
}

// ── the world ─────────────────────────────────────────────────────────────────

type Seen = { host: string; method: string; path: string; authorization: string; body: string }
const traffic: Seen[] = []
/** Authorization headers carrying an API token that a service sent ONTO another service (never the first hop). */
const bwtOnward: Seen[] = []
/** Every request to auth's `/service-token`, never cleared: who asked for which audience, proving itself how. */
const serviceTokenAsks: Array<Record<string, unknown>> = []
let inFlight = 0
const savedEnv = { ...process.env }
const realFetch = globalThis.fetch

let fbStop: () => Promise<void>
let fbBase = ''
let fbLog: () => string = () => ''
let authServer: ServerType | undefined
let authPort = 0
/** The test's own foldbase token source: client `e2e-services`, audience `foldbase`, asked of auth. */
let testFbToken: () => Promise<string>
/** What invoice's own foldbase wiring said, per invoice instance. */
const invFbLog: Record<string, string[]> = { secret: [], key: [] }
let invFbMode: Record<string, string> = {}
let readyBefore = true
let readyRegistered = false
let apps: Record<string, { fetch: (r: Request) => Response | Promise<Response> }>
const rawFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant }).withAuth({ uid: 'e2e', role: 'admin' })

const router = (async (input: string | URL | Request, init?: RequestInit) => {
  const req = new Request(input as never, init)
  const host = new URL(req.url).hostname
  const app = apps?.[host]
  if (!app) return realFetch(input as never, init)
  const body = ['GET', 'HEAD'].includes(req.method) ? '' : await req.clone().text()
  const seen = { host, method: req.method, path: new URL(req.url).pathname, authorization: req.headers.get('authorization') ?? '', body }
  traffic.push(seen)
  if (host === 'auth.test' && seen.path === '/api/service-token') serviceTokenAsks.push(JSON.parse(body || '{}'))
  // the first hop of a test's request is the outermost router call; anything inside it is one service calling another
  if (inFlight > 0 && seen.authorization.startsWith('Bearer bwt_')) bwtOnward.push(seen)
  inFlight++
  try { return await app.fetch(req) } finally { inFlight-- }
}) as typeof fetch

interface Res { status: number; body: Record<string, any>; text: string }
async function call(host: string, method: string, path: string, o: { token?: string; body?: unknown; org?: string } = {}): Promise<Res> {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (o.token) headers['authorization'] = `Bearer ${o.token}`
  if (o.org) headers['x-org-id'] = o.org
  const res = await router(`http://${host}${path}`, { method, headers, ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }) })
  const text = await res.text()
  let body: Record<string, any> = {}
  try { body = JSON.parse(text) } catch { /* not json */ }
  return { status: res.status, body, text }
}
const auth = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('auth.test', m, `/api${p}`, o)
const iam = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('iam.test', m, `/api${p}`, o)
const org = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('org.test', m, `/api${p}`, o)
const cust = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('customers.test', m, `/api${p}`, o)
const inv = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('invoice.test', m, `/api${p}`, o)
/** The second invoice: the same code, its credential a key pair. */
const invKey = (m: string, p: string, o?: Parameters<typeof call>[3]) => call('invoice-key.test', m, `/api${p}`, o)

const decode = (jwt: string) => parseJwtPayload(jwt) as Record<string, any>
const bearerOf = (s: Seen) => s.authorization.replace(/^Bearer /, '')
async function eventually<T>(fn: () => Promise<T | false | undefined | null>, ms = 5000): Promise<T> {
  const until = Date.now() + ms
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > until) throw new Error('eventually: gave up'); await new Promise((r) => setTimeout(r, 25)) }
}

interface Person { id: string; handle: string; email: string; session: string }
async function signIn(name: string): Promise<Person> {
  // What auth-service does after an OIDC callback: tell iam who this is, as itself.
  const svc = await auth('POST', '/service-token', { body: { client_id: 'auth-service', client_secret: CLIENT_SECRETS['auth-service'] } })
  expect(svc.status).toBe(200)
  const synced = await call('iam.test', 'POST', '/_/sync', { token: svc.body['token'], body: { subject: `sub-${name}`, issuer: 'https://idp.e2e.test', email: `${name}@e2e.test`, name } })
  expect(synced.status).toBe(200)
  const id = synced.body['user'].id as string
  const session = (await mintIdentityToken({ sub: id, type: 'human', expires_in_seconds: 3600 }))!
  const me = await iam('GET', '/me', { token: session })
  return { id, handle: me.body['user'].handle, email: `${name}@e2e.test`, session }
}

const P = {} as Record<'ada' | 'bob' | 'carol' | 'dan' | 'eve', Person>
let A = { id: '', slug: 'acme', short_id: '' }
let B = { id: '', slug: 'globex', short_id: '' }

beforeAll(async () => {
  // The realm: an ES256 key made here, a realm with no shared secret.
  const pemKey = () => generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  Object.assign(process.env, {
    AUTH_SIGNING_KEY: Buffer.from(pemKey()).toString('base64'),
    AUTH_ISSUER: ISSUER, AUTH_AUDIENCE: AUDIENCE, APP_PUBLIC_URL: ISSUER,
    AUTH_SERVICE_CLIENTS: Object.entries(CLIENT_SECRETS).map(([k, v]) => `${k}:${v}`).join(','),
    // invoice may also prove itself with a key (method B); invoice and the test's client may ask for foldbase tokens
    AUTH_SERVICE_KEYS: `invoice=${INV_PUBLIC_B64}`,
    AUTH_SERVICE_AUDIENCES: 'foldbase=invoice,e2e-services',
    AUTH_JWKS_URI: 'http://auth.test/api/.well-known/jwks.json', AUTH_URL: 'http://auth.test/api',
    IAM_SERVICE_URL: 'http://iam.test', ORG_SERVICE_URL: 'http://org.test',
    ORG_ROLE_CACHE_SECONDS: '0', CUSTOMERS_PERMISSION_CACHE_SECONDS: '0', INVOICE_PERMISSION_CACHE_SECONDS: '0', AUTH_EXCHANGE_CACHE: 'off', AUTH_AUDIT: 'off',
    IAM_VERIFY_CALLERS: 'auth-service', CUSTOMERS_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.customers, INVOICE_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.invoice, IAM_SERVICE_CLIENT_SECRET: CLIENT_SECRETS.iam,
  })
  delete process.env['JWT_SECRET']
  for (const k of ['FOLDBASE_TOKEN', 'BASEWORKS_TOKEN', 'FOLDBASE_JWT_SECRET', 'SERVICE_PRIVATE_KEY', 'ENFORCE_SERVICE_ACTIONS', 'SERVICE_CALLERS']) delete process.env[k]
  delete process.env['IAM_ORG_TOKEN_ISSUERS']
  delete process.env['ORG_MEMBERSHIP_WRITERS']
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', router)

  // auth-service, the real one, also on a real port: foldbase (a Go process) fetches its JWKS from there.
  const authApp = createAuth({ kv: new Kv() as never })
  authServer = await new Promise<ServerType>((ok) => { const s = serve({ fetch: authApp.fetch, port: 0, hostname: '127.0.0.1' }, () => ok(s)) })
  authPort = (authServer.address() as AddressInfo).port
  // auth answers first: the other services ask it for their foldbase tokens while they boot
  apps = { 'auth.test': authApp }

  // foldbase 0.6.0 with no secret at all: ES256 through auth's JWKS, HS256 refused.
  const es = await bootServer({ cmd: './bin/foldbase', dir: resolve(here, '../../../../foldbase/go'), env: {
    FOLDBASE_AUTH: 'service-jwt',
    FOLDBASE_JWKS_URI: `http://127.0.0.1:${authPort}/api/.well-known/jwks.json`,
    FOLDBASE_JWT_ISSUER: ISSUER,
    FOLDBASE_REQUIRE_JWKS: '1',
    FOLDBASE_JWT_SECRET: '', JWT_SECRET: '',
  } })
  fbBase = es.base; fbStop = es.stop; fbLog = es.log
  testFbToken = serviceToken({ auth_url: 'http://auth.test/api', client_id: 'e2e-services', client_secret: CLIENT_SECRETS['e2e-services'], audience: 'foldbase', fetch: router })
  const fbFor = (tenant: string) => new FoldBase({ baseUrl: fbBase, token: testFbToken, tenant })

  const iamFb = fbFor('iam'); await iamDefinitions(iamFb)
  const orgFb = fbFor('org'); await orgDefinitions(orgFb)
  const custFb = fbFor('customers'); await customersDefinitions(custFb)

  // invoice, wired as index.ts wires it: no FOLDBASE_TOKEN, so its foldbase token comes from auth on its own credential.
  const invEnv = { ...process.env, FOLDBASE_SERVICE_URL: fbBase }
  const invOrg = invoiceOrgAccess('http://org.test', invEnv, router)
  const invFb = invoiceFoldbase(invOrg.tokens, invEnv, (l) => invFbLog['secret']!.push(l))
  await invoiceDefinitions(invFb.fb)
  // the second invoice: the same, with SERVICE_PRIVATE_KEY (its secret stays set, and is not used)
  const invKeyEnv = { ...invEnv, SERVICE_PRIVATE_KEY: Buffer.from(INV_PRIVATE_PEM).toString('base64') }
  const invKeyOrg = invoiceOrgAccess('http://org.test', invKeyEnv, router)
  const invKeyFb = invoiceFoldbase(invKeyOrg.tokens, invKeyEnv, (l) => invFbLog['key']!.push(l))
  invFbMode = { secret: invFb.mode, key: invKeyFb.mode }
  // as index.ts boots: not ready until the projections are registered through the JWKS-only foldbase
  const invKeyReady = readiness({ service: 'invoice-service', waiting_for: 'its projections are not registered with foldbase yet' })
  readyBefore = invKeyReady.ready
  readyRegistered = await registerDefinitionsWithRetry(invKeyFb.fb, { ready: invKeyReady, attempts: 3, delay_ms: 50, log: () => {} })

  const iamOrg = iamOrgAccess(process.env, router)!
  const custOrg = customersOrgAccess('http://org.test', process.env, router)
  apps = {
    'auth.test': authApp,
    'iam.test': createIam(iamFb, { org: iamOrg }),
    'org.test': createOrg(orgFb),
    'customers.test': createCustomers(custFb, 'http://org.test', { org: custOrg }),
    'invoice.test': createInvoice(invFb.fb, 'http://org.test', 'http://customers.test/api', { org: invOrg }),
    'invoice-key.test': createInvoice(invKeyFb.fb, 'http://org.test', 'http://customers.test/api', { org: invKeyOrg, ready: invKeyReady }),
  }
  ;(globalThis as Record<string, unknown>)['__e2e'] = { iamOrg, custOrg, invOrg, invKeyOrg }
}, 60_000)

afterAll(async () => {
  vi.unstubAllGlobals(); vi.restoreAllMocks()
  process.env = { ...savedEnv }
  resetRealm(); resetAuthVerifier(); resetAuthExchange()
  await fbStop?.()
  await new Promise<void>((r) => (authServer ? authServer.close(() => r()) : r()))
})

type InvOrg = { register(): Promise<void>; tokens: { (aud?: string): Promise<string>; for(aud?: string): () => Promise<string>; method: string } | null }
const handlers = () => (globalThis as Record<string, any>)['__e2e'] as { iamOrg: { register(): Promise<void> }; custOrg: { register(): Promise<void> }; invOrg: InvOrg; invKeyOrg: InvOrg }

// ── scenarios ─────────────────────────────────────────────────────────────────

const LINES = [{ description: 'Managed Postgres', quantity: 2, unit_price_cents: 4900 }]
const invoicesIn = async (orgId: string) => (await rawFor(orgId).query('invoices', {})).rows
const eventsIn = async (orgId: string) => (await rawFor(orgId).readAll({ limit: 100_000 })).filter((e) => e.type.startsWith('Invoice') || e.type.startsWith('Payment') || e.type.startsWith('Transaction'))
let acme = ''  // a customer of acme, made through the real customers-service

describe('1. boot: refused until invoice has registered its actions, and allowed after', () => {
  it('registers as itself with a service token auth-service issued to it', async () => {
    for (const n of ['ada', 'bob', 'carol', 'dan', 'eve'] as const) P[n] = await signIn(n)
    const a = await org('POST', '/orgs', { token: P.ada.session, body: { name: 'Acme', slug: 'acme' } })
    expect(a.status).toBe(201)
    A = { id: a.body['org'].id, slug: 'acme', short_id: a.body['org'].short_id }
    const b = await org('POST', '/orgs', { token: P.eve.session, body: { name: 'Globex', slug: 'globex' } })
    B = { id: b.body['org'].id, slug: 'globex', short_id: b.body['org'].short_id }
    for (const [who, role] of [['bob', 'member'], ['carol', 'viewer'], ['dan', 'admin']] as const) {
      expect((await org('POST', '/orgs/acme/members', { token: P.ada.session, body: { user_id: P[who].id, role } })).status).toBe(201)
    }
    expect((await org('POST', '/orgs/globex/members', { token: P.eve.session, body: { user_id: P.bob.id, role: 'member' } })).status).toBe(201)

    // before: org-service knows no `invoice` app, so nobody is allowed anything, the owner included
    const before = await inv('GET', '/invoices', { token: P.ada.session, org: 'acme' })
    expect(before.status).toBe(403)
    expect(before.body).toMatchObject({ error: 'forbidden', permission: 'invoice.read' })

    await handlers().custOrg.register()
    await handlers().invOrg.register()
    await handlers().iamOrg.register()
    const apps = (await org('GET', '/apps', { token: P.ada.session })).body['apps'] as Array<{ name: string; actions?: Record<string, unknown> }>
    expect(apps.map((x) => x.name)).toEqual(expect.arrayContaining(['customers', 'invoice']))
    expect((await rawFor('org').readAll({ limit: 10_000 })).some((e) => e.type === 'AppRegistered' && e.actor === 'service:invoice')).toBe(true)

    const after = await inv('GET', '/invoices', { token: P.bob.session, org: 'acme' })
    expect(after.status).toBe(200)
    expect(after.body).toMatchObject({ invoices: [] })
  })
})

describe('2. a person\'s session: customer, draft, finalize, pay; another organization sees none of it', () => {
  it('works through customers-service with the same token, and stores who did it', async () => {
    const c = await cust('POST', '/customers', { token: P.ada.session, org: 'acme', body: { name: 'Acme Ltd' } })
    expect(c.status).toBe(201)
    acme = c.body['customer'].id

    traffic.length = 0
    const made = await inv('POST', '/invoices', { token: P.bob.session, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(made.status).toBe(201)
    expect(made.body['invoice']).toMatchObject({ customer_id: acme, customer_name: 'Acme Ltd', status: 'draft', total_cents: 9800 })
    // invoice asked customers, with the person's own session token, for the org it resolved
    const toCustomers = traffic.filter((t) => t.host === 'customers.test')
    expect(toCustomers.length).toBeGreaterThanOrEqual(1)
    expect(bearerOf(toCustomers[0]!)).toBe(P.bob.session)

    const id = made.body['invoice'].id
    expect((await inv('POST', `/invoices/${id}/finalize`, { token: P.bob.session, org: 'acme', body: { due_date: '2027-05-05' } })).body['invoice']).toMatchObject({ number: 1, status: 'finalized', due_date: '2027-05-05' })
    const paid = await inv('POST', `/invoices/${id}/payments`, { token: P.bob.session, org: 'acme', body: { amount_cents: 9800, method: 'bank', reference: 'R1' } })
    expect(paid.body['invoice']).toMatchObject({ status: 'paid', balance_cents: 0 })
    expect((await inv('GET', '/transactions', { token: P.carol.session, org: 'acme' })).body['transactions']).toHaveLength(1)

    // stored: the person, the envelope, the request, in acme's tenant only
    const evs = await eventsIn(A.id)
    expect(evs.map((e) => e.type)).toEqual(['InvoiceDrafted', 'InvoiceFinalized', 'PaymentRecorded', 'TransactionRecorded'])
    for (const e of evs) {
      expect(e.actor).toBe(`user:${P.bob.id}`)
      expect((e as any).metadata.audit).toMatchObject({ kind: 'human', actor_id: P.bob.id, via: 'session', org_id: A.id, client: 'api' })
    }
    expect(await eventsIn(B.id)).toHaveLength(0)

    // eve, in the other organization, is not a member of acme, and sees nothing in her own
    expect((await inv('GET', '/invoices', { token: P.eve.session, org: 'acme' })).status).toBe(403)
    expect((await inv('GET', '/invoices', { token: P.eve.session, org: 'globex' })).body['invoices']).toEqual([])
  })

  it('a viewer reads and cannot write; an unknown customer is refused and nothing is stored', async () => {
    const before = (await eventsIn(A.id)).length
    expect((await inv('GET', '/invoices', { token: P.carol.session, org: 'acme' })).body['invoices']).toHaveLength(1)
    const refused = await inv('POST', '/invoices', { token: P.carol.session, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ permission: 'invoice.write' })
    const ghost = await inv('POST', '/invoices', { token: P.bob.session, org: 'acme', body: { customer_id: 'cus_ghost', currency: 'EUR', lines: LINES } })
    expect(ghost.status).toBe(404)
    expect(ghost.body['error']).toBe('customer_not_found')
    expect((await eventsIn(A.id)).length).toBe(before)
  })
})

let roToken = { secret: '', id: '' }
describe('3. a read-only personal API token', () => {
  it('reads, is refused every write (permission named), and nothing is stored', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'ro', type: 'user', scopes: ['read'] } })
    expect(issued.status).toBe(201)
    roToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    expect(roToken.secret).toMatch(/^bwt_/)

    const before = (await eventsIn(A.id)).length
    expect((await inv('GET', '/invoices', { token: roToken.secret, org: 'acme' })).body['invoices']).toHaveLength(1)
    const id = (await invoicesIn(A.id))[0]!['id']
    const writes: Array<[string, string, unknown, string]> = [
      ['POST', '/invoices', { customer_id: acme, currency: 'EUR', lines: LINES }, 'invoice.write'],
      ['PATCH', `/invoices/${id}`, { customer_id: acme }, 'invoice.write'],
      ['POST', `/invoices/${id}/finalize`, {}, 'invoice.finalize'],
      ['POST', `/invoices/${id}/payments`, { amount_cents: 1 }, 'invoice.record_payment'],
      ['POST', `/invoices/${id}/void`, {}, 'invoice.void'],
    ]
    for (const [m, p, body, permission] of writes) {
      const r = await inv(m, p, { token: roToken.secret, org: 'acme', body })
      expect(r.status, `${m} ${p}`).toBe(403)
      expect(r.body).toMatchObject({ error: 'forbidden', permission })
    }
    expect((await eventsIn(A.id)).length).toBe(before)
    // a refusal is not a revocation
    expect((await inv('GET', '/invoices', { token: roToken.secret, org: 'acme' })).status).toBe(200)
  })
})

let rwToken = { secret: '', id: '' }
describe('4. a write personal API token', () => {
  it('writes an invoice; invoice got the bwt_, and nothing past invoice ever did', async () => {
    const issued = await iam('POST', '/tokens', { token: P.bob.session, body: { name: 'rw', type: 'user', scopes: ['read', 'write'] } })
    rwToken = { secret: issued.body['secret'], id: issued.body['token'].id }
    traffic.length = 0; bwtOnward.length = 0
    const made = await inv('POST', '/invoices', { token: rwToken.secret, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(made.status).toBe(201)
    expect(made.body['invoice']).toMatchObject({ customer_name: 'Acme Ltd' })

    // invoice received the API token; it went to auth once to be exchanged…
    expect(traffic.find((t) => t.host === 'invoice.test')!.authorization).toBe(`Bearer ${rwToken.secret}`)
    const exchanges = traffic.filter((t) => t.host === 'auth.test' && t.path === '/api/exchange-key')
    expect(exchanges.length).toBeGreaterThanOrEqual(1)
    expect(JSON.parse(exchanges[0]!.body).token).toBe(rwToken.secret)
    // …and everything invoice sent on (org-service, and customers-service, which sends on to org-service) carried a realm token
    expect(traffic.some((t) => t.host === 'customers.test')).toBe(true)
    for (const t of traffic.filter((x) => x.host === 'org.test' || x.host === 'customers.test')) {
      expect(t.authorization, `${t.host} ${t.method} ${t.path}`).not.toContain('bwt_')
      expect(t.authorization.split('.')).toHaveLength(3)
    }
    expect(decode(bearerOf(traffic.find((t) => t.host === 'customers.test')!))).toMatchObject({ sub: P.bob.id, kind: 'human', via: 'token', credential_id: rwToken.id, access: ['read', 'write'], iss: ISSUER, aud: AUDIENCE })
    expect(bwtOnward).toEqual([])
    // the secret appears on no wire other than the request to be exchanged and the one to invoice
    const leaks = traffic.filter((t) => (t.authorization + t.body).includes(rwToken.secret) && !(t.host === 'invoice.test' || (t.host === 'auth.test' && t.path === '/api/exchange-key') || (t.host === 'iam.test' && t.path === '/_/tokens/verify')))
    expect(leaks).toEqual([])

    // stored under the token's own credential
    const stored = (await eventsIn(A.id)).find((e) => e.type === 'InvoiceDrafted' && (e as any).metadata.audit.via === 'token')!
    expect(stored.actor).toBe(`user:${P.bob.id}`)
    expect((stored as any).metadata.audit).toMatchObject({ kind: 'human', via: 'token', credential_id: rwToken.id, org_id: A.id })
  })
})

let agent = { id: '', actor: '', secret: '', tokenId: '' }
describe('5. an agent', () => {
  it('acts for its owner, is recorded as the agent, and its token is what invoice sends on', async () => {
    const created = await iam('POST', '/agents', { token: P.bob.session, body: { name: 'dev' } })
    expect(created.status).toBe(201)
    agent = { id: created.body['agent'].id, actor: created.body['agent'].actor, secret: '', tokenId: '' }
    expect(agent.actor).toBe(`agent:dev@${P.bob.handle}`)
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'laptop', access: 'write', org_id: A.id } })
    expect(issued.status).toBe(201)
    agent.secret = issued.body['secret']; agent.tokenId = issued.body['token'].id

    traffic.length = 0; bwtOnward.length = 0
    const made = await inv('POST', '/invoices', { token: agent.secret, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(made.status).toBe(201)
    expect(bwtOnward).toEqual([])
    expect(decode(bearerOf(traffic.find((t) => t.host === 'customers.test')!))).toMatchObject({ sub: agent.id, kind: 'agent', actor: agent.actor, on_behalf_of: `user:${P.bob.id}`, org_id: A.id })

    const stored = (await eventsIn(A.id)).find((e) => e.type === 'InvoiceDrafted' && e.actor === agent.actor)!
    expect((stored as any).metadata.audit).toMatchObject({ kind: 'agent', actor: agent.actor, on_behalf_of: `user:${P.bob.id}`, via: 'token', credential_id: agent.tokenId, org_id: A.id })

    // it finalizes and pays like its owner may, and not in the other organization where its owner is also a member
    const id = made.body['invoice'].id
    expect((await inv('POST', `/invoices/${id}/finalize`, { token: agent.secret, org: 'acme', body: {} })).status).toBe(200)
    expect((await inv('POST', `/invoices/${id}/payments`, { token: agent.secret, org: 'acme', body: { amount_cents: 100 } })).status).toBe(200)
    expect((await inv('GET', '/invoices', { token: P.bob.session, org: 'globex' })).status).toBe(200)
    for (const ref of [B.slug, B.id, B.short_id]) expect((await inv('GET', '/invoices', { token: agent.secret, org: ref })).status, ref).toBe(403)
    expect(await eventsIn(B.id)).toHaveLength(0)
  })

  it('a read-only agent token reads and is refused a write', async () => {
    const issued = await iam('POST', `/agents/${agent.id}/tokens`, { token: P.bob.session, body: { name: 'ro', access: 'read', org_id: A.id } })
    expect(issued.status).toBe(201)
    const before = (await eventsIn(A.id)).length
    expect((await inv('GET', '/invoices', { token: issued.body['secret'], org: 'acme' })).status).toBe(200)
    const r = await inv('POST', '/invoices', { token: issued.body['secret'], org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(r.status).toBe(403)
    expect(r.body).toMatchObject({ permission: 'invoice.write' })
    expect((await eventsIn(A.id)).length).toBe(before)
  })
})

describe('6. a machine: an organization key, and what the owner leaving does', () => {
  it('a read key reads and cannot write; it is nobody in another organization', async () => {
    const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'ci', role: 'member', access: 'read' } })
    expect(made.status).toBe(201)
    const key = made.body['secret'] as string
    const before = (await eventsIn(A.id)).length
    expect((await inv('GET', '/invoices', { token: key, org: 'acme' })).body['invoices'].length).toBeGreaterThan(0)
    const w = await inv('POST', '/invoices', { token: key, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(w.status).toBe(403)
    expect(w.body).toMatchObject({ permission: 'invoice.write' })
    expect((await inv('GET', '/invoices', { token: key, org: 'globex' })).status).toBe(403)
    expect((await eventsIn(A.id)).length).toBe(before)
  })

  it('a write key writes, and is recorded as the machine', async () => {
    const made = await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'billing', role: 'member', access: 'write' } })
    const w = await inv('POST', '/invoices', { token: made.body['secret'], org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(w.status).toBe(201)
    const stored = (await eventsIn(A.id)).find((e) => e.actor.startsWith('machine:'))!
    expect(stored.actor).toBe(`machine:billing@${A.id}`)
    expect((stored as any).metadata.audit).toMatchObject({ kind: 'machine', via: 'key', org_id: A.id })
  })

  it('when the owner leaves the organization, their agent and tokens are refused on the next request', async () => {
    expect((await org('DELETE', `/orgs/acme/members/${P.bob.id}`, { token: P.ada.session })).status).toBe(200)
    const before = (await eventsIn(A.id)).length
    for (const t of [agent.secret, rwToken.secret, P.bob.session]) {
      expect((await inv('GET', '/invoices', { token: t, org: 'acme' })).status).toBe(403)
      expect((await inv('POST', '/invoices', { token: t, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })).status).toBe(403)
    }
    expect((await eventsIn(A.id)).length).toBe(before)
  })
})

describe('7. 1.1.0: a mirror, a payment_id, the list\'s filters and the fiscal state, through the real exchange', () => {
  const DOC = { source: 'stripe', external_ref: { system: 'stripe', id: 'in_e2e', livemode: false }, customer_id: '', currency: 'EUR', lines: [{ description: 'Starter', quantity: 1, unit_price_cents: 900, amount_cents: 900 }], subtotal_cents: 900, tax_cents: 0, total_cents: 900, status: 'finalized', document_date: '2026-01-05', provider_updated_at: 10 }

  it('a write API token mirrors a document; a read-only one is refused, and a member cannot set the fiscal state', async () => {
    const rw = (await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'dan-rw', type: 'user', scopes: ['read', 'write'] } })).body['secret'] as string
    const ro = (await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'dan-ro', type: 'user', scopes: ['read'] } })).body['secret'] as string
    const before = (await eventsIn(A.id)).length
    const refused = await inv('PUT', '/invoices/mirror', { token: ro, org: 'acme', body: { ...DOC, customer_id: acme } })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ permission: 'invoice.mirror' })
    expect((await eventsIn(A.id)).length).toBe(before)

    bwtOnward.length = 0
    const made = await inv('PUT', '/invoices/mirror', { token: rw, org: 'acme', body: { ...DOC, customer_id: acme } })
    expect(made.status).toBe(200)
    expect(made.body).toMatchObject({ created: true, invoice: { source: 'stripe', number: null, payment_status: 'unpaid', customer_name: 'Acme Ltd' } })
    expect(bwtOnward).toEqual([])
    const id = made.body['invoice'].id

    // the payment link, twice: once
    const pay = { amount_cents: 900, method: 'stripe', reference: 'pi_e2e', payment_id: 'pay_e2e' }
    expect((await inv('POST', `/invoices/${id}/payments`, { token: rw, org: 'acme', body: pay })).body['invoice']).toMatchObject({ status: 'paid', payment_status: 'paid' })
    await inv('POST', `/invoices/${id}/payments`, { token: rw, org: 'acme', body: pay })
    const one = (await inv('GET', `/invoices/${id}`, { token: ro, org: 'acme' })).body['invoice']
    expect(one.payments).toHaveLength(1)
    expect(one).toMatchObject({ amount_paid_cents: 900 })
    // read-only verbs
    expect((await inv('POST', `/invoices/${id}/void`, { token: rw, org: 'acme', body: {} })).body).toMatchObject({ error: 'mirrored', source: 'stripe' })

    // the list shows paid and unpaid, and filters
    const paid = (await inv('GET', '/invoices?payment_status=paid&source=stripe', { token: ro, org: 'acme' })).body['invoices']
    expect(paid.map((i: { id: string }) => i.id)).toEqual([id])

    // fiscal: a member's write token lacks the permission; the organization's admin has it
    expect((await inv('PUT', `/invoices/${id}/fiscal`, { token: rw, org: 'acme', body: { status: 'queued' } })).status).toBe(200) // dan is an admin
    expect((await inv('PUT', `/invoices/${id}/fiscal`, { token: P.carol.session, org: 'acme', body: { status: 'submitted' } })).status).toBe(403)
    const fiscal = (await eventsIn(A.id)).find((e) => e.type === 'InvoiceFiscalChanged')!
    expect(fiscal.actor).toBe(`user:${P.dan.id}`)
    expect((fiscal as any).metadata.audit).toMatchObject({ via: 'token', org_id: A.id })
  })
})

describe('8. 1.2.0: the numbering series and the external number, through the real exchange', () => {
  it('an admin\'s write token sets the series, a member\'s cannot, and finalize numbers by it; an external number is unique', async () => {
    const adminTok = (await iam('POST', '/tokens', { token: P.dan.session, body: { name: 'dan-num', type: 'user', scopes: ['read', 'write'] } })).body['secret'] as string
    const memberTok = (await iam('POST', '/orgs/acme/keys', { token: P.dan.session, body: { name: 'num-member', role: 'member', access: 'write' } })).body['secret'] as string
    const refused = await inv('PUT', '/settings/numbering', { token: memberTok, org: 'acme', body: { prefix: 'BSF', digits: 9, yearly: true, next: 148 } })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ permission: 'invoice.configure' })
    expect((await inv('GET', '/settings/numbering', { token: memberTok, org: 'acme' })).body['numbering']).toBeNull()

    const set = await inv('PUT', '/settings/numbering', { token: adminTok, org: 'acme', body: { prefix: 'BSF', digits: 9, yearly: true, next: 148 } })
    expect(set.status).toBe(200)
    expect(set.body['numbering']).toMatchObject({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })
    const ev = (await rawFor(A.id).readStream('numbering-settings')) as unknown as Array<{ actor: string; metadata: { audit: Record<string, unknown> } }>
    expect(ev[0]!.actor).toBe(`user:${P.dan.id}`)
    expect(ev[0]!.metadata.audit).toMatchObject({ via: 'token', org_id: A.id })

    const issue = async (body: unknown = {}) => {
      const d = await inv('POST', '/invoices', { token: memberTok, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
      return (await inv('POST', `/invoices/${d.body['invoice'].id}/finalize`, { token: memberTok, org: 'acme', body: { document_date: '2026-06-01', ...(body as object) } })).body['invoice']
    }
    expect((await issue()).number_text).toBe('BSF2026000000148')
    expect((await issue()).number_text).toBe('BSF2026000000149')
    const ext = await issue({ external_number: 'PORTAL-9' })
    expect(ext).toMatchObject({ number: 150, number_text: 'BSF2026000000150', external_number: 'PORTAL-9', display_number: 'PORTAL-9' })
    const dup = await inv('POST', '/invoices', { token: memberTok, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES, external_number: 'PORTAL-9' } })
    expect(dup.status).toBe(409)
    expect(dup.body['error']).toBe('external_number_taken')
    expect((await inv('GET', '/invoices?external_number=PORTAL-9', { token: memberTok, org: 'acme' })).body['invoices']).toHaveLength(1)
    expect((await issue()).number_text).toBe('BSF2026000000151') // an external number takes an internal one too

    // the portal number of an already issued invoice, with the fiscal permission: set, then taken off
    const issued = await issue()
    const path = `/invoices/${issued.id}/external-number`
    const noPerm = await inv('PUT', path, { token: memberTok, org: 'acme', body: { external_number: 'GIB-1' } })
    expect(noPerm.status).toBe(403)
    expect(noPerm.body).toMatchObject({ permission: 'invoice.fiscal_update' })
    const ok = await inv('PUT', path, { token: adminTok, org: 'acme', body: { external_number: 'GIB-1' } })
    expect(ok.status).toBe(200)
    expect(ok.body['invoice']).toMatchObject({ external_number: 'GIB-1', number_text: issued.number_text })
    const setEv = (await eventsIn(A.id)).find((e) => e.type === 'InvoiceExternalNumberSet')!
    expect(setEv.actor).toBe(`user:${P.dan.id}`)
    expect((await inv('DELETE', path, { token: memberTok, org: 'acme' })).status).toBe(403)
    expect((await inv('DELETE', path, { token: adminTok, org: 'acme' })).body['invoice']).toMatchObject({ external_number: null, display_number: issued.number_text })
  })
})

// ── 9 ─────────────────────────────────────────────────────────────────────────

const INV_FB_ASK = { client_id: 'invoice', audience: 'foldbase' }
const notListed = () => (vi.mocked(console.warn).mock.calls as unknown[][]).map((c) => String(c[0])).filter((l) => l.includes('service_call_not_listed')).map((l) => JSON.parse(l) as Record<string, unknown>)

describe('9. invoice\'s foldbase token comes from auth: with its client secret, and with a key pair', () => {
  it('the first invoice asked with its client secret, for audience foldbase; its token says sub invoice, aud foldbase, five minutes', async () => {
    expect(handlers().invOrg.tokens!.method).toBe('client_secret')
    expect(invFbMode['secret']).toBe('auth')
    expect(invFbLog['secret']).toEqual(['invoice-service: foldbase token from auth-service (audience foldbase, client_secret)'])
    // it asked at boot (the projections), with the secret, and everything in 1–8 was read and written with it
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'invoice' && a['audience'] === 'foldbase')
    expect(asks.length).toBeGreaterThanOrEqual(1)
    expect(asks[0]).toEqual({ ...INV_FB_ASK, client_secret: CLIENT_SECRETS.invoice, expires_in: 300 })
    const claims = decode(await handlers().invOrg.tokens!.for('foldbase')())
    expect(claims).toMatchObject({ sub: 'invoice', type: 'service', aud: 'foldbase', iss: ISSUER })
    expect(claims['exp'] - claims['iat']).toBeLessThanOrEqual(300)
    expect((await invoicesIn(A.id)).length).toBeGreaterThan(0)
  })

  it('the second invoice proves itself with a signed assertion (no secret sent), then reads and writes the same foldbase', async () => {
    expect(handlers().invKeyOrg.tokens!.method).toBe('private_key_jwt')
    expect(invFbMode['key']).toBe('auth')
    expect(invFbLog['key']).toEqual(['invoice-service: foldbase token from auth-service (audience foldbase, private_key_jwt)'])
    // it booted not ready, registered its projections with its own foldbase token, and is ready
    expect(readyBefore).toBe(false)
    expect(readyRegistered).toBe(true)
    expect((await call('invoice-key.test', 'GET', '/readyz')).status).toBe(200)
    expect((await call('invoice-key.test', 'GET', '/healthz')).body).toEqual({ ok: true, service: 'invoice-service', ready: true })
    const before = serviceTokenAsks.length
    const countBefore = (await invoicesIn(A.id)).length
    // dan (an admin; bob left in 6) drafts and finalizes through the key-pair invoice; the invoice is in the same organization's tenant
    const draft = await invKey('POST', '/invoices', { token: P.dan.session, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect(draft.status, JSON.stringify(draft.body)).toBe(201)
    const id = draft.body['invoice'].id as string
    expect((await invKey('POST', `/invoices/${id}/finalize`, { token: P.dan.session, org: 'acme', body: { document_date: '2026-06-01' } })).status).toBe(200)
    expect((await invoicesIn(A.id)).length).toBe(countBefore + 1)
    expect((await inv('GET', `/invoices/${id}`, { token: P.dan.session, org: 'acme' })).body['invoice']['status']).toBe('finalized')

    // stripe, with a real service token from auth, records the payment through it as itself: listed, so nothing is logged
    const svc = await auth('POST', '/service-token', { body: { client_id: 'stripe', client_secret: CLIENT_SECRETS.stripe } })
    expect(svc.status).toBe(200)
    const warned = notListed().length
    const paid = await invKey('POST', `/invoices/${id}/payments`, { token: svc.body['token'], org: A.id, body: { amount_cents: 9800, method: 'stripe', reference: 'pi_key', payment_id: 'pay_key', document_date: '2026-06-02' } })
    expect(paid.status).toBe(200)
    expect(paid.body['invoice']).toMatchObject({ status: 'paid', balance_cents: 0 })
    expect(notListed().slice(warned)).toEqual([])
    // stage 1: a service the manifest does not name (customers voids) is allowed and logged with its name
    const cs = await auth('POST', '/service-token', { body: { client_id: 'customers', client_secret: CLIENT_SECRETS.customers } })
    const d2 = await inv('POST', '/invoices', { token: P.dan.session, org: 'acme', body: { customer_id: acme, currency: 'EUR', lines: LINES } })
    expect((await inv('PATCH', `/invoices/${d2.body['invoice'].id}`, { token: cs.body['token'], org: A.id, body: { metadata: { x: '1' } } })).status).toBe(200)
    expect(notListed().slice(warned)).toEqual([expect.objectContaining({ service: 'invoice', caller: 'customers', action: 'invoice.write', enforced: false, org_id: A.id })])

    // asked once, at boot (the projections), with the assertion; the token is cached, so nothing new since
    expect(serviceTokenAsks.slice(before).filter((a) => a['client_id'] === 'invoice' && a['audience'] === 'foldbase')).toEqual([])
    const asks = serviceTokenAsks.filter((a) => a['client_id'] === 'invoice' && a['audience'] === 'foldbase' && 'client_assertion' in a)
    expect(asks).toHaveLength(1)
    expect(asks[0]).toMatchObject({ ...INV_FB_ASK, client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer' })
    expect(asks[0]!['client_secret']).toBeUndefined()
    expect(JSON.stringify(asks)).not.toContain(CLIENT_SECRETS.invoice)
    expect(decode(asks[0]!['client_assertion'] as string)).toMatchObject({ iss: 'invoice', sub: 'invoice', aud: ISSUER })
    expect(decode(await handlers().invKeyOrg.tokens!.for('foldbase')())).toMatchObject({ sub: 'invoice', type: 'service', aud: 'foldbase', iss: ISSUER })
  })
})

// ── 10 ────────────────────────────────────────────────────────────────────────

describe('10. foldbase takes only a foldbase-audience token from auth', () => {
  const asking = async (token: string) => new FoldBase({ baseUrl: fbBase, token, tenant: A.id }).withAuth({ uid: 'e2e', role: 'admin' }).query('invoices', {}).then(() => 200, (e: { status?: number }) => e.status ?? 0)

  it('a realm-audience token from the same auth, for the same client, is refused; so is an HS256 token; the foldbase one reads', async () => {
    const realmToken = await handlers().invOrg.tokens!()
    expect(decode(realmToken)).toMatchObject({ sub: 'invoice', type: 'service', aud: AUDIENCE, iss: ISSUER })
    expect(await asking(realmToken)).toBe(401)
    expect(await asking(P.bob.session)).toBe(401)
    expect(await asking(hs256({ sub: 'invoice', type: 'service' }, 'any-secret-at-all-32-characters!!'))).toBe(401)
    expect(await asking(await handlers().invOrg.tokens!.for('foldbase')())).toBe(200)
    expect(fbLog()).not.toMatch(/JWT_SECRET \(deprecated\)/)
  })
})
