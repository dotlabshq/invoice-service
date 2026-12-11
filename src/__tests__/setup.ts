import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { FoldBase } from '@baseworks/foldbase'
import { parseJwtPayload } from '@baseworks/auth/jwt'
import { testRealm } from '@baseworks/auth/testing'
import { INVOICE_ACTIONS, type InvoiceAction } from '../lib/org.js'
// The foldbase conformance harness boots the Go binary as a private sibling.
// @ts-expect-error — plain ESM helper, no types
import { bootServer, signJwt } from '../../../foldbase/conformance/harness.mjs'
import { createApp, registerDefinitions } from '../app.js'

const here = dirname(fileURLToPath(import.meta.url))
const FB_SECRET = 'invoice-service-foldbase-secret-32chr'

/**
 * The realm the tests' tokens come from: an ES256 key and its JWKS on a local
 * port (`@baseworks/auth/testing`). The service verifies through
 * `AUTH_JWKS_URI` only, as in a real realm (ADR 0013; no shared secret).
 * foldbase below still runs on its own HS256 secret: that is foldbase's
 * standalone mode, kept for unit suites (ADR 0013, code check item 3).
 */
export const realm = await testRealm()
export const USER_ID = 'user-test-001'

/**
 * A fresh organization per test.
 *
 * The org id IS the storage tenant here, so two tests sharing one would share a
 * directory — and the isolation this service is built on would be the thing not
 * under test. A unique foldbase tenant on the client does nothing: the store
 * overrides it per request with the org id.
 */
export const newOrgId = (): string => `org-${randomUUID()}`

process.env['AUTH_JWKS_URI'] = realm.jwks_uri
delete process.env['JWT_SECRET']

export interface TestFoldBase {
  base: string
  svcToken: string
  stop: () => Promise<void>
}

/** One foldbase Go sibling per test file, on an in-memory SQLite. */
export async function bootTestFoldBase(): Promise<TestFoldBase> {
  const es = await bootServer({
    cmd: './bin/foldbase',
    dir: resolve(here, '../../../foldbase/go'),
    env: { FOLDBASE_AUTH: 'service-jwt', FOLDBASE_JWT_SECRET: FB_SECRET },
  })
  const svcToken = signJwt({ sub: 'invoice-service', type: 'service' }, FB_SECRET)
  return { base: es.base, svcToken, stop: es.stop }
}

export function makeToken(userId = USER_ID): string {
  return realm.sign({ sub: userId, type: 'human' }, 3600)
}

export function makeServiceToken(name = 'svc'): string {
  return realm.sign({ sub: name, type: 'service' }, 3600)
}

/** What a role is allowed by this service's manifest, the way org-service would answer. */
const BY_ROLE: Record<string, string[]> = {
  viewer: ['invoice.read'],
  member: ['invoice.read', 'invoice.write', 'invoice.finalize', 'invoice.record_payment', 'invoice.void', 'invoice.mirror'],
  admin: ['invoice.read', 'invoice.write', 'invoice.finalize', 'invoice.record_payment', 'invoice.refund_record', 'invoice.void', 'invoice.mirror', 'invoice.fiscal_update', 'invoice.configure'],
  owner: ['invoice.read', 'invoice.write', 'invoice.finalize', 'invoice.record_payment', 'invoice.refund_record', 'invoice.void', 'invoice.mirror', 'invoice.fiscal_update', 'invoice.configure'],
}

export interface FakeOrgOptions {
  /** A slug or short id that names an org: the real service resolves these. */
  aliases?: Record<string, string>
  /** What customers-service knows: a reference maps to the customer it resolves to. Anything else is a 404. */
  customers?: Record<string, { id: string; name: string }>
  /** false: the app's manifest is not registered, so nobody is allowed anything. */
  registered?: boolean
  /** true: `/authz/permissions` fails, as when org-service is down mid-request. */
  permissionsDown?: boolean
}

