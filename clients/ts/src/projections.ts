import { defineProjection, type PolicyDef } from '@baseworks/foldbase'
import { InvoiceEvents, TransactionEvents } from './events.js'

/**
 * Read-model definition registered on boot (idempotent). Each event upserts an
 * absolute snapshot — the store computed the derived state — so no fold needs to
 * read the current row. Numeric columns are seeded to 0 at draft so their types
 * stay integer. Projection name has NO `read_` prefix (foldbase adds it → table
 * `read_invoices`). Archive/void keeps the row (an invoice is a durable record);
 * only status changes.
 */
export const readInvoices = defineProjection('invoices', InvoiceEvents, (on) => ({
  InvoiceDrafted: on.InvoiceDrafted.upsert((e) => ({
    customer_id: e.customerId,
    customer_name: e.customerName,
    currency: e.currency,
    lines: e.lines,
    number: 0,
    status: 'draft',
    subtotal_cents: e.subtotalCents,
    total_cents: e.totalCents,
    amount_paid_cents: 0,
    issued_at: 0,
    due_at: 0,
    short_id: e.shortId,
    created_at: e.at,
  })),
  InvoiceUpdated: on.InvoiceUpdated.upsert((e) => ({
    customer_id: e.customerId,
    customer_name: e.customerName,
    lines: e.lines,
    subtotal_cents: e.subtotalCents,
    total_cents: e.totalCents,
  })),
  InvoiceFinalized: on.InvoiceFinalized.upsert((e) => ({
    number: e.number,
    status: 'finalized',
    lines: e.lines,
    subtotal_cents: e.subtotalCents,
    total_cents: e.totalCents,
    issued_at: e.issuedAt,
    due_at: e.dueAt,
  })),
  PaymentRecorded: on.PaymentRecorded.upsert((e) => ({
    amount_paid_cents: e.amountPaidCents,
    status: e.status,
  })),
  InvoiceVoided: on.InvoiceVoided.upsert(() => ({
    status: 'void',
  })),
}))

/**
 * The transaction ledger read model — one row per money movement (keyed by the
 * transaction's own stream id). Immutable records: no update/delete events.
 */
export const readTransactions = defineProjection('transactions', TransactionEvents, (on) => ({
  TransactionRecorded: on.TransactionRecorded.upsert((e) => ({
    invoice_id: e.invoiceId,
    invoice_number: e.invoiceNumber,
    customer_id: e.customerId,
    customer_name: e.customerName,
    kind: e.kind,
    amount_cents: e.amountCents,
    currency: e.currency,
    method: e.method,
    reference: e.reference,
    created_at: e.at,
  })),
}))

export const PROJECTIONS = [readInvoices, readTransactions] as const

/** Permissive policies for the service's own `admin` identity (see ADR 0001). */
export const POLICIES: PolicyDef[] = [
  { name: 'invoices', role: 'admin' },
  { name: 'transactions', role: 'admin' },
]
