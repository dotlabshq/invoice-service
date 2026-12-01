/**
 * The camelCase names this client spoke until 0.3.0, kept for callers that have not moved
 * (billing-service, stripe-service, apps). Everything here is deprecated and goes when the last
 * caller has moved:
 *
 *   - answers: each old name is put back on the object as a non-enumerable getter of the snake_case
 *     field, so `invoice.totalCents` still reads while `JSON.stringify` and `toEqual` see only the
 *     snake_case object (`issuedAt` / `dueAt` went in 2.0 with the fields they read);
 *   - requests: old input names are renamed to snake_case before they are sent. The new name wins
 *     when both are given.
 */

const INVOICE: Record<string, string> = {
  shortId: 'short_id', customerId: 'customer_id', customerName: 'customer_name', subtotalCents: 'subtotal_cents',
  totalCents: 'total_cents', amountPaidCents: 'amount_paid_cents', balanceCents: 'balance_cents', createdAt: 'created_at', updatedAt: 'updated_at',
}
const LINE: Record<string, string> = { unitPriceCents: 'unit_price_cents', amountCents: 'amount_cents', productId: 'product_id' }
const TRANSACTION: Record<string, string> = {
  invoiceId: 'invoice_id', invoiceNumber: 'invoice_number', customerId: 'customer_id', customerName: 'customer_name',
  amountCents: 'amount_cents', createdAt: 'created_at',
}

function alias<T extends object>(o: T, names: Record<string, string>): T {
  for (const [old, now] of Object.entries(names)) {
    if (old in o) continue
    Object.defineProperty(o, old, { get: () => (o as Record<string, unknown>)[now], enumerable: false, configurable: true })
  }
  return o
}

/** An invoice as the service answered it, with the old names readable. */
export function oldNamesOnInvoice<T extends { lines?: unknown }>(invoice: T): T {
  const o = invoice as T & { lines?: object[] }
  if (Array.isArray(o.lines)) o.lines.forEach((l) => alias(l, LINE))
  return alias(o, INVOICE)
}

export function oldNamesOnTransaction<T extends object>(t: T): T {
  return alias(t, TRANSACTION)
}

/** A request body with the old names renamed to snake_case; `rename` lists the old → new pairs; `lines` are renamed too. */
function renamed(body: object | undefined, names: Record<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(body ?? {})) {
    const key = names[k] ?? k
    if (key !== k && key in (body as object)) continue // the new name wins
    out[key] = v
  }
  return out
}

export function newNamesOnLines<T extends { lines?: unknown }>(body: T): Record<string, unknown> {
  const out = renamed(body, { customerId: 'customer_id' })
  if (Array.isArray(out['lines'])) out['lines'] = (out['lines'] as object[]).map((l) => renamed(l, LINE))
  return out
}

export const newNamesOnFinalize = (b: object) => renamed(b, { issuedAt: 'issued_at', dueAt: 'due_at' })
export const newNamesOnPayment = (b: object) => renamed(b, { amountCents: 'amount_cents' })
