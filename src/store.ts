import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { InvoiceEvents, TransactionEvents } from '@baseworks/invoice/events'
import type { EmitAudit } from '@baseworks/auth/principal'
import type {
  InvoiceDto,
  InvoiceRow,
  InvoiceLineDto,
  InvoiceLineInput,
  TransactionDto,
  TransactionRow,
} from '@baseworks/invoice'
import { generateShortId } from '@baseworks/core'

/** What a caller sends, as the routes hand it over: snake_case, the old names already renamed. */
export interface CreateInvoiceInput { customer_id: string; currency: string; lines: InvoiceLineInput[] }
export interface UpdateInvoiceInput { customer_id?: string; lines?: InvoiceLineInput[] }
export interface FinalizeInvoiceInput { issued_at?: number; due_at?: number }
export interface RecordPaymentInput { amount_cents: number; method?: string; reference?: string }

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

function toInvoice(r: InvoiceRow): InvoiceDto {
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
    balance_cents: r.total_cents - r.amount_paid_cents,
    issued_at: r.issued_at > 0 ? r.issued_at : null,
    due_at: r.due_at > 0 ? r.due_at : null,
    created_at: r.created_at,
    updated_at: r.updated_at,
  }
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

  async function listInvoices(orgId: string, opts: { limit?: number; offset?: number; status?: string } = {}): Promise<InvoiceDto[]> {
    const { q } = scoped(orgId)
    const where = opts.status ? { status: { eq: opts.status } } : undefined
    const res = await q.query<InvoiceRow>('invoices', {
      ...(where ? { where } : {}),
      sort: ['-created_at'],
      limit: opts.limit ?? 50,
      offset: opts.offset ?? 0,
    })
    return res.rows.map(toInvoice)
  }

  async function getInvoice(orgId: string, ref: string): Promise<InvoiceDto | null> {
    const row = await rowByRef(orgId, ref)
    return row ? toInvoice(row) : null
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
      at: now,
    }, audit)
    return (await getInvoice(orgId, id))!
  }

  async function updateInvoice(orgId: string, ref: string, patch: UpdateInvoiceInput & { customer_name?: string }, audit: Audit): Promise<InvoiceDto> {
    const row = await requireRow(orgId, ref)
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
    // Idempotency: a payment already recorded under this reference is a no-op, so a
    // client retry (e.g. after a 500) can't double-apply the amount. (Guards the
    // fully-committed retry case; the OCC below guards concurrent racers.)
    if (input.reference) {
      const dup = await q.query<TransactionRow>('transactions', { where: { invoice_id: { eq: row.id }, reference: { eq: input.reference } }, limit: 1 })
      if (dup.rows[0]) return (await getInvoice(orgId, row.id))!
    }
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'Finalize the invoice before recording a payment')
    if (row.status === 'void') throw new StoreError(409, 'voided', 'Cannot pay a voided invoice')
    if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) {
      throw new StoreError(400, 'bad_amount', 'amount_cents must be a positive integer')
    }
    const balance_cents = row.total_cents - row.amount_paid_cents
    if (balance_cents <= 0) throw new StoreError(409, 'already_paid', 'Invoice is already fully paid')
    if (input.amount_cents > balance_cents) {
      throw new StoreError(409, 'overpayment', `Payment exceeds the remaining balance (${balance_cents} cents)`)
    }
    const amount_paid_cents = row.amount_paid_cents + input.amount_cents
    const status = amount_paid_cents >= row.total_cents ? 'paid' : 'finalized'
    const now = Date.now()
    // 1) Update the invoice's cached balance/status (fast reads). OCC at `expected`:
    //    a concurrent payment that committed first advances the head → this 409s.
    await invoices.emit(row.id, expected, 'PaymentRecorded', {
      amount_cents: input.amount_cents,
      amount_paid_cents,
      status,
      method: input.method ?? '',
      reference: input.reference ?? '',
      at: now,
    }, audit).catch(throwIfConflict)
    // 2) Record the movement in the transaction ledger (its own stream/row).
    const txnId = TransactionEvents.newId()
    await transactions.emit(txnId, 0, 'TransactionRecorded', {
      invoice_id: row.id,
      invoice_number: row.number,
      customer_id: row.customer_id,
      customer_name: row.customer_name,
      kind: 'payment',
      amount_cents: input.amount_cents,
      currency: row.currency,
      method: input.method ?? '',
      reference: input.reference ?? '',
      at: now,
    }, audit)
    return (await getInvoice(orgId, row.id))!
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

  return { listInvoices, getInvoice, createInvoice, updateInvoice, finalizeInvoice, recordPayment, voidInvoice, listTransactions }
}
