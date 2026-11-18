import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { InvoiceEvents, TransactionEvents } from '@baseworks/invoice/events'
import type { EmitAudit } from '@baseworks/auth/principal'
import { createHash } from 'node:crypto'
import { FISCAL_STATUSES, type FiscalStatus } from '@baseworks/invoice/events'
import type {
  ExternalRef,
  Fiscal,
  FiscalInput,
  InvoiceDto,
  InvoiceRow,
  InvoiceLineDto,
  InvoiceLineInput,
  InvoicePayment,
  InvoiceSource,
  Metadata,
  MirrorInvoiceInput,
  PaymentStatus,
  TransactionDto,
  TransactionRow,
} from '@baseworks/invoice'
import { generateShortId } from '@baseworks/core'

/** What a caller sends, as the routes hand it over: snake_case, the old names already renamed. */
export interface CreateInvoiceInput { customer_id: string; currency: string; lines: InvoiceLineInput[]; metadata?: Metadata }
export interface UpdateInvoiceInput { customer_id?: string; lines?: InvoiceLineInput[]; metadata?: Metadata }
export interface FinalizeInvoiceInput { issued_at?: number; due_at?: number }
export interface RecordPaymentInput { amount_cents: number; method?: string; reference?: string; payment_id?: string }
/** The list's filters (1.1.0). All combine with AND. */
export interface ListInvoicesOptions {
  limit?: number
  offset?: number
  status?: string
  payment_status?: PaymentStatus[]
  overdue?: boolean
  source?: InvoiceSource
  fiscal_status?: FiscalStatus
  customer_id?: string
}
/** The mirror upsert as the route hands it over: the customer already resolved and named. */
export type MirrorInput = Omit<MirrorInvoiceInput, 'customer_id'> & { customer_id: string; customer_name: string }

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

/** Where the invoice stands with its payments. Derived from the row, never stored. */
export function paymentStatusOf(status: string, amount_paid_cents: number): PaymentStatus {
  if (status === 'draft' || status === 'void') return 'not_due'
  if (status === 'paid') return 'paid'
  return amount_paid_cents > 0 ? 'partially_paid' : 'unpaid'
}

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

function toInvoice(r: InvoiceRow): InvoiceDto {
  const paid = r.status === 'paid'
  return {
    id: r.id,
    short_id: r.short_id,
    number: r.number > 0 ? r.number : null,
    status: r.status,
    customer_id: r.customer_id,
    customer_name: r.customer_name === '' ? null : r.customer_name,
    currency: r.currency,
    lines: parseLines(r.lines),
    subtotal_cents: r.subtotal_cents,
    total_cents: r.total_cents,
    amount_paid_cents: r.amount_paid_cents,
    // A paid invoice owes nothing, whatever the entries add up to (a mirror may be paid before its payment is linked).
    balance_cents: paid ? 0 : r.total_cents - r.amount_paid_cents,
    issued_at: r.issued_at > 0 ? r.issued_at : null,
    due_at: r.due_at > 0 ? r.due_at : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
    source: sourceOf(r),
    external_refs: parseJson<ExternalRef[]>(r.external_refs, []),
    metadata: parseJson<Metadata>(r.metadata, {}),
    tax_cents: r.tax_cents ?? 0,
    payment_status: paymentStatusOf(r.status, r.amount_paid_cents),
    fiscal: fiscalOf(r),
  }
}

/** The stream of the ledger entry of one payment_id: made from it, so one payment_id is one entry. */
export const paymentTxnId = (payment_id: string) => `pay-${createHash('sha256').update(payment_id).digest('hex').slice(0, 32)}`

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

