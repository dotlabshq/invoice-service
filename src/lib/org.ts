import type { MiddlewareHandler } from 'hono'
import { credentialKey } from '@baseworks/auth/principal'
import { serviceCallers, serviceNotAllowed } from '@baseworks/auth/service-callers'
import { serviceIdentity, type ServiceTokens } from '@baseworks/auth/service-token'
import { can, type PermissionSet } from '@baseworks/core/permissions'
import { createOrgClient, permissionReader } from '@baseworks/org'

/**
 * What invoice-service asks org-service, beyond "which organization is this".
 *
 * This service does not decide who may do what and names no role. It tells
 * org-service what its own actions ask for (`register()`, once at boot, as the
 * app `invoice`), and for each request asks, **with the person's own token**,
 * which of those actions they may do in the organization. `can()` reads the
 * answer (workspace ADR 0003 §5a).
 *
 * Until the registration has succeeded org-service answers with no
 * permissions, so a person is refused everything. Closed, not open.
 *
 *   ORG_SERVICE_URL                  org-service's own address (not a gateway's)
 *   AUTH_URL                         auth-service's API, for this service's own tokens
 *   INVOICE_SERVICE_CLIENT_ID      default `invoice`: the name it registers as, its client id at auth
 *   SERVICE_PRIVATE_KEY            its key pair's private half (method B, ADR 0013 D4); with it the
 *                                  secret below is not used. Needs AUTH_ISSUER.
 *   INVOICE_SERVICE_CLIENT_SECRET  its secret at auth-service (method A, AUTH_SERVICE_CLIENTS)
 *   INVOICE_PERMISSION_CACHE_SECONDS  how long an answer is kept; default 15
 *
 * A service calling as itself is checked against `INVOICE_ACTIONS[action].services`
 * here, with no question to org-service (ADR 0013 D6); see `permit()`.
 *
 *   SERVICE_CALLERS            `<name>:<client id>,…` when a caller's client id in this realm is not its
 *                              name (or `<name>-service`); shared name, the same value in every service.
 *                              Also maps the role `product` to the realm's product backends.
 *   ENFORCE_SERVICE_ACTIONS    `1`: refuse a service call the manifest does not list (403). Unset (2.2.0's
 *                              default): allow it and log `service_call_not_listed`
 */

/** The app invoice-service is, to org-service's decision point. */
export const INVOICE_APP = 'invoice'

/**
 * What each action asks for. Registered at boot; org-service decides with it for
 * people. `services` names who may call the action as themselves (ADR 0013 D6),
 * and this service decides that locally (`permit()`); found in the callers' code
 * on 2026-12-11:
 *
 * - stripe (stripe-service): reads an invoice (`routes/stripe.ts`, a checkout for
 *   an invoice; `lib/refunds.ts`; and through pay-service, which reads the invoice
 *   a charge settles with the caller's own token), mirrors a Stripe invoice
 *   (`lib/invoice-mirror.ts`), records its payment (`webhook.ts`) and the
 *   provider's refunds (`lib/refunds.ts`).
 * - `product`: the realm's product backend, a role and not a name; the realm maps
 *   it, `SERVICE_CALLERS=product:driptab`, and without a mapping it matches
 *   nobody. Today: driptab's api lists a customer's invoices (`app.ts`, the
 *   billing page), and through billing-service, which raises invoices with the
 *   caller's own token, drafts and finalizes one when it opens or cancels an
 *   invoice-collected subscription (and edits the draft's metadata on a redate).
 *
 * billing-service is not named: it never calls as itself, it passes on the token
 * of the request it serves, so invoice-service sees that request's caller.
 */
export const INVOICE_ACTIONS = {
  // Listing and reading invoices and the payment ledger.
  'invoice.read': { min_role: 'viewer', access: 'read', services: ['stripe', 'product'] },
  // Drafting an invoice and editing a draft.
  'invoice.write': { min_role: 'member', access: 'write', services: ['product'] },
  // Issuing one: it gets its number and is frozen. Its own action so a product can let people draft and not issue.
  'invoice.finalize': { min_role: 'member', access: 'write', services: ['product'] },
  // Recording that money came in.
  'invoice.record_payment': { min_role: 'member', access: 'write', services: ['stripe'] },
  // Recording that a payment was given back, in part or in full, or that such a refund moved (2.1). stripe-service records
  // a provider's refunds as a service; a person (an admin) records only `manual:` refunds, on payments entered by hand.
  'invoice.refund_record': { min_role: 'admin', access: 'write', services: ['stripe'] },
  // Cancelling an issued invoice.
  'invoice.void': { min_role: 'member', access: 'write' },
  // Keeping a copy of a document issued elsewhere (Stripe's invoice, a paper one): the mirror upsert.
  'invoice.mirror': { min_role: 'member', access: 'write', services: ['stripe'] },
  // Recording where the invoice stands with a tax system, and the number another system gave an invoice already issued.
  // Its own action: nobody gets it by being able to write.
  'invoice.fiscal_update': { min_role: 'admin', access: 'write' },
  // The organization's numbering series. Its own action: it decides what the legal numbers look like from now on.
  'invoice.configure': { min_role: 'admin', access: 'write' },
} as const

export type InvoiceAction = keyof typeof INVOICE_ACTIONS

