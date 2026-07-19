import { z } from 'zod'
import { defineAggregate } from '@baseworks/foldbase'

/**
 * Event catalog — the single source of truth for invoice-service payloads.
 * One aggregate: `invoice`, the AR ledger entry. Status machine:
 *
 *   draft ──finalize──▶ finalized ──recordPayment(balance≤0)──▶ paid
 *     │                     │
 *   update              void│──────────────────────────────────▶ void
 *
 * MONEY IS INTEGER CENTS everywhere (never a float). Derived state — line
 * amounts, subtotal/total, the running amount-paid, the per-org invoice number,
 * and the resulting status — is computed by the STORE before emit and carried as
 * absolute values in the event, so the projection is a plain upsert (no
 * accumulation). `lines` is a serialized JSON array. Timestamps are epoch millis.
 * A FINALIZED invoice is immutable: only PaymentRecorded / InvoiceVoided follow.
 */

export const InvoiceStatus = z.enum(['draft', 'finalized', 'paid', 'void'])
export type InvoiceStatus = z.infer<typeof InvoiceStatus>

export const InvoiceEvents = defineAggregate('invoice', {
  // Draft created (with its initial lines + computed totals). Numeric fields are
  // initialised to 0 so their read-model columns are stable integers.
  InvoiceDrafted: z.object({
    customerId: z.string().min(1),
    customerName: z.string(), // snapshot at draft time; '' if unknown
    currency: z.string().length(3),
    lines: z.string(), // JSON array of { description, quantity, unitPriceCents, amountCents, productId }
    subtotalCents: z.number().int(),
    totalCents: z.number().int(),
    shortId: z.string().min(1),
    at: z.number().int(),
  }),
  // Draft edited (customer / lines). Only valid while status = draft.
  InvoiceUpdated: z.object({
    customerId: z.string().min(1),
    customerName: z.string(),
    lines: z.string(),
    subtotalCents: z.number().int(),
    totalCents: z.number().int(),
    at: z.number().int(),
  }),
  // Finalize: assign the per-org number, freeze lines + totals, set issue/due.
  InvoiceFinalized: z.object({
    number: z.number().int(),
    lines: z.string(),
    subtotalCents: z.number().int(),
    totalCents: z.number().int(),
    issuedAt: z.number().int(),
    dueAt: z.number().int(), // 0 = no due date
    at: z.number().int(),
  }),
  // A payment applied to a finalized invoice. `amountPaidCents` is the new running
  // total; `status` is the resulting status ('paid' when balance ≤ 0, else
  // 'finalized') — both computed by the store.
  PaymentRecorded: z.object({
    amountCents: z.number().int(),
    amountPaidCents: z.number().int(),
    status: InvoiceStatus,
    method: z.string(),
    reference: z.string(),
    at: z.number().int(),
  }),
  InvoiceVoided: z.object({
    reason: z.string(),
    at: z.number().int(),
  }),
})

/**
 * The transaction ledger — one stream (and one read-model row) PER money movement,
 * unlike the invoice's cached `amount_paid`. A payment emits BOTH `PaymentRecorded`
 * (on the invoice, to keep its balance/status fast) AND `TransactionRecorded` (here,
 * a durable per-payment record). `kind` is 'payment' today; 'refund' / 'adjustment'
 * extend it later without touching the invoice aggregate.
 */
export const TransactionKind = z.enum(['payment', 'refund', 'adjustment'])
export type TransactionKind = z.infer<typeof TransactionKind>

export const TransactionEvents = defineAggregate('transaction', {
  TransactionRecorded: z.object({
    invoiceId: z.string().min(1),
    invoiceNumber: z.number().int(), // the invoice's number at the time
    customerId: z.string(),
    customerName: z.string(),
    kind: TransactionKind,
    amountCents: z.number().int(),
    currency: z.string().length(3),
    method: z.string(),
    reference: z.string(),
    at: z.number().int(),
  }),
})
