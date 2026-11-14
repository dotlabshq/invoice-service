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
 *
 * Payload fields are snake_case (0.3.0). Events written before are camelCase
 * (`customerId`, `totalCents`, …) and stay so in the log: foldbase reads a
 * snake_case path from a camelCase payload when the snake_case key is absent, so
 * the projections fold both. The `lines` JSON inside a payload is the same: old
 * lines carry `unitPriceCents`, `amountCents`, `productId`; the service reads both.
 */

export const InvoiceStatus = z.enum(['draft', 'finalized', 'paid', 'void'])
export type InvoiceStatus = z.infer<typeof InvoiceStatus>

export const InvoiceEvents = defineAggregate('invoice', {
  // Draft created (with its initial lines + computed totals). Numeric fields are
  // initialised to 0 so their read-model columns are stable integers.
  InvoiceDrafted: z.object({
    customer_id: z.string().min(1),
    customer_name: z.string(), // snapshot at draft time; '' if unknown
    currency: z.string().length(3),
    lines: z.string(), // JSON array of { description, quantity, unit_price_cents, amount_cents, product_id }
    subtotal_cents: z.number().int(),
    total_cents: z.number().int(),
    short_id: z.string().min(1),
    at: z.number().int(),
  }),
  // Draft edited (customer / lines). Only valid while status = draft.
  InvoiceUpdated: z.object({
    customer_id: z.string().min(1),
    customer_name: z.string(),
    lines: z.string(),
    subtotal_cents: z.number().int(),
    total_cents: z.number().int(),
    at: z.number().int(),
  }),
  // Finalize: assign the per-org number, freeze lines + totals, set issue/due.
  InvoiceFinalized: z.object({
    number: z.number().int(),
    lines: z.string(),
    subtotal_cents: z.number().int(),
    total_cents: z.number().int(),
    issued_at: z.number().int(),
    due_at: z.number().int(), // 0 = no due date
    at: z.number().int(),
  }),
  // A payment applied to a finalized invoice. `amount_paid_cents` is the new running
  // total; `status` is the resulting status ('paid' when balance ≤ 0, else
  // 'finalized') — both computed by the store.
  PaymentRecorded: z.object({
    amount_cents: z.number().int(),
    amount_paid_cents: z.number().int(),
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
    invoice_id: z.string().min(1),
    invoice_number: z.number().int(), // the invoice's number at the time
    customer_id: z.string(),
    customer_name: z.string(),
    kind: TransactionKind,
    amount_cents: z.number().int(),
    currency: z.string().length(3),
    method: z.string(),
    reference: z.string(),
    at: z.number().int(),
  }),
})