export function createStore(fb: FoldBase) {
  const scoped = (orgId: string) => {
    const t = fb.withTenant(orgId)
    return {
      q: t.withAuth({ uid: 'invoice-service', role: 'admin' }),
      invoices: t.catalog(InvoiceEvents),
      transactions: t.catalog(TransactionEvents),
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
    // Owed and past due: finalized (so unpaid or partly paid) with a due date that has gone by.
    if (opts.overdue) and.push({ status: { eq: 'finalized' } }, { due_at: { gt: 0 } }, { due_at: { lt: Date.now() } })
    if (opts.source) {
      and.push(opts.source === 'local' ? { or: [{ source: { eq: 'local' } }, { source: { eq: null } }] } : { source: { eq: opts.source } })
    }
    if (opts.fiscal_status) and.push({ fiscal_status: { eq: opts.fiscal_status } })
    if (opts.customer_id) and.push({ customer_id: { eq: opts.customer_id } })
    return and.length ? { and } : undefined
  }

  async function listInvoices(orgId: string, opts: ListInvoicesOptions = {}): Promise<InvoiceDto[]> {
    const { q } = scoped(orgId)
    const where = filterOf(opts)
    const res = await q.query<InvoiceRow>('invoices', {
      ...(where ? { where: where as never } : {}),
      sort: ['-created_at'],
      limit: opts.limit ?? 50,
      offset: opts.offset ?? 0,
    })
    return res.rows.map(toInvoice)
  }

  async function paymentsOf(orgId: string, invoice_id: string): Promise<InvoicePayment[]> {
    const { q } = scoped(orgId)
    const res = await q.query<TransactionRow>('transactions', {
      where: { and: [{ invoice_id: { eq: invoice_id } }, { kind: { eq: 'payment' } }] } as never,
      sort: ['created_at'],
      limit: 500,
    })
    return res.rows.map((t) => ({
      payment_id: t.payment_id || t.id,
      amount_cents: t.amount_cents,
      currency: t.currency,
      method: t.method === '' ? null : t.method,
      reference: t.reference === '' ? null : t.reference,
      paid_at: t.created_at,
    }))
  }

  /** One invoice; `payments: true` adds its payment entries (what `GET /invoices/:ref` answers). */
  async function getInvoice(orgId: string, ref: string, o: { payments?: boolean } = {}): Promise<InvoiceDto | null> {
    const row = await rowByRef(orgId, ref)
    if (!row) return null
    const invoice = toInvoice(row)
    return o.payments ? { ...invoice, payments: await paymentsOf(orgId, row.id) } : invoice
  }

  async function createInvoice(orgId: string, input: CreateInvoiceInput & { customer_name: string }, audit: Audit): Promise<InvoiceDto> {
    const { invoices } = scoped(orgId)
    const { lines, subtotal_cents } = priceLines(input.lines)
    const id = InvoiceEvents.newId()
    const now = Date.now()
    await invoices.emit(id, 0, 'InvoiceDrafted', {
      customer_id: input.customer_id,
      customer_name: input.customer_name,
      currency: input.currency,
      lines: JSON.stringify(lines),
      subtotal_cents,
      total_cents: subtotal_cents, // no tax in v1
      short_id: generateShortId(),
      source: 'local',
      metadata: JSON.stringify(checkMetadata(input.metadata ?? {})),
      at: now,
    }, audit)
    return (await getInvoice(orgId, id))!
  }

  async function updateInvoice(orgId: string, ref: string, patch: UpdateInvoiceInput & { customer_name?: string }, audit: Audit): Promise<InvoiceDto> {
    const row = await requireRow(orgId, ref)
    refuseMirror(row, 'editing')
    const { invoices, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status !== 'draft') throw new StoreError(409, 'not_draft', `Only draft invoices can be edited (this one is ${row.status})`)
    const priced = patch.lines ? priceLines(patch.lines) : { lines: parseLines(row.lines), subtotal_cents: row.subtotal_cents }
    await invoices.emit(row.id, expected, 'InvoiceUpdated', {
      customer_id: patch.customer_id ?? row.customer_id,
      customer_name: patch.customer_name ?? row.customer_name,
      lines: JSON.stringify(priced.lines),
      subtotal_cents: priced.subtotal_cents,
      total_cents: priced.subtotal_cents,
      metadata: patch.metadata !== undefined ? JSON.stringify(checkMetadata(patch.metadata)) : (row.metadata ?? '{}'),
      at: Date.now(),
    }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  async function nextNumber(orgId: string): Promise<number> {
    const { q } = scoped(orgId)
    const res = await q.query<InvoiceRow>('invoices', { where: { number: { gt: 0 } }, sort: ['-number'], limit: 1 })
    return (res.rows[0]?.number ?? 0) + 1
  }

  async function finalizeInvoice(orgId: string, ref: string, input: FinalizeInvoiceInput, audit: Audit): Promise<InvoiceDto> {
    const row = await requireRow(orgId, ref)
    refuseMirror(row, 'finalizing')
    const { invoices, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status !== 'draft') throw new StoreError(409, 'not_draft', `Only draft invoices can be finalized (this one is ${row.status})`)
    const lines = parseLines(row.lines)
    if (!lines.length) throw new StoreError(400, 'no_lines', 'Cannot finalize an invoice with no lines')
    const now = Date.now()
    const number = await nextNumber(orgId)
    await invoices.emit(row.id, expected, 'InvoiceFinalized', {
      number,
      lines: JSON.stringify(lines), // the snapshot, in snake_case whichever release wrote the draft
      subtotal_cents: row.subtotal_cents,
      total_cents: row.total_cents,
      issued_at: input.issued_at ?? now,
      due_at: input.due_at ?? 0,
      at: now,
    }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  async function recordPayment(orgId: string, ref: string, input: RecordPaymentInput, audit: Audit): Promise<InvoiceDto> {
    const row = await requireRow(orgId, ref)
    const { invoices, transactions, version, q } = scoped(orgId)
    const mirrored = sourceOf(row) !== 'local'
    // A person's hand-entered payment on a Stripe mirror would be a second source of truth: the payment link
    // (a `payment_id`) is how a Stripe payment reaches its mirror.
    if (sourceOf(row) === 'stripe' && !input.payment_id) refuseMirror(row, 'recording a payment without a payment_id')
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) {
      throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    }

    if (input.payment_id) {
      // The same payment_id twice changes nothing. The transaction of a payment_id has an id made from it, so two racing
      // calls cannot both write one; and if a call died between its two writes the retry finishes the job.
      const known = await q.query<TransactionRow>('transactions', { where: { payment_id: { eq: input.payment_id } }, limit: 1 })
      const found = known.rows[0]
      if (found && found.invoice_id !== row.id) {
        throw new StoreError(409, 'payment_id_taken', 'That payment_id is recorded on another invoice')
      }
      if (found) return (await healPayment(orgId, row, input, audit))!
    } else if (input.reference) {
      // Older callers: a payment already recorded under this reference is a no-op, so a retry can't double-apply it.
      const dup = await q.query<TransactionRow>('transactions', { where: { invoice_id: { eq: row.id }, reference: { eq: input.reference } }, limit: 1 })
      if (dup.rows[0]) return (await getInvoice(orgId, row.id))!
    }

    const expected = await version(row.id) // OCC base — captured before deciding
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
      at: now,
    }
    const paymentEvent = {
      amount_cents: input.amount_cents,
      amount_paid_cents,
      status,
      method: input.method ?? '',
      reference: input.reference ?? '',
      ...(input.payment_id ? { payment_id: input.payment_id } : {}),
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
  async function healPayment(orgId: string, row: InvoiceRow, input: RecordPaymentInput, audit: Audit): Promise<InvoiceDto | null> {
    const { invoices, version, q } = scoped(orgId)
    const all = await q.query<TransactionRow>('transactions', { where: { and: [{ invoice_id: { eq: row.id } }, { kind: { eq: 'payment' } }] } as never, limit: 1000 })
    const ledger = all.rows.reduce((n, t) => n + t.amount_cents, 0)
    if (row.amount_paid_cents < ledger) {
      const expected = await version(row.id)
      const amount_paid_cents = ledger
      const status = (amount_paid_cents >= row.total_cents || row.status === 'paid' ? 'paid' : 'finalized') as 'paid' | 'finalized'
      await invoices.emit(row.id, expected, 'PaymentRecorded', {
        amount_cents: ledger - row.amount_paid_cents, amount_paid_cents, status,
        method: input.method ?? '', reference: input.reference ?? '', payment_id: input.payment_id as string, at: Date.now(),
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
      created_at: r.created_at,
    }
  }

  async function listTransactions(orgId: string, opts: { invoice_id?: string; limit?: number; offset?: number } = {}): Promise<TransactionDto[]> {
    const { q } = scoped(orgId)
    const where = opts.invoice_id ? { invoice_id: { eq: opts.invoice_id } } : undefined
    const res = await q.query<TransactionRow>('transactions', {
      ...(where ? { where } : {}),
      sort: ['-created_at'],
      limit: opts.limit ?? 100,
      offset: opts.offset ?? 0,
    })
    return res.rows.map(toTransaction)
  }

  async function voidInvoice(orgId: string, ref: string, reason: string, audit: Audit): Promise<InvoiceDto> {
    const row = await requireRow(orgId, ref)
    refuseMirror(row, 'voiding')
    const { invoices, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'Draft invoices are deleted, not voided')
    if (row.status === 'void') throw new StoreError(409, 'already_void', 'Invoice is already void')
    // `paid` is terminal — voiding it would orphan the recorded payments with no
    // reversing entry (use a credit note / refund instead, when that lands).
    if (row.status === 'paid') throw new StoreError(409, 'already_paid', 'Cannot void a paid invoice')
    if (row.amount_paid_cents > 0) throw new StoreError(409, 'has_payments', 'Cannot void an invoice with recorded payments')
    await invoices.emit(row.id, expected, 'InvoiceVoided', { reason, at: Date.now() }, audit).catch(throwIfConflict)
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
    const existing = await rowByRef(orgId, id)
    if (existing && sourceOf(existing) !== input.source) {
      throw new StoreError(409, 'source_mismatch', `That document is already mirrored with source ${sourceOf(existing)}`)
    }
    if (existing && (existing.provider_updated_at ?? 0) > input.provider_updated_at) {
      return { invoice: toInvoice(existing), created: false, stale: true }
    }
    // the document's own refs replace the one with the same key; refs of other systems stay
    const others = parseJson<ExternalRef[]>(existing?.external_refs, []).filter((r) => `${r.system}:${r.id}` !== key)
    const external_refs = [...others, ref].slice(-10)
    const priced = input.lines.map((l) => ({ description: l.description, quantity: l.quantity, unit_price_cents: l.unit_price_cents, amount_cents: l.amount_cents, product_id: l.product_id ?? null }))
    const paid_in = existing?.amount_paid_cents ?? 0
    const status = (input.status === 'void' ? 'void' : input.status === 'paid' || paid_in >= input.total_cents ? 'paid' : 'finalized') as 'void' | 'paid' | 'finalized'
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
      issued_at: input.issued_at,
      due_at: input.due_at ?? 0,
      paid_at: input.paid_at ?? 0,
      voided_at: input.voided_at ?? 0,
      provider_updated_at: input.provider_updated_at,
      metadata: JSON.stringify(checkMetadata(input.metadata ?? {})),
      short_id: existing?.short_id ?? generateShortId(),
      created_at: existing?.created_at ?? Date.now(),
    }
    if (existing) {
      const same = (Object.keys(payload) as Array<keyof typeof payload>).every((k) => String((existing as unknown as Record<string, unknown>)[k] ?? '') === String(payload[k]))
      if (same) return { invoice: toInvoice(existing), created: false }
    }
    const expected = existing ? await version(id) : 0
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
    const row = await requireRow(orgId, ref)
    const { invoices, version } = scoped(orgId)
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'A draft has no fiscal state: finalize it first')
    const expected = await version(row.id)
    const from = (row.fiscal_status as FiscalStatus | null) ?? 'not_submitted'
    const next = {
      status: input.status,
      system: input.system ?? row.fiscal_system ?? '',
      external_id: input.external_id ?? row.fiscal_external_id ?? '',
      message: input.message ?? (input.status === from ? row.fiscal_message ?? '' : ''),
    }
    const same = row.fiscal_status === next.status && (row.fiscal_system ?? '') === next.system && (row.fiscal_external_id ?? '') === next.external_id && (row.fiscal_message ?? '') === next.message
    if (same) return toInvoice(row)
    if (input.status !== from && !FISCAL_NEXT[from].includes(input.status)) {
      throw new StoreError(409, 'invalid_fiscal_transition', `Fiscal state cannot go from ${from} to ${input.status}`)
    }
    if (input.status === from && from === 'cancelled') throw new StoreError(409, 'invalid_fiscal_transition', 'A cancelled fiscal state is final')
    await invoices.emit(row.id, expected, 'InvoiceFiscalChanged', { ...next, at: Date.now() }, audit).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  return { listInvoices, getInvoice, createInvoice, updateInvoice, finalizeInvoice, recordPayment, voidInvoice, listTransactions, mirrorInvoice, setFiscal }
}
