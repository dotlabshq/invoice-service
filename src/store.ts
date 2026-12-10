import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { InvoiceEvents, RefundIdEvents, TransactionEvents } from '@baseworks/invoice/events'
import { serviceAudit, type EmitAudit } from '@baseworks/auth/principal'
import { createHash, randomUUID } from 'node:crypto'
import { FISCAL_STATUSES, NumberingEvents, type FiscalStatus } from '@baseworks/invoice/events'
import type {
  ExternalRef,
  Fiscal,
  FiscalInput,
  InvoiceDto,
  InvoiceRow,
  InvoiceLineDto,
  InvoiceLineInput,
  InvoicePayment,
  InvoiceRefund,
  InvoiceRefundEntry,
  InvoiceRefundMovement,
  InvoiceRefundStatus,
  InvoiceSource,
  Metadata,
  MirrorInvoiceInput,
  Numbering,
  NumberingInput,
  PaymentStatus,
  RefundStatus,
  TransactionDto,
  TransactionRow,
} from '@baseworks/invoice'
import { REFUND_STATUSES } from '@baseworks/invoice'
import { generateShortId } from '@baseworks/core'
import {
  addDays,
  compareDocumentDate,
  compareDocumentOrder,
  documentDateFromMs,
  documentDateToMs,
  parseDocumentDate,
  periodOf,
  resolveDocumentDate,
  todayUtc,
  type DocumentDate,
} from '@baseworks/core/document-date'

/** What a caller sends, as the routes hand it over: snake_case, the old names already renamed. */
export interface CreateInvoiceInput { customer_id: string; currency: string; lines: InvoiceLineInput[]; metadata?: Metadata; external_number?: string }
export interface UpdateInvoiceInput { customer_id?: string; lines?: InvoiceLineInput[]; metadata?: Metadata; external_number?: string | null }
export interface FinalizeInvoiceInput { document_date?: string; due_date?: string; external_number?: string }
export interface RecordPaymentInput { amount_cents: number; method?: string; reference?: string; payment_id?: string; document_date?: string }
export interface VoidInvoiceInput { reason?: string; void_date?: string }
/**
 * 2.1. A refund of one payment entry, keyed by `refund_id`. `document_date` absent: today (UTC) when new, kept after.
 * `caller`: a service (a provider's connector) or a person; the route says which, and who may record what.
 */
export interface RecordRefundInput { amount_cents: number; status: RefundStatus; document_date?: string; caller: 'service' | 'person' }
/** `from` / `to`: calendar days, both included, compared with `document_date`. */
export interface DateRange { from?: string; to?: string }
/** The list's filters (1.1.0). All combine with AND. */
export interface ListInvoicesOptions extends DateRange {
  limit?: number
  offset?: number
  status?: string
  payment_status?: PaymentStatus[]
  /** 2.1 */
  refund_status?: InvoiceRefundStatus[]
  overdue?: boolean
  source?: InvoiceSource
  fiscal_status?: FiscalStatus
  customer_id?: string
  external_number?: string
}
/** The mirror upsert as the route hands it over: the customer resolved and named, the old ms dates already days. */
export type MirrorInput = Omit<MirrorInvoiceInput, 'customer_id' | 'issued_at' | 'due_at' | 'paid_at' | 'voided_at' | 'document_date'> & { document_date: string; customer_id: string; customer_name: string }

/**
 * Who caused a write, and the request it belongs to: `auditOf(c, { org_id })`
 * from `@baseworks/auth/hono` in a route. Every store function that writes
 * takes one; none invents an actor (workspace ADR 0004 §6).
 */
export type Audit = EmitAudit

/**
 * The AR ledger over foldbase. This is the owning-app logic (foldbase rule 2):
 * it computes ALL derived money — line amounts, subtotal/total, the per-org
 * number at finalize, the running amount-paid, and the resulting status — and
 * carries them as absolute values into the event, so the projection is a plain
 * upsert. Money is integer cents; a finalized invoice is immutable (only payments
 * and void follow). Invoices are per-org, so every op runs against
 * `fb.withTenant(orgId)`.
 */

export class StoreError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
    /** More fields for the answer's body. */
    readonly details?: Record<string, unknown>,
  ) {
    super(message ?? code)
    this.name = 'StoreError'
  }
}

/** Map a foldbase optimistic-concurrency conflict to a retryable 409. Used by every
 *  mutating path that emits at a version captured at read time (real OCC). */
function throwIfConflict(e: unknown): never {
  if (e instanceof FoldBaseError && e.status === 409) {
    throw new StoreError(409, 'conflict', 'Invoice changed concurrently — retry')
  }
  throw e
}

/**
 * A raw event payload, or a line inside one, with its field names in snake_case. Events and `lines` written
 * before 0.3.0 say `unitPriceCents`, `amountCents`, `productId`; newer ones say `unit_price_cents`, …
 * History is not rewritten, so whatever reads a payload itself reads both. Where both are there, the
 * snake_case one is the one.
 */
export function snake(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(payload)) {
    const key = k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
    if (key !== k && key in payload) continue
    out[key] = v
  }
  return out
}

/** The lines of an invoice as stored (a JSON string), in snake_case whichever release wrote them. */
function parseLines(s: string): InvoiceLineDto[] {
  try {
    const arr = JSON.parse(s) as Array<Record<string, unknown>>
    return Array.isArray(arr) ? (arr.map(snake) as unknown as InvoiceLineDto[]) : []
  } catch {
    return []
  }
}

/** Compute line amounts (integer cents) + subtotal/total from raw line inputs. */
function priceLines(inputs: InvoiceLineInput[]): { lines: InvoiceLineDto[]; subtotal_cents: number } {
  if (!inputs.length) throw new StoreError(400, 'no_lines', 'An invoice needs at least one line')
  const lines: InvoiceLineDto[] = inputs.map((l) => {
    const unit = l.unit_price_cents as number
    if (!Number.isInteger(unit) || unit < 0) {
      throw new StoreError(400, 'bad_line', `unit_price_cents must be a non-negative integer (got ${unit})`)
    }
    if (!(l.quantity > 0)) throw new StoreError(400, 'bad_line', 'line quantity must be > 0')
    return {
      description: l.description,
      quantity: l.quantity,
      unit_price_cents: unit,
      amount_cents: Math.round(l.quantity * unit),
      product_id: l.product_id ?? null,
    }
  })
  const subtotal_cents = lines.reduce((acc, l) => acc + l.amount_cents, 0)
  return { lines, subtotal_cents }
}

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback
  try {
    return JSON.parse(s) as T
  } catch {
    return fallback
  }
}

/** Where the invoice stands with its payments. Derived from the row, never stored. A refund does not change it (2.1). */
export function paymentStatusOf(status: string, amount_paid_cents: number): PaymentStatus {
  if (status === 'draft' || status === 'void') return 'not_due'
  if (status === 'paid') return 'paid'
  return amount_paid_cents > 0 ? 'partially_paid' : 'unpaid'
}

/**
 * What of the invoice's payments was given back (2.1), beside `payment_status`, which a refund never changes. `refunded`
 * once the succeeded refunds reach the amount paid on the invoice. A paid invoice was paid in full, so for it that is the
 * larger of the linked payments and the total: a paid mirror of 990 with 500 linked and 500 refunded is
 * `partially_refunded`. Derived on every read, so a later payment or a mirror's new total moves it with nothing written.
 */
export function refundStatusOf(r: Pick<InvoiceRow, 'status' | 'amount_paid_cents' | 'total_cents' | 'refunded_cents'>): InvoiceRefundStatus {
  const refunded = r.refunded_cents ?? 0
  if (refunded <= 0) return 'none'
  const paid = r.status === 'paid' ? Math.max(r.amount_paid_cents, r.total_cents) : r.amount_paid_cents
  return refunded >= paid ? 'refunded' : 'partially_refunded'
}

/** The refunds an invoice row holds (2.1), oldest first. A row from before has none. */
const refundsOf = (r: InvoiceRow): InvoiceRefundEntry[] => parseJson<InvoiceRefundEntry[]>(r.refunds, [])
/** The sum of the succeeded refunds, of one payment when `payment_id` is given. */
const succeededOf = (entries: InvoiceRefundEntry[], payment_id?: string) =>
  entries.filter((e) => e.status === 'succeeded' && (payment_id === undefined || e.payment_id === payment_id)).reduce((n, e) => n + e.amount_cents, 0)

const sourceOf = (r: InvoiceRow): InvoiceSource => (r.source === 'stripe' || r.source === 'manual' ? r.source : 'local')

function fiscalOf(r: InvoiceRow): Fiscal | null {
  if (!r.fiscal_status) return null
  return {
    status: r.fiscal_status as FiscalStatus,
    system: r.fiscal_system || null,
    external_id: r.fiscal_external_id || null,
    message: r.fiscal_message || null,
    updated_at: r.fiscal_updated_at ?? 0,
  }
}

// ── the days of a row (ADR 0010) ────────────────────────────────────────────
// Rows folded from events before 2.0 hold epoch millis (`issued_at`, …) and no day: their day is that instant's in UTC.

const dayOf = (day: string | null | undefined, ms: number | null | undefined): DocumentDate | null =>
  day ? parseDocumentDate(day) : ms != null && ms > 0 ? documentDateFromMs(ms) : null
const documentDateOf = (r: InvoiceRow) => dayOf(r.document_date, r.issued_at)
const dueDateOf = (r: InvoiceRow) => dayOf(r.due_date, r.due_at)
const paymentDateOf = (t: TransactionRow) => dayOf(t.document_date, null) ?? documentDateFromMs(t.created_at)

/** What the row alone cannot say about an invoice written before 2.0: read from its payments and its stream. */
interface Derived { paid_date?: DocumentDate | null; void_date?: DocumentDate | null; void_reason?: string | null }