/**
 * Stand in for the two services this one calls: org-service (the PDP: who is a member, and which of this service's
 * actions they may do) and customers-service (an invoice references a customer, and the reference is resolved before
 * anything is written).
 *
 * Every request asks org-service whether the caller is a member, so a test that did not answer that question would be
 * testing nothing but a 502. `roles` maps an org id to what the PDP says; anything absent answers `none`, which is how
 * a non-member looks. `calls.customers` lists the Authorization header each customers request carried.
 */
export function fakeOrgService(roles: Record<string, string>, o: FakeOrgOptions = {}) {
  const aliases = o.aliases ?? {}
  const customers = o.customers ?? { cus_1: { id: 'cus_1', name: 'Acme GmbH' } }
  const realFetch = globalThis.fetch
  const answer = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const calls = { permissions: 0, customers: [] as Array<{ auth: string | null; org: string | null }> }
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('http://customers.test')) {
      const h = new Headers(init?.headers)
      calls.customers.push({ auth: h.get('authorization'), org: h.get('x-org-id') })
      const ref = decodeURIComponent(url.split('/customers/')[1] ?? '')
      const found = customers[ref]
      return found ? answer({ customer: found }) : answer({ error: 'not_found' }, 404)
    }
    if (url.includes('/authz/permissions')) {
      calls.permissions++
      if (o.permissionsDown) return answer({ error: 'internal' }, 500)
      const asked = JSON.parse(String(init?.body ?? '{}')) as { app: string; scope_id: string }
      const role = roles[asked.scope_id] ?? 'none'
      let permissions = o.registered === false ? [] : BY_ROLE[role] ?? []
      // org-service holds a read-only credential (`access: ['read']`) to the actions that only read.
      const bearer = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '') ?? ''
      const access = (parseJwtPayload(bearer) as { access?: string[] } | null)?.access
      if (access && !access.includes('write')) permissions = permissions.filter((p) => INVOICE_ACTIONS[p as InvoiceAction].access === 'read')
      return answer({ app: asked.app, scope_id: asked.scope_id, role, permissions })
    }
    if (!url.includes('/authz/role')) return realFetch(input as never, init)
    const named = new URL(url).searchParams.get('scope') ?? ''
    // The real PDP resolves an id, a slug or a short id and answers with the
    // scope it landed on. `aliases` is how a test says "this slug is that org".
    const scope = aliases[named] ?? named
    const role = roles[scope] ?? 'none'
    return answer(role === 'none' ? { role: 'none' } : { role, via: { scope_id: scope, scope_kind: 'org' } })
  }) as typeof fetch
  const restore = () => { globalThis.fetch = realFetch }
  return Object.assign(restore, { calls })
}

/**
 * An app on the shared foldbase, with `orgId` as the org every request names
 * unless it says otherwise.
 */
export async function makeTestApp(fb: TestFoldBase, orgId: string) {
  const client = new FoldBase({ baseUrl: fb.base, token: fb.svcToken, tenant: 'unused' })
  await registerDefinitions(client)
  // No answer is remembered between requests: each test sets its own org-service.
  process.env['INVOICE_PERMISSION_CACHE_SECONDS'] = '0'
  const app = createApp(client, 'http://org.test', 'http://customers.test')

  function req(method: string, path: string, body?: unknown, o: { token?: string; org?: string | null } = {}) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${o.token ?? makeToken()}`,
      'Content-Type': 'application/json',
    }
    // `org: null` is how a test says "send no X-Org-Id at all".
    if (o.org !== null) headers['X-Org-Id'] = o.org ?? orgId
    const init: RequestInit = { method, headers }
    if (body !== undefined) init.body = JSON.stringify(body)
    return app.fetch(new Request(`http://localhost${path}`, init))
  }

  return {
    app,
    get: (path: string, o?: Parameters<typeof req>[3]) => req('GET', path, undefined, o),
    post: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('POST', path, body, o),
    patch: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('PATCH', path, body, o),
    put: (path: string, body: unknown, o?: Parameters<typeof req>[3]) => req('PUT', path, body, o),
    del: (path: string, o?: Parameters<typeof req>[3]) => req('DELETE', path, undefined, o),
    unauth: (path: string) => app.fetch(new Request(`http://localhost${path}`, { method: 'GET' })),
  }
}