export interface OrgAccess {
  /**
   * What this caller may do with this service's actions in one organization.
   * `credential` says whose answer it is (`credentialKey(principal)`): a
   * session and a read-only token of the same person must not share one.
   */
  permissions(bearer: string, orgId: string, credential: string): Promise<PermissionSet>
  /** Tell org-service what the actions ask for. Throws when it is refused. */
  register(): Promise<void>
  /** This service's own realm token, for the calls it makes as itself (registering with org). null: no identity configured. */
  ownToken(): Promise<string | null>
  /** Its one credential at auth (ADR 0013 D5), shared with the foldbase token source; null when none is configured. */
  tokens: ServiceTokens | null
}

type Env = Record<string, string | undefined>

export function orgAccess(baseUrl: string, env: Env = process.env, fetchImpl?: typeof fetch): OrgAccess {
  const ttl = Number(env['INVOICE_PERMISSION_CACHE_SECONDS'] ?? 15)
  const remembered = permissionReader({ ttl_seconds: Number.isFinite(ttl) ? ttl : 15 })
  const client = (token: string) => createOrgClient({ base_url: baseUrl, token, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
  // One credential, any audience: the realm token here, the foldbase one in index.ts.
  const tokens = invoiceIdentity(env, fetchImpl)

  /** This service's own identity, for the one call it makes as itself. */
  async function ownToken(): Promise<string | null> {
    return tokens ? tokens() : null
  }

  return {
    permissions(bearer, orgId, credential) {
      return remembered.read(`${credential}\u0000${orgId}`, () =>
        client(bearer).permissions({ app: INVOICE_APP, scope_id: orgId }))
    },
    async register() {
      const token = await ownToken()
      if (!token) throw new Error('invoice-service has no service identity')
      await client(token).registerApp({
        name: INVOICE_APP,
        origin: env['APP_PUBLIC_URL'] || 'invoice-service',
        actions: INVOICE_ACTIONS,
      } as never)
    },
    ownToken,
    tokens,
  }
}

/**
 * invoice's identity at auth: `SERVICE_PRIVATE_KEY` (a key pair) when set, else
 * `INVOICE_SERVICE_CLIENT_SECRET`; null with neither, or without `AUTH_URL`.
 */
export function invoiceIdentity(env: Env = process.env, fetchImpl?: typeof fetch): ServiceTokens | null {
  return serviceIdentity({
    client_id: env['INVOICE_SERVICE_CLIENT_ID'] || INVOICE_APP,
    client_secret: env['INVOICE_SERVICE_CLIENT_SECRET'],
    env,
    expires_in: 300,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
}

/** Which services may call which action as themselves: `INVOICE_ACTIONS[…].services`, decided here. */
export const invoiceServiceCallers = (env: Env = process.env, log?: (line: string) => void) =>
  serviceCallers({ service: INVOICE_APP, actions: INVOICE_ACTIONS, env, ...(log ? { log } : {}) })

/**
 * The gate on one route: may this caller do `action` in the request's
 * organization? Runs after `requireAuth` and `requireOrg`.
 *
 * A service token is a plane caller acting as itself: `requireOrg` let it
 * through without a membership, and there is no person to ask org-service
 * about. It may do `action` only if `INVOICE_ACTIONS[action].services` names it
 * (ADR 0013 D6), checked here from the constant. In 2.2.0 a call the list does
 * not name is still allowed and logged (`service_call_not_listed`);
 * `ENFORCE_SERVICE_ACTIONS=1` refuses it with 403 `service_not_allowed`.
 * Rules about data stay in the routes (a provider's refund only from a service).
 */
export function permit(org: OrgAccess, action: InvoiceAction, callers = invoiceServiceCallers()): MiddlewareHandler {
  return async (c, next) => {
    if (c.get('org_role') === 'service') {
      const decision = callers.check({
        caller: (c.get('principal') as { id: string }).id,
        action,
        route: `${c.req.method} ${c.req.path}`,
        org_id: c.get('org_id'),
      })
      return decision.allowed ? next() : c.json(serviceNotAllowed(action), 403)
    }
    const auth = c.get('auth') as { principal: Parameters<typeof credentialKey>[0] }
    let set: PermissionSet
    try {
      // The memory is the credential's, not the person's.
      set = await org.permissions(c.get('bearer'), c.get('org_id'), credentialKey(auth.principal))
    } catch (e) {
      // Cannot ask is not "yes".
      return c.json({ error: 'authz_unavailable', message: (e as Error).message }, 502)
    }
    if (!can(set, action)) {
      return c.json({ error: 'forbidden', message: `Missing permission ${action}`, permission: action }, 403)
    }
    return next()
  }
}

/**
 * Register the actions with org-service, retrying while it is not up yet (a
 * realm starts in no fixed order). Never throws and never blocks the boot.
 */
export async function registerWithOrg(access: OrgAccess, opts: { attempts?: number; delay_ms?: number; log?: (m: string) => void } = {}): Promise<boolean> {
  const attempts = opts.attempts ?? 10
  const log = opts.log ?? ((m) => console.log(m))
  let last = ''
  for (let i = 1; i <= attempts; i++) {
    try {
      await access.register()
      log(`invoice-service: registered its actions with org-service (${Object.keys(INVOICE_ACTIONS).length})`)
      return true
    } catch (err) {
      last = err instanceof Error ? err.message : String(err)
    }
    if (i < attempts) await new Promise((r) => setTimeout(r, opts.delay_ms ?? 3_000))
  }
  log(`invoice-service: NOT registered with org-service after ${attempts} attempts (${last}); people are refused until a later start succeeds`)
  return false
}