function toInvoice(r: InvoiceRow, derived: Derived = {}): InvoiceDto {
  const paid = r.status === 'paid'
  const voided = r.status === 'void'
  // An invoice finalized by 1.2.x with an external number has `number` 0 and held that number as its `number_text`: it has
  // no internal number, so it answers none, and `display_number` is its external number as it is now (or none).
  const number_text = r.number > 0 ? r.number_text || String(r.number) : null
  return {
    id: r.id,
    short_id: r.short_id,
    number: r.number > 0 ? r.number : null,
    number_text,
    external_number: r.external_number || null,
    display_number: r.external_number || number_text,
    status: r.status,
    customer_id: r.customer_id,
    customer_name: r.customer_name === '' ? null : r.customer_name,
    currency: r.currency,
    lines: parseLines(r.lines),
    subtotal_cents: r.subtotal_cents,
    total_cents: r.total_cents,
    amount_paid_cents: r.amount_paid_cents,
    refunded_cents: r.refunded_cents ?? 0,
    // A paid invoice owes nothing, whatever the entries add up to (a mirror may be paid before its payment is linked).
    balance_cents: paid ? 0 : r.total_cents - r.amount_paid_cents,
    document_date: documentDateOf(r),
    due_date: dueDateOf(r),
    paid_date: paid ? dayOf(r.paid_date, r.paid_at) ?? derived.paid_date ?? null : null,
    void_date: voided ? dayOf(r.void_date, r.voided_at) ?? derived.void_date ?? null : null,
    void_reason: voided ? r.void_reason || derived.void_reason || null : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
    source: sourceOf(r),
    external_refs: parseJson<ExternalRef[]>(r.external_refs, []),
    metadata: parseJson<Metadata>(r.metadata, {}),
    tax_cents: r.tax_cents ?? 0,
    payment_status: paymentStatusOf(r.status, r.amount_paid_cents),
    refund_status: refundStatusOf(r),
    fiscal: fiscalOf(r),
  }
}

/** The stream of the ledger entry of one payment_id: made from it, so one payment_id is one entry. */
export const paymentTxnId = (payment_id: string) => `pay-${createHash('sha256').update(payment_id).digest('hex').slice(0, 32)}`
/**
 * The ledger rows of one refund_id (2.1), one stream each, written once: its first movement is `rfd-<hash>`, the next ones
 * `rfd-<hash>-<n>` (n = 1, 2, …).
 */
export const refundTxnId = (refund_id: string, n = 0) => `rfd-${createHash('sha256').update(refund_id).digest('hex').slice(0, 32)}${n ? `-${n}` : ''}`
/** The claim stream of a refund id (2.1): whoever wrote its first event holds the id for good. */
export const refundIdStream = (refund_id: string) => `rid-${createHash('sha256').update(`refund:${refund_id}`).digest('hex').slice(0, 40)}`

/**
 * A refund's final statuses (2.1). `pending` never overwrites one (late news, nothing written); between them the last write
 * wins, so a succeeded refund that the bank returns can fail, and one reported failed and then succeeded counts again.
 * pay-service 1.3.0 applies the same rule to a payment's refunds.
 */
const FINAL: ReadonlySet<RefundStatus> = new Set(['succeeded', 'failed', 'canceled'])
/** What counts against the payment: pending and succeeded refunds, so an accepted pending refund can always succeed. */
const HELD: ReadonlySet<RefundStatus> = new Set(['pending', 'succeeded'])

const METADATA_KEY = /^[a-z][a-z0-9_]*$/
/** At most 50 keys, snake_case, values a string (500 chars at most), a number, a boolean or null. */
export function checkMetadata(m: Metadata): Metadata {
  const keys = Object.keys(m)
  if (keys.length > 50) throw new StoreError(400, 'bad_metadata', 'metadata holds at most 50 keys')
  for (const k of keys) {
    if (!METADATA_KEY.test(k)) throw new StoreError(400, 'bad_metadata', `metadata key '${k}' must be snake_case`)
    const v = m[k]
    if (typeof v === 'string' && v.length > 500) throw new StoreError(400, 'bad_metadata', `metadata value of '${k}' is over 500 characters`)
    if (!(v === null || ['string', 'number', 'boolean'].includes(typeof v))) throw new StoreError(400, 'bad_metadata', `metadata value of '${k}' must be a string, number, boolean or null`)
  }
  return m
}

export type Store = ReturnType<typeof createStore>

export interface StoreOptions {
  /** How long a claim holds a number before another writer may take it over. Tests shorten it. */
  claim_lease_ms?: number
}

