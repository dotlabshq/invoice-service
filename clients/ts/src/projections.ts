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
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    currency: e.currency,
    lines: e.lines,
    number: 0,
    status: 'draft',
    subtotal_cents: e.subtotal_cents,
    total_cents: e.total_cents,
    amount_paid_cents: 0,
    issued_at: 0,
    due_at: 0,
    short_id: e.short_id,
    source: e.source ?? null,
    metadata: e.metadata ?? null,
    external_number: e.external_number ?? null,
    created_at: e.at,
  })),
  InvoiceUpdated: on.InvoiceUpdated.upsert((e) => ({
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    lines: e.lines,
    subtotal_cents: e.subtotal_cents,
    total_cents: e.total_cents,
    metadata: e.metadata ?? null,
    external_number: e.external_number ?? null,
  })),
  InvoiceFinalized: on.InvoiceFinalized.upsert((e) => ({
    number: e.number,
    status: 'finalized',
    lines: e.lines,
    subtotal_cents: e.subtotal_cents,
    total_cents: e.total_cents,
    document_date: e.document_date ?? null,
    due_date: e.due_date ?? null,
    issued_at: e.issued_at ?? null, // events before 2.0; NULL for newer ones
    due_at: e.due_at ?? null,
    number_text: e.number_text ?? null,
    series_key: e.series_key ?? null,
    external_number: e.external_number ?? null,
  })),
  PaymentRecorded: on.PaymentRecorded.upsert((e) => ({
    amount_paid_cents: e.amount_paid_cents,
    status: e.status,
    paid_date: e.paid_date ?? null,
  })),
  // 2.1. Neither the amount paid nor the status moves: the invoice stays paid. Only this event writes these two columns,
  // so a payment recorded by an instance that knows nothing of refunds leaves them as they are. `refund_status` is
  // derived on read, never stored.
  InvoicePaymentRefundRecorded: on.InvoicePaymentRefundRecorded.upsert((e) => ({
    refunded_cents: e.refunded_cents,
    refunds: e.refunds,
  })),
  InvoiceVoided: on.InvoiceVoided.upsert((e) => ({
    status: 'void',
    void_date: e.void_date ?? null,
    void_reason: e.reason,
    voided_at: e.at,
  })),
  InvoiceExternalNumberSet: on.InvoiceExternalNumberSet.upsert((e) => ({
    external_number: e.external_number,
  })),
  InvoiceExternalNumberCleared: on.InvoiceExternalNumberCleared.upsert(() => ({
    external_number: '',
  })),
  // The provider's whole document. `number` is 0 and stays 0: a mirror has no number of the organization's own.
  InvoiceMirrored: on.InvoiceMirrored.upsert((e) => ({
    source: e.source,
    mirror_key: e.mirror_key,
    external_refs: e.external_refs,
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    currency: e.currency,
    lines: e.lines,
    number: 0,
    status: e.status,
    subtotal_cents: e.subtotal_cents,
    tax_cents: e.tax_cents,
    total_cents: e.total_cents,
    amount_paid_cents: e.amount_paid_cents,
    document_date: e.document_date ?? null,
    due_date: e.due_date ?? null,
    paid_date: e.paid_date ?? null,
    void_date: e.void_date ?? null,
    issued_at: e.issued_at ?? null,
    due_at: e.due_at ?? null,
    paid_at: e.paid_at ?? null,
    voided_at: e.voided_at ?? null,
    provider_updated_at: e.provider_updated_at,
    metadata: e.metadata,
    short_id: e.short_id,
    created_at: e.created_at,
  })),
  InvoiceFiscalChanged: on.InvoiceFiscalChanged.upsert((e) => ({
    fiscal_status: e.status,
    fiscal_system: e.system,
    fiscal_external_id: e.external_id,
    fiscal_message: e.message,
    fiscal_updated_at: e.at,
  })),
}))

/**
 * The transaction ledger read model — one row per money movement (keyed by the
 * transaction's own stream id). Immutable records: no update/delete events.
 */
export const readTransactions = defineProjection('transactions', TransactionEvents, (on) => ({
  TransactionRecorded: on.TransactionRecorded.upsert((e) => ({
    invoice_id: e.invoice_id,
    invoice_number: e.invoice_number,
    customer_id: e.customer_id,
    customer_name: e.customer_name,
    kind: e.kind,
    amount_cents: e.amount_cents,
    currency: e.currency,
    method: e.method,
    reference: e.reference,
    payment_id: e.payment_id ?? null,
    document_date: e.document_date ?? null,
    refund_id: e.refund_id ?? null, // 2.1
    created_at: e.at,
  })),
}))

export const PROJECTIONS = [readInvoices, readTransactions] as const

/** Permissive policies for the service's own `admin` identity (see ADR 0001). */
export const POLICIES: PolicyDef[] = [
  { name: 'invoices', role: 'admin' },
  { name: 'transactions', role: 'admin' },
]
