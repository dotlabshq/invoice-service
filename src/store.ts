import { type FoldBase, FoldBaseError } from '@baseworks/foldbase'
import { InvoiceEvents, TransactionEvents } from '@baseworks/invoice/events'
import type {
  Invoice,
  InvoiceRow,
  InvoiceLine,
  InvoiceLineInput,
  Transaction,
  TransactionRow,
  CreateInvoiceInput,
  UpdateInvoiceInput,
  FinalizeInvoiceInput,
  RecordPaymentInput,
} from '@baseworks/invoice'
import { generateShortId } from '@baseworks/core'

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

function parseLines(s: string): InvoiceLine[] {
  try {
    const arr = JSON.parse(s) as InvoiceLine[]
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

/** Compute line amounts (integer cents) + subtotal/total from raw line inputs. */
function priceLines(inputs: InvoiceLineInput[]): { lines: InvoiceLine[]; subtotalCents: number } {
  if (!inputs.length) throw new StoreError(400, 'no_lines', 'An invoice needs at least one line')
  const lines: InvoiceLine[] = inputs.map((l) => {
    if (!Number.isInteger(l.unitPriceCents) || l.unitPriceCents < 0) {
      throw new StoreError(400, 'bad_line', `unitPriceCents must be a non-negative integer (got ${l.unitPriceCents})`)
    }
    if (!(l.quantity > 0)) throw new StoreError(400, 'bad_line', 'line quantity must be > 0')
    return {
      description: l.description,
      quantity: l.quantity,
      unitPriceCents: l.unitPriceCents,
      amountCents: Math.round(l.quantity * l.unitPriceCents),
      productId: l.productId ?? null,
    }
  })
  const subtotalCents = lines.reduce((acc, l) => acc + l.amountCents, 0)
  return { lines, subtotalCents }
}

function toInvoice(r: InvoiceRow): Invoice {
  return {
    id: r.id,
    shortId: r.short_id,
    number: r.number > 0 ? r.number : null,
    status: r.status,
    customerId: r.customer_id,
    customerName: r.customer_name === '' ? null : r.customer_name,
    currency: r.currency,
    lines: parseLines(r.lines),
    subtotalCents: r.subtotal_cents,
    totalCents: r.total_cents,
    amountPaidCents: r.amount_paid_cents,
    balanceCents: r.total_cents - r.amount_paid_cents,
    issuedAt: r.issued_at > 0 ? r.issued_at : null,
    dueAt: r.due_at > 0 ? r.due_at : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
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

  async function listInvoices(orgId: string, opts: { limit?: number; offset?: number; status?: string } = {}): Promise<Invoice[]> {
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

  async function getInvoice(orgId: string, ref: string): Promise<Invoice | null> {
    const row = await rowByRef(orgId, ref)
    return row ? toInvoice(row) : null
  }

  async function createInvoice(orgId: string, input: CreateInvoiceInput & { customerName: string }, actor: string): Promise<Invoice> {
    const { invoices } = scoped(orgId)
    const { lines, subtotalCents } = priceLines(input.lines)
    const id = InvoiceEvents.newId()
    const now = Date.now()
    await invoices.emit(id, 0, 'InvoiceDrafted', {
      customerId: input.customerId,
      customerName: input.customerName,
      currency: input.currency,
      lines: JSON.stringify(lines),
      subtotalCents,
      totalCents: subtotalCents, // no tax in v1
      shortId: generateShortId(),
      at: now,
    }, { actor })
    return (await getInvoice(orgId, id))!
  }

  async function updateInvoice(orgId: string, ref: string, patch: UpdateInvoiceInput & { customerName?: string }, actor: string): Promise<Invoice> {
    const row = await requireRow(orgId, ref)
    const { invoices, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status !== 'draft') throw new StoreError(409, 'not_draft', `Only draft invoices can be edited (this one is ${row.status})`)
    const priced = patch.lines ? priceLines(patch.lines) : { lines: parseLines(row.lines), subtotalCents: row.subtotal_cents }
    await invoices.emit(row.id, expected, 'InvoiceUpdated', {
      customerId: patch.customerId ?? row.customer_id,
      customerName: patch.customerName ?? row.customer_name,
      lines: JSON.stringify(priced.lines),
      subtotalCents: priced.subtotalCents,
      totalCents: priced.subtotalCents,
      at: Date.now(),
    }, { actor }).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  async function nextNumber(orgId: string): Promise<number> {
    const { q } = scoped(orgId)
    const res = await q.query<InvoiceRow>('invoices', { where: { number: { gt: 0 } }, sort: ['-number'], limit: 1 })
    return (res.rows[0]?.number ?? 0) + 1
  }

  async function finalizeInvoice(orgId: string, ref: string, input: FinalizeInvoiceInput, actor: string): Promise<Invoice> {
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
      lines: row.lines, // snapshot as-is
      subtotalCents: row.subtotal_cents,
      totalCents: row.total_cents,
      issuedAt: input.issuedAt ?? now,
      dueAt: input.dueAt ?? 0,
      at: now,
    }, { actor }).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  async function recordPayment(orgId: string, ref: string, input: RecordPaymentInput, actor: string): Promise<Invoice> {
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
    if (!Number.isInteger(input.amountCents) || input.amountCents <= 0) {
      throw new StoreError(400, 'bad_amount', 'amountCents must be a positive integer')
    }
    const balanceCents = row.total_cents - row.amount_paid_cents
    if (balanceCents <= 0) throw new StoreError(409, 'already_paid', 'Invoice is already fully paid')
    if (input.amountCents > balanceCents) {
      throw new StoreError(409, 'overpayment', `Payment exceeds the remaining balance (${balanceCents} cents)`)
    }
    const amountPaidCents = row.amount_paid_cents + input.amountCents
    const status = amountPaidCents >= row.total_cents ? 'paid' : 'finalized'
    const now = Date.now()
    // 1) Update the invoice's cached balance/status (fast reads). OCC at `expected`:
    //    a concurrent payment that committed first advances the head → this 409s.
    await invoices.emit(row.id, expected, 'PaymentRecorded', {
      amountCents: input.amountCents,
      amountPaidCents,
      status,
      method: input.method ?? '',
      reference: input.reference ?? '',
      at: now,
    }, { actor }).catch(throwIfConflict)
    // 2) Record the movement in the transaction ledger (its own stream/row).
    const txnId = TransactionEvents.newId()
    await transactions.emit(txnId, 0, 'TransactionRecorded', {
      invoiceId: row.id,
      invoiceNumber: row.number,
      customerId: row.customer_id,
      customerName: row.customer_name,
      kind: 'payment',
      amountCents: input.amountCents,
      currency: row.currency,
      method: input.method ?? '',
      reference: input.reference ?? '',
      at: now,
    }, { actor })
    return (await getInvoice(orgId, row.id))!
  }

  function toTransaction(r: TransactionRow): Transaction {
    return {
      id: r.id,
      invoiceId: r.invoice_id,
      invoiceNumber: r.invoice_number,
      customerId: r.customer_id,
      customerName: r.customer_name === '' ? null : r.customer_name,
      kind: r.kind,
      amountCents: r.amount_cents,
      currency: r.currency,
      method: r.method === '' ? null : r.method,
      reference: r.reference === '' ? null : r.reference,
      createdAt: r.created_at,
    }
  }

  async function listTransactions(orgId: string, opts: { invoiceId?: string; limit?: number; offset?: number } = {}): Promise<Transaction[]> {
    const { q } = scoped(orgId)
    const where = opts.invoiceId ? { invoice_id: { eq: opts.invoiceId } } : undefined
    const res = await q.query<TransactionRow>('transactions', {
      ...(where ? { where } : {}),
      sort: ['-created_at'],
      limit: opts.limit ?? 100,
      offset: opts.offset ?? 0,
    })
    return res.rows.map(toTransaction)
  }

  async function voidInvoice(orgId: string, ref: string, reason: string, actor: string): Promise<Invoice> {
    const row = await requireRow(orgId, ref)
    const { invoices, version } = scoped(orgId)
    const expected = await version(row.id) // OCC base — captured before deciding
    if (row.status === 'draft') throw new StoreError(409, 'not_finalized', 'Draft invoices are deleted, not voided')
    if (row.status === 'void') throw new StoreError(409, 'already_void', 'Invoice is already void')
    // `paid` is terminal — voiding it would orphan the recorded payments with no
    // reversing entry (use a credit note / refund instead, when that lands).
    if (row.status === 'paid') throw new StoreError(409, 'already_paid', 'Cannot void a paid invoice')
    if (row.amount_paid_cents > 0) throw new StoreError(409, 'has_payments', 'Cannot void an invoice with recorded payments')
    await invoices.emit(row.id, expected, 'InvoiceVoided', { reason, at: Date.now() }, { actor }).catch(throwIfConflict)
    return (await getInvoice(orgId, row.id))!
  }

  return { listInvoices, getInvoice, createInvoice, updateInvoice, finalizeInvoice, recordPayment, voidInvoice, listTransactions }
}