export function createStore(fb: FoldBase, options: StoreOptions = {}) {
  const scoped = (orgId: string) => {
    const t = fb.withTenant(orgId)
    return {
      q: t.withAuth({ uid: 'invoice-service', role: 'admin' }),
      invoices: t.catalog(InvoiceEvents),
      transactions: t.catalog(TransactionEvents),
      numbering: t.catalog(NumberingEvents),
      refundIds: t.catalog(RefundIdEvents),
      events: (streamId: string, fromVersion: number) => t.readStream(streamId, { fromVersion, limit: 500 }),
      version: (streamId: string) => t.streamVersion(streamId).then((v) => v.version),
    }
  }

  async function rowByRef(orgId: string, ref: string): Promise<InvoiceRow | null> {
    const { q } = scoped(orgId)
    for (const field of ['id', 'short_id'] as const) {
      const res = await q.query<InvoiceRow>('invoices', { where: { [field]: { eq: ref } }, limit: 1 })
      if (res.rows[0]) return res.rows[0]
    }
    return null
  }

  async function requireRow(orgId: string, ref: string): Promise<InvoiceRow> {
    const row = await rowByRef(orgId, ref)
    if (!row) throw new StoreError(404, 'not_found', 'Invoice not found')
    return row
  }

  /**
   * The invoice as a write must see it: the stream version FIRST, then the row. Anything written before the version was
   * read is in the row, and anything written after makes the emit at `expected` a 409, so a decision is never taken on a
   * row older than the version it writes over. (Read the other way round, a second finalize or a lost payment slips through.)
   */
  async function loadForWrite(orgId: string, ref: string): Promise<{ row: InvoiceRow; expected: number }> {
    const { id } = await requireRow(orgId, ref)
    const expected = await scoped(orgId).version(id)
    return { row: await requireRow(orgId, id), expected }
  }

  /** A mirror is the provider's document: only the mirror upsert changes it (rule 3). */
  function refuseMirror(row: InvoiceRow, what: string): void {
    const source = sourceOf(row)
    if (source !== 'local') {
      throw Object.assign(new StoreError(409, 'mirrored', `This invoice mirrors a document from ${source}: ${what} is not done here`), { source })
    }
  }

  /** The `where` of a list: every filter given, combined with AND. */
  function filterOf(opts: ListInvoicesOptions): Record<string, unknown> | undefined {
    const and: Array<Record<string, unknown>> = []
    if (opts.status) and.push({ status: { eq: opts.status } })
    if (opts.payment_status?.length) {
      const one = (p: PaymentStatus): Record<string, unknown> =>
        p === 'paid' ? { status: { eq: 'paid' } }
        : p === 'unpaid' ? { and: [{ status: { eq: 'finalized' } }, { amount_paid_cents: { lte: 0 } }] }
        : p === 'partially_paid' ? { and: [{ status: { eq: 'finalized' } }, { amount_paid_cents: { gt: 0 } }] }
        : { status: { in: ['draft', 'void'] } }
      and.push({ or: opts.payment_status.map(one) })
    }
    // Owed and past due: finalized (so unpaid or partly paid) with a due date before today (UTC). A paid invoice, refunded
    // or not, is never here.
    if (opts.overdue) {
      const due_before = todayUtc()
      and.push({ status: { eq: 'finalized' } }, { or: [
        { due_date: { lt: due_before } },
        { and: [{ due_date: { eq: null } }, { due_at: { gt: 0 } }, { due_at: { lt: documentDateToMs(due_before) } }] },
      ] })
    }
    if (opts.source) {
      and.push(opts.source === 'local' ? { or: [{ source: { eq: 'local' } }, { source: { eq: null } }] } : { source: { eq: opts.source } })
    }
    if (opts.fiscal_status) and.push({ fiscal_status: { eq: opts.fiscal_status } })
    if (opts.customer_id) and.push({ customer_id: { eq: opts.customer_id } })
    if (opts.external_number) and.push({ external_number: { eq: opts.external_number } })
    return and.length ? { and } : undefined
  }

  // ── the list order: (document_date, created_at, id), newest first ─────────
  //
  // A row written since 2.0 holds its day; one folded from older events holds an instant (`issued_at` for an invoice,
  // `created_at` for a payment) and no day. The read model cannot compare the two, so each kind is asked for apart, as
  // many as the page can need, and the two are put in one order here. Rows with no date at all (drafts) come first.

  /** The first `count` rows of a query, in as many reads as the read model's page size asks. */
  async function take<T>(orgId: string, table: string, where: Record<string, unknown> | undefined, sort: string[], count: number): Promise<T[]> {
    const { q } = scoped(orgId)
    const rows: T[] = []
    while (rows.length < count) {
      const limit = Math.min(count - rows.length, 10_000)
      const res = await q.query<T>(table, { ...(where ? { where: where as never } : {}), sort, limit, offset: rows.length })
      rows.push(...res.rows)
      if (res.rows.length < limit) break
    }
    return rows
  }

  const both = (...parts: Array<Record<string, unknown> | undefined>): Record<string, unknown> => ({ and: parts.filter(Boolean) })

  /** Refuses a window that is not one (`from` after `to`, or not a day). */
  function checkRange(r: DateRange): DateRange {
    if (r.from !== undefined) parseDocumentDate(r.from)
    if (r.to !== undefined) parseDocumentDate(r.to)
    periodOf(todayUtc(), r)
    return r
  }

  const dayBounds = (column: string, r: DateRange) => [
    ...(r.from !== undefined ? [{ [column]: { gte: r.from } }] : []),
    ...(r.to !== undefined ? [{ [column]: { lte: r.to } }] : []),
  ]
  const msBounds = (column: string, r: DateRange) => [
    ...(r.from !== undefined ? [{ [column]: { gte: documentDateToMs(parseDocumentDate(r.from)) } }] : []),
    ...(r.to !== undefined ? [{ [column]: { lt: documentDateToMs(addDays(parseDocumentDate(r.to), 1)) } }] : []),
  ]

  /** Newest first by (document_date, created_at, id). */
  function newestFirst<T extends { id: string; created_at: number }>(rows: T[], day: (r: T) => string): T[] {
    const key = (r: T) => ({ id: r.id, created_at: r.created_at, document_date: day(r) })
    return rows.sort((a, b) => compareDocumentOrder(key(b), key(a)))
  }

  async function invoiceRows(orgId: string, where: Record<string, unknown> | undefined, range: DateRange, limit: number, offset: number): Promise<InvoiceRow[]> {
    const need = offset + limit
    const windowed = range.from !== undefined || range.to !== undefined
    const undated = windowed ? [] : await take<InvoiceRow>(orgId, 'invoices',
      both(where, { document_date: { eq: null } }, { or: [{ issued_at: { eq: null } }, { issued_at: { lte: 0 } }] }), ['-created_at', '-id'], need)
    if (undated.length >= need) return undated.slice(offset, need)
    const rest = need - undated.length
    const dated = await take<InvoiceRow>(orgId, 'invoices',
      both(where, { document_date: { ne: null } }, ...dayBounds('document_date', range)), ['-document_date', '-created_at', '-id'], rest)
    const legacy = both(where, { document_date: { eq: null } }, { issued_at: { gt: 0 } }, ...msBounds('issued_at', range))
    let old = await take<InvoiceRow>(orgId, 'invoices', legacy, ['-issued_at', '-id'], rest)
    if (old.length === rest && rest > 0) {
      // inside one day the order is by created_at, not by the old instant: take the whole of the last day
      const last = documentDateFromMs(old[old.length - 1]!.issued_at!)
      const day = await take<InvoiceRow>(orgId, 'invoices', both(legacy, ...msBounds('issued_at', { from: last, to: last })), ['-created_at', '-id'], Number.MAX_SAFE_INTEGER)
      old = [...old.filter((r) => documentDateFromMs(r.issued_at!) !== last), ...day]
    }
    return [...undated, ...newestFirst([...dated, ...old], (r) => documentDateOf(r)!)].slice(offset, need)
  }

  /** The payment entries of a query, newest first by (document_date, created_at, id). */
  async function transactionRows(orgId: string, where: Record<string, unknown> | undefined, range: DateRange, count: number): Promise<TransactionRow[]> {
    const dated = await take<TransactionRow>(orgId, 'transactions',
      both(where, { document_date: { ne: null } }, ...dayBounds('document_date', range)), ['-document_date', '-created_at', '-id'], count)
    const old = await take<TransactionRow>(orgId, 'transactions',
      both(where, { document_date: { eq: null } }, ...msBounds('created_at', range)), ['-created_at', '-id'], count)
    return newestFirst([...dated, ...old], paymentDateOf).slice(0, count)
  }

  /** The invoices as answered: what a row from before 2.0 does not say is read from its payments and its stream. */
  async function present(orgId: string, rows: InvoiceRow[]): Promise<InvoiceDto[]> {
    const derived = new Map<string, Derived>()
    const unpaidDay = rows.filter((r) => r.status === 'paid' && !dayOf(r.paid_date, r.paid_at)).map((r) => r.id)
    if (unpaidDay.length) {
      // the payment that settled it is the last one recorded
      const entries = await take<TransactionRow>(orgId, 'transactions', both({ invoice_id: { in: unpaidDay } }, { kind: { eq: 'payment' } }), ['-created_at', '-id'], Number.MAX_SAFE_INTEGER)
      for (const t of entries) if (!derived.has(t.invoice_id)) derived.set(t.invoice_id, { paid_date: paymentDateOf(t) })
    }
    for (const r of rows) {
      if (r.status !== 'void' || sourceOf(r) !== 'local' || dayOf(r.void_date, r.voided_at)) continue
      const event = (await scoped(orgId).events(r.id, 0)).find((e) => e.type === 'InvoiceVoided')
      const payload = event?.payload as { reason?: string; at?: number } | undefined
      if (payload) derived.set(r.id, { void_date: dayOf(null, payload.at), void_reason: payload.reason || null })
    }
    return rows.map((r) => toInvoice(r, derived.get(r.id)))
  }

  async function listInvoices(orgId: string, opts: ListInvoicesOptions = {}): Promise<InvoiceDto[]> {
    const where = filterOf(opts)
    const refunds = opts.refund_status?.length ? await refundFilter(orgId, opts.refund_status) : undefined
    const rows = await invoiceRows(orgId, refunds ? both(where, refunds) : where, checkRange(opts), opts.limit ?? 50, opts.offset ?? 0)
    return present(orgId, rows)
  }

  /**
   * The `where` of a `refund_status` filter (2.1). `none` is a column (no succeeded refund). `refunded` and
   * `partially_refunded` compare two sums the read model cannot compare, so the invoices with a refund are read (few: only
   * those ever refunded), decided here as `refundStatusOf` decides, and named by id.
   */
  async function refundFilter(orgId: string, wanted: InvoiceRefundStatus[]): Promise<Record<string, unknown>> {
    const or: Array<Record<string, unknown>> = []
    if (wanted.includes('none')) or.push({ refunded_cents: { eq: null } }, { refunded_cents: { lte: 0 } })
    const some: InvoiceRefundStatus[] = wanted.filter((w) => w !== 'none')
    if (some.length) {
      const refunded = await take<InvoiceRow>(orgId, 'invoices', { refunded_cents: { gt: 0 } }, ['id'], Number.MAX_SAFE_INTEGER)
      const ids = refunded.filter((r) => some.includes(refundStatusOf(r))).map((r) => r.id)
      or.push(ids.length ? { id: { in: ids } } : { id: { eq: '' } })
    }
    return { or }
  }

  async function paymentsOf(orgId: string, invoice: InvoiceRow): Promise<InvoicePayment[]> {
    const rows = await transactionRows(orgId, both({ invoice_id: { eq: invoice.id } }, { kind: { eq: 'payment' } }), {}, Number.MAX_SAFE_INTEGER)
    const refunds = refundsOf(invoice)
    return rows.reverse().map((t) => {
      const payment_id = t.payment_id || t.id
      const key = (e: InvoiceRefundEntry) => ({ id: e.refund_id, created_at: e.created_at, document_date: e.document_date })
      const own = refunds.filter((e) => e.payment_id === payment_id).sort((a, b) => compareDocumentOrder(key(a), key(b)))
      return {
      payment_id: t.payment_id || t.id,
      amount_cents: t.amount_cents,
      currency: t.currency,
      method: t.method === '' ? null : t.method,
      reference: t.reference === '' ? null : t.reference,
      document_date: paymentDateOf(t),
      created_at: t.created_at,
      refunded_cents: succeededOf(own),
      refunds: own.map(({ payment_id: _p, movements: _m, ...r }): InvoiceRefund => ({ ...r, document_date: parseDocumentDate(r.document_date) })),
      }
    })
  }

  /** One invoice; `payments: true` adds its payment entries (what `GET /invoices/:ref` answers). */
  async function getInvoice(orgId: string, ref: string, o: { payments?: boolean } = {}): Promise<InvoiceDto | null> {
    const row = await rowByRef(orgId, ref)
    if (!row) return null
    // every read of one invoice, and every write (each ends here), puts back a refund's ledger row a crash left out
    if (refundsOf(row).length) await repairRefundLedger(orgId, row, serviceAudit('invoice-service', { org_id: orgId }))
    const [invoice] = (await present(orgId, [row])) as [InvoiceDto]
    return o.payments ? { ...invoice, payments: await paymentsOf(orgId, row) } : invoice
  }

  async function createInvoice(orgId: string, input: CreateInvoiceInput & { customer_name: string }, audit: Audit): Promise<InvoiceDto> {
    const { invoices } = scoped(orgId)
    const { lines, subtotal_cents } = priceLines(input.lines)
    const id = InvoiceEvents.newId()
    const now = Date.now()
    const external_number = checkExternalNumber(input.external_number)
    const metadata = JSON.stringify(checkMetadata(input.metadata ?? {})) // before the claim: a refused write leaves none
    const ext = external_number ? await claimExternalNumber(orgId, external_number, id, 0, audit) : undefined
    try {
    await invoices.emit(id, 0, 'InvoiceDrafted', {
      customer_id: input.customer_id,
      customer_name: input.customer_name,
      currency: input.currency,
      lines: JSON.stringify(lines),
      subtotal_cents,
      total_cents: subtotal_cents, // no tax in v1
      short_id: generateShortId(),
      source: 'local',
      metadata,
      external_number,
      at: now,
    }, audit)
    } catch (e) {
      if (ext) await releaseExternal(orgId, external_number, id, ext.claim_id, audit)
      throw e
    }
    return (await getInvoice(orgId, id))!
  }

  async function updateInvoice(orgId: string, ref: string, patch: UpdateInvoiceInput & { customer_name?: string }, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    refuseMirror(row, 'editing')
    const { invoices } = scoped(orgId)
    if (row.status !== 'draft') throw new StoreError(409, 'not_draft', `Only draft invoices can be edited (this one is ${row.status})`)
    const priced = patch.lines ? priceLines(patch.lines) : { lines: parseLines(row.lines), subtotal_cents: row.subtotal_cents }
    const external_number = patch.external_number === undefined ? (row.external_number ?? '') : checkExternalNumber(patch.external_number ?? undefined)
    const metadata = patch.metadata !== undefined ? JSON.stringify(checkMetadata(patch.metadata)) : (row.metadata ?? '{}')
    const changed = external_number !== (row.external_number ?? '')
    const ext = external_number && changed ? await claimExternalNumber(orgId, external_number, row.id, expected, audit) : undefined
    try {
    await invoices.emit(row.id, expected, 'InvoiceUpdated', {
      customer_id: patch.customer_id ?? row.customer_id,
      customer_name: patch.customer_name ?? row.customer_name,
      lines: JSON.stringify(priced.lines),
      subtotal_cents: priced.subtotal_cents,
      total_cents: priced.subtotal_cents,
      metadata,
      external_number,
      ...(changed ? { previous_external_number: row.external_number ?? '' } : {}),
      at: Date.now(),
    }, audit)
    } catch (e) {
      if (ext) await releaseExternal(orgId, external_number, row.id, ext.claim_id, audit)
      return throwIfConflict(e)
    }
    return (await getInvoice(orgId, row.id))!
  }

  // ── numbers: gap-free and race-free ───────────────────────────────────────
  //
  // The number of a finalized invoice is a counter of a series key (`''` without a series, `BSF:2026` with one). The next
  // counter is read from what has been finalized (the invoices are the truth, so nothing a failed or crashed call leaves
  // behind can open a gap), and two finalizes that pick the same counter are told apart by a claim: a stream of its own,
  // written at expected version, which only one writer wins. The loser looks again. A claim is given back when the finalize
  // that took it fails; one left behind by a crash expires after CLAIM_LEASE_MS and then no one is waiting for it.

  const CLAIM_LEASE_MS = options.claim_lease_ms ?? 10_000
  /** A claim, or its confirmation: whoever wrote the last one of these holds the stream. */
  const isClaim = (type: string | undefined) => type === 'NumberClaimed' || type === 'NumberConfirmed' || type === 'ExternalNumberClaimed' || type === 'ExternalNumberConfirmed'
  const claimPause = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const counterStream = (key: string, n: number) => `num-${createHash('sha256').update(`${key}\u0000${n}`).digest('hex').slice(0, 40)}`
  const externalStream = (ext: string) => `ext-${createHash('sha256').update(ext).digest('hex').slice(0, 40)}`
  const SETTINGS = 'numbering-settings'

  async function lastEvent(orgId: string, stream: string): Promise<{ version: number; last: { type: string; payload: Record<string, any> } | null }> {
    const { version, events } = scoped(orgId)
    const v = await version(stream)
    if (v === 0) return { version: 0, last: null }
    const [e] = await events(stream, v - 1)
    return { version: v, last: e ? { type: e.type, payload: e.payload as Record<string, any> } : null }
  }

  type Settings = { prefix: string; digits: number; yearly: boolean; next: number; next_key: string; at: number }
  async function settingsOf(orgId: string): Promise<Settings | null> {
    const { last } = await lastEvent(orgId, SETTINGS)
    return last?.type === 'NumberingConfigured' ? (last.payload as Settings) : null
  }

  /** The calendar year of a document date: its first four digits. */
  const yearOf = (day: DocumentDate) => day.slice(0, 4)
  /** The series key of an invoice dated `day`: '' without a series; the prefix, and the year when it restarts yearly. */
  const keyOf = (s: Settings | null, day: DocumentDate) => (s ? `${s.prefix}:${s.yearly ? yearOf(day) : ''}` : '')
  const textOf = (s: Settings | null, day: DocumentDate, n: number) => (s ? `${s.prefix}${yearOf(day)}${String(n).padStart(s.digits, '0')}` : String(n))

  /** The invoices numbered under a series key. A void one keeps its number, so it counts. */
  const numbered = (key: string) => [{ number: { gt: 0 } }, key === '' ? { or: [{ series_key: { eq: '' } }, { series_key: { eq: null } }] } : { series_key: { eq: key } }]

  /** The latest dated of the invoices numbered under a series key, or null while there is none. */
  async function latestDated(orgId: string, key: string): Promise<{ row: InvoiceRow; document_date: DocumentDate } | null> {
    const rows = [
      ...(await take<InvoiceRow>(orgId, 'invoices', both(...numbered(key), { document_date: { ne: null } }), ['-document_date', '-number'], 1)),
      ...(await take<InvoiceRow>(orgId, 'invoices', both(...numbered(key), { document_date: { eq: null } }, { issued_at: { gt: 0 } }), ['-issued_at', '-number'], 1)),
    ]
    return rows
      .map((row) => ({ row, document_date: documentDateOf(row)! }))
      .sort((a, b) => compareDocumentDate(b.document_date, a.document_date))[0] ?? null
  }

  /** Numbers and document dates rise together: nothing is numbered before the latest numbered invoice of its series. */
  async function checkDateInSeries(orgId: string, key: string, document_date: DocumentDate): Promise<void> {
    const latest = await latestDated(orgId, key)
    if (!latest || compareDocumentDate(document_date, latest.document_date) >= 0) return
    const number_text = latest.row.number_text || String(latest.row.number)
    throw new StoreError(
      409,
      'date_before_series',
      `Invoice ${number_text} is already numbered and dated ${latest.document_date}: an invoice of the same series cannot be dated ${document_date}`,
      { latest_invoice_id: latest.row.id, latest_number_text: number_text, latest_document_date: latest.document_date },
    )
  }

  /** The highest counter finalized under a series key (0 when none). */
  async function highest(orgId: string, key: string): Promise<number> {
    const { q } = scoped(orgId)
    const res = await q.query<InvoiceRow>('invoices', { where: both(...numbered(key)) as never, sort: ['-number'], limit: 1 })
    return res.rows[0]?.number ?? 0
  }

  /** The counter the next invoice finalized under `key` would get. */
  async function counterFor(orgId: string, s: Settings | null, key: string): Promise<number> {
    const floor = s && s.next_key === key ? s.next : 1
    return Math.max((await highest(orgId, key)) + 1, floor)
  }

  async function getNumbering(orgId: string): Promise<Numbering | null> {
    const s = await settingsOf(orgId)
    if (!s) return null
    const today = todayUtc()
    const next = await counterFor(orgId, s, keyOf(s, today))
    return { prefix: s.prefix, digits: s.digits, yearly: s.yearly, next, next_text: textOf(s, today, next), updated_at: s.at }
  }

  /**
   * Set the series. The shape is the e-Fatura one: a prefix of 3 uppercase letters or digits, then the year of the document date, then a
   * counter zero-padded to `digits`. It never renumbers anything finalized; it only decides the numbers still to come, and
   * the counter can only go forward (`next` at or below what the series already issued is `409 next_behind`).
   */
  async function setNumbering(orgId: string, input: NumberingInput, audit: Audit): Promise<Numbering> {
    if (!/^[A-Z0-9]{3}$/.test(input.prefix)) throw new StoreError(400, 'bad_numbering', 'prefix is 3 uppercase letters or digits')
    if (!Number.isInteger(input.digits) || input.digits < 1 || input.digits > 12) throw new StoreError(400, 'bad_numbering', 'digits is a whole number from 1 to 12')
    if (typeof input.yearly !== 'boolean') throw new StoreError(400, 'bad_numbering', 'yearly is true or false')
    if (input.next !== undefined && (!Number.isInteger(input.next) || input.next < 1 || input.next >= 10 ** input.digits)) {
      throw new StoreError(400, 'bad_numbering', `next is a whole number from 1 to ${10 ** input.digits - 1} for ${input.digits} digits`)
    }
    const current = await settingsOf(orgId)
    const { numbering } = scoped(orgId)
    const now = Date.now()
    const candidate: Settings = { prefix: input.prefix, digits: input.digits, yearly: input.yearly, next: 1, next_key: '', at: now }
    // `year`: which year's series `next` applies to (a yearly series has one counter per year). Default: this one, UTC.
    if (input.year !== undefined && (!input.yearly || !Number.isInteger(input.year) || input.year < 1 || input.year > 9999)) {
      throw new StoreError(400, 'bad_numbering', 'year is a whole number from 1 to 9999, for a yearly series')
    }
    const key = keyOf(candidate, input.year === undefined ? todayUtc() : parseDocumentDate(`${String(input.year).padStart(4, '0')}-01-01`))
    const issued = await highest(orgId, key)
    if (input.next !== undefined && input.next <= issued) {
      throw new StoreError(409, 'next_behind', `The series ${key} has already issued ${issued}: next must be above it`)
    }
    // Omitted: the series continues where it is, a starting point set earlier and not yet reached included.
    const next = input.next ?? (await counterFor(orgId, current, key))
    for (let attempt = 0; attempt < 5; attempt++) {
      const { version } = await lastEvent(orgId, SETTINGS)
      try {
        await numbering.emit(SETTINGS, version, 'NumberingConfigured', { prefix: input.prefix, digits: input.digits, yearly: input.yearly, next, next_key: key, at: now }, audit)
        return (await getNumbering(orgId))!
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    throw new StoreError(409, 'conflict', 'The numbering changed concurrently — retry')
  }

  /** Back to plain 1, 2, 3 for what is finalized from now on. Nothing finalized changes. */
  async function clearNumbering(orgId: string, audit: Audit): Promise<void> {
    const { numbering } = scoped(orgId)
    const { version, last } = await lastEvent(orgId, SETTINGS)
    if (last?.type !== 'NumberingConfigured') return
    await numbering.emit(SETTINGS, version, 'NumberingCleared', { at: Date.now() }, audit).catch(throwIfConflict)
  }

  /** Take the next counter of a series for one invoice. The caller gives it back with `releaseNumber` if its finalize fails. */
  async function claimNumber(orgId: string, s: Settings | null, key: string, invoice_id: string, audit: Audit): Promise<{ n: number; version: number; claim_id: string }> {
    const { numbering, q } = scoped(orgId)
    const claim_id = randomUUID()
    const until = Date.now() + CLAIM_LEASE_MS + 2_000
    while (Date.now() < until) {
      const n = await counterFor(orgId, s, key)
      if (s && n >= 10 ** s.digits) throw new StoreError(409, 'series_exhausted', `The series ${key} has used all its ${s.digits}-digit numbers`)
      const stream = counterStream(key, n)
      const { version, last } = await lastEvent(orgId, stream)
      // another writer's claim: another invoice's, or a concurrent write of this one (a claim from before 2.0 has no id: its invoice's)
      if (isClaim(last?.type) && (last!.payload['invoice_id'] !== invoice_id || last!.payload['claim_id'] !== undefined)) {
        const holder = (await q.query<InvoiceRow>('invoices', { where: { id: { eq: String(last.payload['invoice_id']) } }, limit: 1 })).rows[0]
        const finalized = !!holder && holder.status !== 'draft'
        // it finalized with this very number: the counter moves on at the next look
        if (finalized && holder.number === n && (holder.series_key ?? '') === key) { await claimPause(5); continue }
        // it finalized with another number: this claim is dead. Otherwise a claim still in flight is waited for.
        if (!finalized && Date.now() - Number(last.payload['at'] ?? 0) < CLAIM_LEASE_MS) { await claimPause(15); continue }
        // a claim nobody finished and nobody holds any more: taken over
      }
      try {
        await numbering.emit(stream, version, 'NumberClaimed', { invoice_id, series_key: key, number: n, claim_id, at: Date.now() }, audit)
        return { n, version: version + 1, claim_id }
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    throw new StoreError(409, 'conflict', 'Another finalize is taking the next number right now — retry')
  }

  async function releaseNumber(orgId: string, key: string, n: number, invoice_id: string, claim_id: string, audit: Audit): Promise<void> {
    try {
      const { numbering } = scoped(orgId)
      const stream = counterStream(key, n)
      const { version, last } = await lastEvent(orgId, stream)
      if (isClaim(last?.type) && last!.payload['invoice_id'] === invoice_id && last!.payload['claim_id'] === claim_id) {
        await numbering.emit(stream, version, 'NumberReleased', { invoice_id, at: Date.now() }, audit)
      }
    } catch { /* a claim left behind expires on its own */ }
  }

  /**
   * The fence. A claim holds for CLAIM_LEASE_MS, and a write that has waited, or been slow, can outlive it: another writer
   * then takes the claim over. So right before the write a claim is for, the claim is confirmed by appending to its stream at
   * the version the claim left it at. If anyone has written to the stream since, that append is refused, the claim was
   * lost, and the write does not happen (`409 claim_lost`; the caller gives back what it still holds). A confirmed claim
   * is a fresh lease, so a takeover cannot slip in between the confirmation and the write.
   */
  async function confirm(orgId: string, stream: string, version: number, type: 'NumberConfirmed' | 'ExternalNumberConfirmed', payload: Record<string, unknown>, audit: Audit): Promise<void> {
    try {
      await scoped(orgId).numbering.emit(stream, version, type as never, payload as never, audit)
    } catch (e) {
      if (e instanceof FoldBaseError && e.status === 409) throw new StoreError(409, 'claim_lost', 'The number was taken over by another write while this one was working — retry')
      throw e
    }
  }
  const confirmNumber = (orgId: string, key: string, c: { n: number; version: number; claim_id: string }, invoice_id: string, audit: Audit) =>
    confirm(orgId, counterStream(key, c.n), c.version, 'NumberConfirmed', { invoice_id, series_key: key, number: c.n, claim_id: c.claim_id, at: Date.now() }, audit)
  const confirmExternal = (orgId: string, external_number: string, c: { version: number; invoice_version: number; claim_id: string }, invoice_id: string, audit: Audit) =>
    confirm(orgId, externalStream(external_number), c.version, 'ExternalNumberConfirmed', { external_number, invoice_id, invoice_version: c.invoice_version, claim_id: c.claim_id, at: Date.now() }, audit)

  async function releaseExternal(orgId: string, external_number: string, invoice_id: string, claim_id: string, audit: Audit): Promise<void> {
    try {
      const stream = externalStream(external_number)
      const { version, last } = await lastEvent(orgId, stream)
      if (isClaim(last?.type) && last!.payload['invoice_id'] === invoice_id && last!.payload['claim_id'] === claim_id) {
        await scoped(orgId).numbering.emit(stream, version, 'ExternalNumberReleased', { external_number, invoice_id, at: Date.now() }, audit)
      }
    } catch { /* a claim left behind expires on its own */ }
  }

  const checkExternalNumber = (v: string | undefined): string => {
    if (v === undefined || v === '') return ''
    if (v.length > 64) throw new StoreError(400, 'bad_external_number', 'external_number is at most 64 characters')
    if (v !== v.trim()) throw new StoreError(400, 'bad_external_number', 'external_number has no leading or trailing spaces')
    return v
  }

  /**
   * An external number is unique in an organization among the invoices that hold one, void ones included: it is moved by
   * clearing it first. Written like a counter claim: the stream of the number decides between two writers. A claim whose
   * invoice really holds the number is a refusal. One that does not (yet) is in flight while that invoice's stream is
   * still at the version the claiming write emits at (`invoice_version`; 0 for an invoice not drafted yet): it is waited
   * for, and taken over once it is no longer fresh. Once the stream has moved, that write has happened or can no longer
   * happen, so the invoice is the truth. Invoices are also asked directly, for holders from before 2.0, when a void
   * invoice let its number go to another one.
   */
  const taken = (external_number: string) => new StoreError(409, 'external_number_taken', `Another invoice already has the number ${external_number}`)

  /** `moving_from`: a void invoice that holds the number and is giving it up in the same operation. */
  async function claimExternalNumber(orgId: string, external_number: string, invoice_id: string, invoice_version: number, audit: Audit, moving_from?: string): Promise<{ version: number; invoice_version: number; claim_id: string }> {
    const { numbering, q, version: versionOf } = scoped(orgId)
    const claim_id = randomUUID()
    const stream = externalStream(external_number)
    const until = Date.now() + CLAIM_LEASE_MS + 2_000
    while (Date.now() < until) {
      const { version, last } = await lastEvent(orgId, stream)
      if (isClaim(last?.type)) {
        const holder_id = String(last.payload['invoice_id'])
        const claimed_at = last.payload['invoice_version'] as number | undefined
        // a claim of this invoice made before 2.0 has no id and is read as this writer's own; one with an id is another write of it
        const own = holder_id === invoice_id && last!.payload['claim_id'] === undefined
        const same_invoice = holder_id === invoice_id
        if (own) {
          // a later write of this same invoice has the claim: this one is behind and its emit would be refused anyway
          if (claimed_at !== undefined && claimed_at > invoice_version) throw new StoreError(409, 'conflict', 'Invoice changed concurrently — retry')
        } else {
          // the version first, then the row, as loadForWrite does
          const holder_version = await versionOf(holder_id)
          const holder = (await q.query<InvoiceRow>('invoices', { where: { id: { eq: holder_id } }, limit: 1 })).rows[0]
          if (holder && holder.external_number === external_number && holder.id !== moving_from) {
            if (same_invoice) throw new StoreError(409, 'conflict', 'Invoice changed concurrently — retry')
            throw taken(external_number)
          }
          // a claim written before 1.2.1 says no version: it is in flight only while its invoice is not there
          const in_flight = claimed_at === undefined ? !holder : holder_version <= claimed_at
          if (in_flight && Date.now() - Number(last.payload['at'] ?? 0) < CLAIM_LEASE_MS) { await claimPause(15); continue }
        }
      }
      const others = await q.query<InvoiceRow>('invoices', { where: both({ external_number: { eq: external_number } }, { id: { ne: invoice_id } }, ...(moving_from ? [{ id: { ne: moving_from } }] : [])) as never, limit: 1 })
      if (others.rows[0]) throw taken(external_number)
      try {
        await numbering.emit(stream, version, 'ExternalNumberClaimed', { external_number, invoice_id, invoice_version, claim_id, at: Date.now() }, audit)
        return { version: version + 1, invoice_version, claim_id }
      } catch (e) {
        if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      }
    }
    throw new StoreError(409, 'conflict', `The number ${external_number} is being claimed by another write — retry`)
  }

  /** What may have its external number written once issued: not a draft (that is an update), not a Stripe mirror. */
  function checkExternalTarget(row: InvoiceRow, what: string): void {
    // a hand-entered (`manual`) document takes it; a Stripe invoice's numbers are Stripe's
    if (sourceOf(row) === 'stripe') refuseMirror(row, what)
    if (row.status === 'draft') throw new StoreError(409, 'use_update', 'This is a draft: set external_number by updating it, or when finalizing')
  }

  /**
   * The number another system gave an invoice already issued (the e-Arşiv / GİB portal's): set, or changed, on a
   * finalized, paid or void one. This is fiscal identity, so it has its own route and permission; editing an issued
   * invoice stays closed. `number`, `number_text` and the series are not touched. The event carries what it was.
   */
  async function setExternalNumber(orgId: string, ref: string, value: string, audit: Audit, opts: { from_invoice_id?: string } = {}): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    checkExternalTarget(row, 'setting an external number')
    const external_number = checkExternalNumber(value)
    if (!external_number) throw new StoreError(400, 'bad_external_number', 'external_number is required')
    const previous = row.external_number ?? ''
    if (previous === external_number && !opts.from_invoice_id) return (await getInvoice(orgId, row.id))!
    const { invoices } = scoped(orgId)

    // A move: the number leaves a void invoice and arrives here under one claim, so nobody can take it in between.
    let source: { row: InvoiceRow; expected: number } | undefined
    if (opts.from_invoice_id) {
      source = await loadForWrite(orgId, opts.from_invoice_id)
      if (source.row.id === row.id) throw new StoreError(400, 'bad_move', 'from_invoice_id is another invoice')
      if (previous === external_number) return (await getInvoice(orgId, row.id))! // already moved: a retry changes nothing
      checkExternalTarget(source.row, 'moving an external number')
      if (source.row.status !== 'void') throw new StoreError(409, 'from_not_void', 'A number is moved from a void invoice: void the invoice first, or clear its number')
      if ((source.row.external_number ?? '') !== external_number) throw new StoreError(409, 'from_number_mismatch', `The invoice ${opts.from_invoice_id} does not hold the number ${external_number}`)
    }

    const claim = await claimExternalNumber(orgId, external_number, row.id, expected, audit, source?.row.id)
    try {
      await confirmExternal(orgId, external_number, claim, row.id, audit)
      if (source) {
        await invoices.emit(source.row.id, source.expected, 'InvoiceExternalNumberCleared', { previous: external_number, moved_to: row.id, at: Date.now() }, audit).catch(throwIfConflict)
        try {
          await invoices.emit(row.id, expected, 'InvoiceExternalNumberSet', { external_number, previous, moved_from: source.row.id, at: Date.now() }, audit)
        } catch (e) {
          // the number left the void invoice and did not arrive: give it back there
          await invoices.emit(source.row.id, source.expected + 1, 'InvoiceExternalNumberSet', { external_number, previous: '', at: Date.now() }, audit).catch(() => undefined)
          throw e
        }
      } else {
        await invoices.emit(row.id, expected, 'InvoiceExternalNumberSet', { external_number, previous, at: Date.now() }, audit)
      }
    } catch (e) {
      await releaseExternal(orgId, external_number, row.id, claim.claim_id, audit)
      return throwIfConflict(e)
    }
    return (await getInvoice(orgId, row.id))!
  }

  /** Take the external number off an issued invoice, which frees it for another. Nothing to clear writes nothing. */
  async function clearExternalNumber(orgId: string, ref: string, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    checkExternalTarget(row, 'clearing an external number')
    const previous = row.external_number ?? ''
    if (previous) await scoped(orgId).invoices.emit(row.id, expected, 'InvoiceExternalNumberCleared', { previous, at: Date.now() }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  /**
   * Issue a draft, dated `document_date` (today, UTC, when not given). It takes the next counter of the organization's
   * series (`BSF2026000000149`), or the next plain counter (1, 2, 3), always: an external number is kept beside it.
   * A date before the series' latest numbered invoice is refused.
   */
  async function finalizeInvoice(orgId: string, ref: string, input: FinalizeInvoiceInput, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    refuseMirror(row, 'finalizing')
    const { invoices } = scoped(orgId)
    if (row.status !== 'draft') throw new StoreError(409, 'not_draft', `Only draft invoices can be finalized (this one is ${row.status})`)
    const lines = parseLines(row.lines)
    if (!lines.length) throw new StoreError(400, 'no_lines', 'Cannot finalize an invoice with no lines')
    const given = checkExternalNumber(input.external_number)
    const had = row.external_number ?? ''
    if (given && had && given !== had) throw new StoreError(409, 'external_number_set', `This draft already has the external number ${had}: change it by updating the draft`)
    const external_number = given || had
    const document_date = resolveDocumentDate(input.document_date)
    const due_date = input.due_date === undefined ? undefined : parseDocumentDate(input.due_date)
    if (due_date && compareDocumentDate(due_date, document_date) < 0) {
      throw new StoreError(400, 'due_before_document_date', `due_date ${due_date} is before the document_date ${document_date}`)
    }
    const s = await settingsOf(orgId)
    const series_key = keyOf(s, document_date)
    // asked before anything is claimed, so a refusal leaves nothing behind
    await checkDateInSeries(orgId, series_key, document_date)
    let ext: { version: number; invoice_version: number; claim_id: string } | undefined
    let num: { n: number; version: number; claim_id: string } | undefined
    try {
      if (external_number && external_number !== had) ext = await claimExternalNumber(orgId, external_number, row.id, expected, audit)
      num = await claimNumber(orgId, s, series_key, row.id, audit)
      // and again with the number held: every lower one is finalized by now, so a finalize racing this one is seen
      await checkDateInSeries(orgId, series_key, document_date)
      // the fence: both claims are still ours, or this write does not happen
      if (ext) await confirmExternal(orgId, external_number, ext, row.id, audit)
      await confirmNumber(orgId, series_key, num, row.id, audit)
      await invoices.emit(row.id, expected, 'InvoiceFinalized', {
        number: num.n,
        number_text: textOf(s, document_date, num.n),
        series_key,
        external_number,
        lines: JSON.stringify(lines), // the snapshot, in snake_case whichever release wrote the draft
        subtotal_cents: row.subtotal_cents,
        total_cents: row.total_cents,
        document_date,
        ...(due_date ? { due_date } : {}),
        at: Date.now(),
      }, audit)
    } catch (e) {
      // not finalized: both numbers go back (what is still ours), so the series has no hole and the number is free
      if (num) await releaseNumber(orgId, series_key, num.n, row.id, num.claim_id, audit)
      if (ext) await releaseExternal(orgId, external_number, row.id, ext.claim_id, audit)
      return throwIfConflict(e)
    }
    return (await getInvoice(orgId, row.id))!
  }

  async function recordPayment(orgId: string, ref: string, input: RecordPaymentInput, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    const { invoices, transactions, q } = scoped(orgId)
    const mirrored = sourceOf(row) !== 'local'
    // A person's hand-entered payment on a Stripe mirror would be a second source of truth: the payment link
    // (a `payment_id`) is how a Stripe payment reaches its mirror.
    if (sourceOf(row) === 'stripe' && !input.payment_id) refuseMirror(row, 'recording a payment without a payment_id')
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) {
      throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    }
    const document_date = resolveDocumentDate(input.document_date)
    // A payment is not dated before its invoice. A mirror is the provider's facts, whatever order they came in.
    const invoice_date = documentDateOf(row)
    if (!mirrored && invoice_date && compareDocumentDate(document_date, invoice_date) < 0) {
      throw new StoreError(400, 'date_before_invoice', `The payment's document_date ${document_date} is before the invoice's ${invoice_date}`)
    }

    if (input.payment_id) {
      // The same payment_id twice changes nothing. The transaction of a payment_id has an id made from it, so two racing
      // calls cannot both write one; and if a call died between its two writes the retry finishes the job.
      // a refund's entry names its payment too (2.1): only the payment's own entry is the payment
      const known = await q.query<TransactionRow>('transactions', { where: both({ payment_id: { eq: input.payment_id } }, { kind: { eq: 'payment' } }) as never, limit: 1 })
      const found = known.rows[0]
      if (found && found.invoice_id !== row.id) {
        throw new StoreError(409, 'payment_id_taken', 'That payment_id is recorded on another invoice')
      }
      if (found) return (await healPayment(orgId, row.id, input, found, audit))!
    } else if (input.reference) {
      // Older callers: a payment already recorded under this reference is a no-op, so a retry can't double-apply it.
      const dup = await q.query<TransactionRow>('transactions', { where: { invoice_id: { eq: row.id }, reference: { eq: input.reference }, kind: { eq: 'payment' } }, limit: 1 })
      if (dup.rows[0]) return (await getInvoice(orgId, row.id))!
    }

    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'Finalize the invoice before recording a payment')
    if (row.status === 'void') throw new StoreError(409, 'voided', 'Cannot pay a voided invoice')
    // A mirror takes the payment the provider says it took (it may differ from the total: credit, rounding), and is
    // `paid` already when the provider said so, before its payment is linked.
    if (!mirrored) {
      const balance_cents = row.total_cents - row.amount_paid_cents
      if (balance_cents <= 0) throw new StoreError(409, 'already_paid', 'Invoice is already fully paid')
      if (input.amount_cents > balance_cents) {
        throw new StoreError(409, 'overpayment', `Payment exceeds the remaining balance (${balance_cents} cents)`)
      }
    }
    const amount_paid_cents = row.amount_paid_cents + input.amount_cents
    const status = (amount_paid_cents >= row.total_cents || (mirrored && row.status === 'paid') ? 'paid' : 'finalized') as 'paid' | 'finalized'
    // The settling payment gives the paid date. A mirror the provider already calls paid keeps the provider's.
    const paid_date = status === 'paid' ? (mirrored && row.status === 'paid' ? dayOf(row.paid_date, row.paid_at) : null) ?? document_date : undefined
    const now = Date.now()
    const txn = {
      invoice_id: row.id,
      invoice_number: row.number,
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      kind: 'payment' as const,
      amount_cents: input.amount_cents,
      currency: row.currency,
      method: input.method ?? '',
      reference: input.reference ?? '',
      ...(input.payment_id ? { payment_id: input.payment_id } : {}),
      document_date,
      at: now,
    }
    const paymentEvent = {
      amount_cents: input.amount_cents,
      amount_paid_cents,
      status,
      method: input.method ?? '',
      reference: input.reference ?? '',
      ...(input.payment_id ? { payment_id: input.payment_id } : {}),
      document_date,
      ...(paid_date ? { paid_date } : {}),
      at: now,
    }
    if (input.payment_id) {
      // The ledger first, under an id made from the payment_id: if the invoice write below conflicts or dies, the retry
      // finds this entry and finishes the job (healPayment) instead of counting the payment twice.
      await transactions.emit(paymentTxnId(input.payment_id), 0, 'TransactionRecorded', txn, audit).catch((e) => {
        if (e instanceof FoldBaseError && e.status === 409) return // a racer wrote it first: its call finishes the job
        throw e
      })
      await invoices.emit(row.id, expected, 'PaymentRecorded', paymentEvent, audit).catch(throwIfConflict)
    } else {
      // 1) Update the invoice's cached balance/status (fast reads). OCC at `expected`:
      //    a concurrent payment that committed first advances the head → this 409s.
      await invoices.emit(row.id, expected, 'PaymentRecorded', paymentEvent, audit).catch(throwIfConflict)
      // 2) Record the movement in the transaction ledger (its own stream/row).
      await transactions.emit(TransactionEvents.newId(), 0, 'TransactionRecorded', txn, audit)
    }
    return (await getInvoice(orgId, row.id))!
  }

  /**
   * A payment_id that is already in the ledger. Normally the invoice already counts it and nothing is written; if the
   * first call died after the ledger write and before the invoice write, the invoice is behind its ledger and this
   * writes the missing payment event.
   */
  async function healPayment(orgId: string, id: string, input: RecordPaymentInput, entry: TransactionRow, audit: Audit): Promise<InvoiceDto | null> {
    const { invoices, q } = scoped(orgId)
    const { row, expected } = await loadForWrite(orgId, id)
    const all = await take<TransactionRow>(orgId, 'transactions', both({ invoice_id: { eq: row.id } }, { kind: { eq: 'payment' } }), ['-created_at', '-id'], Number.MAX_SAFE_INTEGER)
    const ledger = all.reduce((n, t) => n + t.amount_cents, 0)
    if (row.amount_paid_cents < ledger) {
      const amount_paid_cents = ledger
      const status = (amount_paid_cents >= row.total_cents || row.status === 'paid' ? 'paid' : 'finalized') as 'paid' | 'finalized'
      await invoices.emit(row.id, expected, 'PaymentRecorded', {
        amount_cents: ledger - row.amount_paid_cents, amount_paid_cents, status,
        method: input.method ?? '', reference: input.reference ?? '', payment_id: input.payment_id as string,
        // the day the ledger entry says, not the retry's
        document_date: paymentDateOf(entry),
        ...(status === 'paid' ? { paid_date: dayOf(row.paid_date, row.paid_at) ?? paymentDateOf(entry) } : {}),
        at: Date.now(),
      }, audit).catch(throwIfConflict)
    }
    return getInvoice(orgId, row.id)
  }

  function toTransaction(r: TransactionRow): TransactionDto {
    return {
      id: r.id,
      invoice_id: r.invoice_id,
      invoice_number: r.invoice_number,
      customer_id: r.customer_id,
      customer_name: r.customer_name === '' ? null : r.customer_name,
      kind: r.kind,
      amount_cents: r.amount_cents,
      currency: r.currency,
      method: r.method === '' ? null : r.method,
      reference: r.reference === '' ? null : r.reference,
      payment_id: r.payment_id || null,
      refund_id: r.refund_id || null,
      document_date: paymentDateOf(r),
      created_at: r.created_at,
    }
  }

  /**
   * The money that moved: payments and, since 2.1, refund movements (`refund` when a refund succeeds, amount negative;
   * `refund_reversal` when a succeeded refund fails or is canceled, amount positive). Rows are never changed, so what a
   * reader saw stays true and a change arrives as a new row. A pending refund moved nothing and has no row.
   */
  async function listTransactions(orgId: string, opts: DateRange & { invoice_id?: string; limit?: number; offset?: number } = {}): Promise<TransactionDto[]> {
    const where = opts.invoice_id ? { invoice_id: { eq: opts.invoice_id } } : undefined
    const limit = opts.limit ?? 100
    const offset = opts.offset ?? 0
    const rows = await transactionRows(orgId, where, checkRange(opts), offset + limit)
    return rows.slice(offset).map(toTransaction)
  }

  // ── refunds (2.1) ──────────────────────────────────────────────────────────
  //
  // A refund is a fact about one payment entry, like the payment itself. The invoice's row holds every refund it has
  // (`refunds`), and its event is written at the version the decision was read at: two refunds of one invoice, racing,
  // cannot both pass the cap, and the cap never reads a ledger that is behind. A refund id is claimed for good by the first
  // invoice that records it (its own stream, expected version 0), so two invoices never both hold it. The ledger rows follow
  // the invoice, and the next read or write of the invoice puts back any a crash left out.

  /** The payment entry a refund names: by its `payment_id`, or by its ledger id when it was recorded without one. */
  async function paymentEntry(orgId: string, invoice_id: string, payment_id: string): Promise<TransactionRow | undefined> {
    const where = both({ invoice_id: { eq: invoice_id } }, { kind: { eq: 'payment' } }, { or: [{ payment_id: { eq: payment_id } }, { id: { eq: payment_id } }] })
    return (await scoped(orgId).q.query<TransactionRow>('transactions', { where: where as never, limit: 1 })).rows[0]
  }

  /** Whether a service wrote the payment entry (stripe-service, pay): the actor of its stream's first event. */
  async function providerWrote(orgId: string, entry: TransactionRow): Promise<boolean> {
    const [first] = await scoped(orgId).events(entry.id, 0)
    return String((first as { actor?: string } | undefined)?.actor ?? '').startsWith('service:')
  }

  /** The invoice that holds a refund id, or null while none does. */
  async function refundIdHolder(orgId: string, refund_id: string): Promise<string | null> {
    const [first] = await scoped(orgId).events(refundIdStream(refund_id), 0)
    return first ? String((first.payload as { invoice_id?: unknown }).invoice_id ?? '') : null
  }

  const refundIdTaken = (refund_id: string) => new StoreError(409, 'refund_id_taken', `The refund ${refund_id} is recorded on another invoice`)

  /** Claim a refund id for an invoice: only one writer ever wins version 0. A loser that finds it held by this invoice carries on. */
  async function claimRefundId(orgId: string, refund_id: string, invoice_id: string, payment_id: string, audit: Audit): Promise<void> {
    try {
      await scoped(orgId).refundIds.emit(refundIdStream(refund_id), 0, 'RefundIdClaimed', { refund_id, invoice_id, payment_id, at: Date.now() }, audit)
    } catch (e) {
      if (!(e instanceof FoldBaseError && e.status === 409)) throw e
      if ((await refundIdHolder(orgId, refund_id)) !== invoice_id) throw refundIdTaken(refund_id)
    }
  }

  /**
   * Record a refund of the payment `payment_id` of an invoice, or a change of it: an upsert keyed by `refund_id`, the same
   * rule as pay-service's.
   *
   * - the amount never changes after the first write (`409 refund_mismatch`);
   * - `pending` never overwrites a final status (`succeeded`, `failed`, `canceled`): late news, nothing written; between
   *   final statuses the last write wins;
   * - the same body again writes nothing (an omitted `document_date` keeps the stored day);
   * - pending and succeeded refunds of one payment together never exceed it (`409 refund_exceeds_payment`).
   *
   * Who: a person (`caller: 'person'`; the route lets one through only for `manual:` refund ids) never records on a mirror
   * (`409 mirrored`) or on a payment entry a service wrote (`409 provider_managed`). `amount_paid_cents`, `balance_cents`,
   * `status` and `payment_status` are not touched; `refunded_cents` and `refund_status` say it was refunded.
   */
  async function recordRefund(orgId: string, ref: string, payment_id: string, refund_id: string, input: RecordRefundInput, audit: Audit): Promise<InvoiceDto> {
    if (!refund_id || refund_id.length > 200) throw new StoreError(400, 'bad_refund_id', 'refund_id is 1 to 200 characters')
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    if (!(REFUND_STATUSES as readonly string[]).includes(input.status)) throw new StoreError(400, 'bad_status', `status is one of ${REFUND_STATUSES.join(', ')}`)
    // a future day is refused whatever the stored state
    const given = input.document_date === undefined ? undefined : resolveDocumentDate(input.document_date)
    const { row, expected } = await loadForWrite(orgId, ref)
    const { invoices } = scoped(orgId)
    const mirrored = sourceOf(row) !== 'local'
    if (input.caller === 'person' && mirrored) refuseMirror(row, 'recording a refund by hand')

    const payment = await paymentEntry(orgId, row.id, payment_id)
    if (!payment) throw new StoreError(404, 'payment_not_found', `This invoice has no payment ${payment_id}`)
    const key = payment.payment_id || payment.id // as GET /invoices/:ref names it
    if (input.caller === 'person' && (await providerWrote(orgId, payment))) {
      throw new StoreError(409, 'provider_managed', 'This payment was recorded by a provider\'s connector: its refunds are recorded by the provider\'s connector')
    }

    const holder = await refundIdHolder(orgId, refund_id)
    if (holder !== null && holder !== row.id) throw refundIdTaken(refund_id)
    const entries = refundsOf(row)
    const current = entries.find((e) => e.refund_id === refund_id)
    if (current && current.payment_id !== key) {
      throw new StoreError(409, 'refund_id_taken', `The refund ${refund_id} is recorded on the payment ${current.payment_id}`)
    }
    if (current && current.amount_cents !== input.amount_cents) {
      throw new StoreError(409, 'refund_mismatch', `The refund ${refund_id} is recorded for ${current.amount_cents} cents: a refund's amount does not change`, { amount_cents: current.amount_cents })
    }
    const answer = async () => (await getInvoice(orgId, row.id, { payments: true }))!
    // pending never overwrites a final status: late news, nothing written
    if (current && FINAL.has(current.status) && input.status === 'pending') return answer()

    const status = input.status
    const document_date = given ?? current?.document_date ?? todayUtc()
    if (current && current.status === status && current.document_date === document_date) return answer()

    // A refund is not dated before the payment it gives back. Manual documents and mirrors are the facts of elsewhere,
    // whatever order they came in.
    const payment_date = paymentDateOf(payment)
    if (!mirrored && compareDocumentDate(parseDocumentDate(document_date), payment_date) < 0) {
      throw new StoreError(400, 'date_before_payment', `The refund's document_date ${document_date} is before the payment's ${payment_date}`)
    }
    const others = entries.filter((e) => e.refund_id !== refund_id)
    const held = others.filter((e) => e.payment_id === key && HELD.has(e.status)).reduce((n, e) => n + e.amount_cents, 0)
    if (HELD.has(status) && held + input.amount_cents > payment.amount_cents) {
      throw new StoreError(409, 'refund_exceeds_payment', `The payment ${key} is ${payment.amount_cents} cents and ${held} are refunded or pending already: ${input.amount_cents} more is too much`, { payment_amount_cents: payment.amount_cents, held_cents: held })
    }

    const now = Date.now()
    // the money movements: a refund each time it succeeds, a reversal each time a succeeded one stops being so
    const movements: InvoiceRefundMovement[] = [...(current?.movements ?? [])]
    const was = current?.status === 'succeeded'
    if (status === 'succeeded' && !was) movements.push({ kind: 'refund', document_date, recorded_at: now })
    if (status !== 'succeeded' && was) movements.push({ kind: 'refund_reversal', document_date, recorded_at: now })
    const entry: InvoiceRefundEntry = { refund_id, payment_id: key, amount_cents: input.amount_cents, status, document_date, created_at: current?.created_at ?? now, updated_at: now, movements }
    const refunds = current ? entries.map((e) => (e.refund_id === refund_id ? entry : e)) : [...entries, entry]
    const refunded_cents = refunds.filter((e) => e.status === 'succeeded').reduce((n, e) => n + e.amount_cents, 0)

    if (holder === null) await claimRefundId(orgId, refund_id, row.id, key, audit)
    await invoices.emit(row.id, expected, 'InvoicePaymentRefundRecorded', {
      refund_id,
      payment_id: key,
      amount_cents: input.amount_cents,
      status,
      ...(current ? { previous_status: current.status } : {}),
      document_date,
      refunded_cents,
      refund_status: refundStatusOf({ ...row, refunded_cents }),
      refunds: JSON.stringify(refunds),
      at: now,
    }, audit).catch(throwIfConflict)
    await repairRefundLedger(orgId, (await requireRow(orgId, row.id)), audit)
    return answer()
  }

  /**
   * The ledger rows of an invoice's refunds, made to say what the invoice says: each movement is one row, written once at
   * version 0, so a row that is there is right and one that is missing (a crash between the two writes) is written. A row
   * of that id held by another invoice is never one of these: the refund id's claim keeps one invoice per id.
   */
  async function repairRefundLedger(orgId: string, row: InvoiceRow, audit: Audit): Promise<void> {
    const wanted = refundsOf(row).flatMap((e) => (e.movements ?? []).map((m, n) => ({ e, m, id: refundTxnId(e.refund_id, n) })))
    if (!wanted.length) return
    const { transactions, q } = scoped(orgId)
    const have = await q.query<TransactionRow>('transactions', { where: both({ invoice_id: { eq: row.id } }, { kind: { in: ['refund', 'refund_reversal'] } }) as never, limit: 10_000 })
    const present = new Set(have.rows.filter((t) => t.invoice_id === row.id).map((t) => t.id))
    for (const { e, m, id } of wanted) {
      if (present.has(id)) continue
      await transactions.emit(id, 0, 'TransactionRecorded', {
        invoice_id: row.id,
        invoice_number: row.number,
        customer_id: row.customer_id,
        customer_name: row.customer_name,
        kind: m.kind,
        amount_cents: m.kind === 'refund' ? -e.amount_cents : e.amount_cents, // money going back out, or coming back
        currency: row.currency,
        method: '',
        reference: '',
        payment_id: e.payment_id,
        refund_id: e.refund_id,
        document_date: m.document_date,
        at: m.recorded_at, // when the movement was recorded, not when a repair wrote its row
      }, audit).catch((err) => {
        if (err instanceof FoldBaseError && err.status === 409) return // written meanwhile by another call
        throw err
      })
    }
  }

  async function voidInvoice(orgId: string, ref: string, input: VoidInvoiceInput, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    refuseMirror(row, 'voiding')
    const { invoices } = scoped(orgId)
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'Draft invoices are deleted, not voided')
    if (row.status === 'void') throw new StoreError(409, 'already_void', 'Invoice is already void')
    // `paid` is terminal: voiding it would orphan the recorded payments with no reversing entry. A refund (2.1) is
    // recorded on its payment (`recordRefund`) and leaves the invoice paid, saying it was refunded (`refunded_cents`,
    // `refund_status`); it voids, credits and renumbers nothing. A credit note is a separate, later decision.
    if (row.status === 'paid') throw new StoreError(409, 'already_paid', 'Cannot void a paid invoice')
    if (row.amount_paid_cents > 0) throw new StoreError(409, 'has_payments', 'Cannot void an invoice with recorded payments')
    const void_date = resolveDocumentDate(input.void_date)
    const invoice_date = documentDateOf(row)
    if (invoice_date && compareDocumentDate(void_date, invoice_date) < 0) {
      throw new StoreError(400, 'date_before_invoice', `The void_date ${void_date} is before the invoice's document_date ${invoice_date}`)
    }
    await invoices.emit(row.id, expected, 'InvoiceVoided', { reason: input.reason ?? '', void_date, at: Date.now() }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  /** The stream of a mirror: made from its key, so one (system, external id) is one invoice even when two upserts race. */
  const mirrorStreamId = (key: string) => `mir-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`

  /**
   * The provider's document, whole, by (system, external id): creates the invoice, or replaces it. A document older than
   * the one stored (`provider_updated_at`) is ignored, and one identical to it writes nothing, so a redelivery, and the
   * same document arriving by two routes, change nothing. A mirror never takes a number. The payment entries are not the
   * provider's to say: `amount_paid_cents` is carried over from them.
   */
  async function mirrorInvoice(orgId: string, input: MirrorInput, audit: Audit): Promise<{ invoice: InvoiceDto; created: boolean; stale?: boolean }> {
    const { invoices, version } = scoped(orgId)
    const ref = input.external_ref
    const key = `${ref.system}:${ref.id}`
    const id = mirrorStreamId(key)
    const expected = await version(id) // before the row is read, as loadForWrite does
    const existing = await rowByRef(orgId, id)
    if (existing && sourceOf(existing) !== input.source) {
      throw new StoreError(409, 'source_mismatch', `That document is already mirrored with source ${sourceOf(existing)}`)
    }
    if (existing && (existing.provider_updated_at ?? 0) > input.provider_updated_at) {
      return { invoice: (await present(orgId, [existing]))[0]!, created: false, stale: true }
    }
    // the document's own refs replace the one with the same key; refs of other systems stay
    const others = parseJson<ExternalRef[]>(existing?.external_refs, []).filter((r) => `${r.system}:${r.id}` !== key)
    const external_refs = [...others, ref].slice(-10)
    const priced = input.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price_cents: l.unit_price_cents, amount_cents: l.amount_cents, product_id: l.product_id ?? null }))
    const paid_in = existing?.amount_paid_cents ?? 0
    const status = (input.status === 'void' ? 'void' : input.status === 'paid' || paid_in >= input.total_cents ? 'paid' : 'finalized') as 'void' | 'paid' | 'finalized'
    const document_date = resolveDocumentDate(input.document_date)
    const day = (v: string | undefined) => (v === undefined ? undefined : parseDocumentDate(v))
    const due_date = day(input.due_date)
    // a provider that calls it paid without saying when keeps the day a linked payment gave it
    const paid_date = day(input.paid_date) ?? (status === 'paid' && existing ? dayOf(existing.paid_date, existing.paid_at) ?? undefined : undefined)
    const void_date = day(input.void_date)
    const payload = {
      source: input.source,
      mirror_key: key,
      external_refs: JSON.stringify(external_refs),
      customer_id: input.customer_id,
      customer_name: input.customer_name,
      currency: input.currency,
      lines: JSON.stringify(priced),
      subtotal_cents: input.subtotal_cents,
      tax_cents: input.tax_cents,
      total_cents: input.total_cents,
      amount_paid_cents: paid_in,
      status,
      document_date,
      ...(due_date ? { due_date } : {}),
      ...(paid_date ? { paid_date } : {}),
      ...(void_date ? { void_date } : {}),
      provider_updated_at: input.provider_updated_at,
      metadata: JSON.stringify(checkMetadata(input.metadata ?? {})),
      short_id: existing?.short_id ?? generateShortId(),
      created_at: existing?.created_at ?? Date.now(),
    }
    if (existing) {
      // compared as days, so a document stored before 2.0 and delivered again writes nothing
      const stored: Record<string, unknown> = {
        ...(existing as unknown as Record<string, unknown>),
        document_date: documentDateOf(existing),
        due_date: dueDateOf(existing),
        paid_date: dayOf(existing.paid_date, existing.paid_at),
        void_date: dayOf(existing.void_date, existing.voided_at),
      }
      const keys = new Set([...Object.keys(payload), 'due_date', 'paid_date', 'void_date'])
      const same = [...keys].every((k) => String(stored[k] ?? '') === String((payload as Record<string, unknown>)[k] ?? ''))
      if (same) return { invoice: (await present(orgId, [existing]))[0]!, created: false }
    }
    try {
      await invoices.emit(id, expected, 'InvoiceMirrored', { ...payload, at: Date.now() }, audit)
    } catch (e) {
      // two upserts of one document raced: the other one created it, so this one is a replace
      if (!existing && e instanceof FoldBaseError && e.status === 409) return mirrorInvoice(orgId, input, audit)
      return throwIfConflict(e)
    }
    return { invoice: (await getInvoice(orgId, id))!, created: !existing }
  }

  // What a fiscal state may move to. The tax system answers asynchronously, so a submission can be rejected and sent again;
  // an accepted one can only be cancelled, and a cancelled one is final.
  const FISCAL_NEXT: Record<FiscalStatus, FiscalStatus[]> = {
    not_submitted: ['queued', 'submitted', 'cancelled'],
    queued: ['submitted', 'rejected', 'not_submitted', 'cancelled'],
    submitted: ['accepted', 'rejected', 'cancelled'],
    accepted: ['cancelled'],
    rejected: ['queued', 'submitted', 'not_submitted', 'cancelled'],
    cancelled: [],
  }

  /** Where the invoice stands with a tax system. Not for a draft. Nothing is sent anywhere: this only records. */
  async function setFiscal(orgId: string, ref: string, input: FiscalInput, audit: Audit): Promise<InvoiceDto> {
    const { row, expected } = await loadForWrite(orgId, ref)
    const { invoices } = scoped(orgId)
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'A draft has no fiscal state: finalize it first')
    const from = (row.fiscal_status as FiscalStatus | null) ?? 'not_submitted'
    const next = {
      status: input.status,
      system: input.system ?? row.fiscal_system ?? '',
      external_id: input.external_id ?? row.fiscal_external_id ?? '',
      message: input.message ?? (input.status === from ? row.fiscal_message ?? '' : ''),
    }
    const same = row.fiscal_status === next.status && (row.fiscal_system ?? '') === next.system && (row.fiscal_external_id ?? '') === next.external_id && (row.fiscal_message ?? '') === next.message
    if (same) return (await getInvoice(orgId, row.id))!
    if (input.status !== from && !FISCAL_NEXT[from].includes(input.status)) {
      throw new StoreError(409, 'invalid_fiscal_transition', `Fiscal state cannot go from ${from} to ${input.status}`)
    }
    if (input.status === from && from === 'cancelled') throw new StoreError(409, 'invalid_fiscal_transition', 'A cancelled fiscal state is final')
    await invoices.emit(row.id, expected, 'InvoiceFiscalChanged', { ...next, at: Date.now() }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  return { listInvoices, getInvoice, createInvoice, updateInvoice, finalizeInvoice, recordPayment, recordRefund, voidInvoice, listTransactions, mirrorInvoice, setFiscal, setExternalNumber, clearExternalNumber, getNumbering, setNumbering, clearNumbering }
}
