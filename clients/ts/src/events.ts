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
 * accumulation). `lines` is a serialized JSON array. Timestamps (`at`, `created_at`) are epoch millis; business dates
 * (`document_date`, `due_date`, `paid_date`, `void_date`, since 2.0) are calendar days `YYYY-MM-DD` (workspace ADR 0010).
 * Events written before 2.0 say `issued_at`, `due_at`, `paid_at`, `voided_at` in epoch millis; they stay in the log and
 * the service reads them as UTC days.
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
    // 1.1.0. Absent from older events: the read model holds NULL, and the service reads that as `local` and `{}`.
    source: z.string().optional(),
    metadata: z.string().optional(), // JSON object, serialized
    external_number: z.string().optional(), // 1.2.0: a number given by another system ('' = none)
    at: z.number().int(),
  }),
  // Draft edited (customer / lines). Only valid while status = draft.
  InvoiceUpdated: z.object({
    customer_id: z.string().min(1),
    customer_name: z.string(),
    lines: z.string(),
    subtotal_cents: z.number().int(),
    total_cents: z.number().int(),
    metadata: z.string().optional(), // 1.1.0
    external_number: z.string().optional(), // 1.2.0
    previous_external_number: z.string().optional(), // 2.0: present when this update changed it ('' = none before)
    at: z.number().int(),
  }),
  // Finalize: assign the per-org number, freeze lines + totals, set issue/due.
  InvoiceFinalized: z.object({
    number: z.number().int(),
    lines: z.string(),
    subtotal_cents: z.number().int(),
    total_cents: z.number().int(),
    document_date: z.string().optional(), // 2.0: the invoice date, `YYYY-MM-DD`
    due_date: z.string().optional(), // 2.0: absent = no due date
    issued_at: z.number().int().optional(), // before 2.0, epoch millis
    due_at: z.number().int().optional(), // before 2.0; 0 = no due date
    // 1.2.0. `number` is the counter of the series; `number_text` is it as printed (`BSF2026000000148`, `7`); `series_key`
    // says which counter `number` belongs to. Between 1.2.0 and 2.0 an invoice given an external number at finalize took
    // none: `number` 0 and `number_text` the external number. Those stay as they are.
    number_text: z.string().optional(),
    series_key: z.string().optional(),
    external_number: z.string().optional(),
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
    payment_id: z.string().optional(), // 1.1.0: the pay record this settles; the idempotency key when present
    document_date: z.string().optional(), // 2.0: the day of the payment
    paid_date: z.string().optional(), // 2.0: present when `status` is `paid`: the day of the payment that settled it
    at: z.number().int(),
  }),
  // 2.1. A refund of one payment entry (`payment_id`), keyed by `refund_id`: recorded, or its status changed. A payment
  // fact, so mirrors take it too. `amount_paid_cents` and `status` are not touched: the invoice stays paid, and says it
  // was refunded. `refunds` is every refund of the invoice after this one (JSON array, absolute like every event here);
  // `refunded_cents` is the sum of the succeeded ones. `refund_status` is the invoice's as this write left it, for readers
  // of the log only: the service derives it on every read (it also moves with a payment or a mirror's total).
  // `movements` of each refund are its money movements, append-only (see TransactionEvents).
  InvoicePaymentRefundRecorded: z.object({
    refund_id: z.string().min(1),
    payment_id: z.string().min(1),
    amount_cents: z.number().int(), // positive
    status: z.string(), // REFUND_STATUSES
    previous_status: z.string().optional(), // absent the first time
    document_date: z.string(),
    refunded_cents: z.number().int(),
    refund_status: z.string(), // 'none' | 'partially_refunded' | 'refunded'
    refunds: z.string(), // JSON array of InvoiceRefundEntry
    at: z.number().int(),
  }),
  InvoiceVoided: z.object({
    reason: z.string(),
    void_date: z.string().optional(), // 2.0; before it, the day of `at`
    at: z.number().int(),
  }),
  // 1.2.1. The number another system gave an invoice that was already issued (the e-Arşiv / GİB portal's); since 2.0 it
  // can be changed. `number`, `number_text` and the series are not touched.
  InvoiceExternalNumberSet: z.object({
    external_number: z.string().min(1),
    previous: z.string().optional(), // 2.0: what it was ('' = none)
    moved_from: z.string().optional(), // 2.0: the void invoice it was taken from, in the same operation
    at: z.number().int(),
  }),
  // 2.0. The external number taken off an issued invoice (a number is moved by clearing it first).
  InvoiceExternalNumberCleared: z.object({
    previous: z.string().min(1),
    moved_to: z.string().optional(), // 2.0: the invoice it was moved to, in the same operation
    at: z.number().int(),
  }),
  // 1.1.0. The provider's document, whole (absolute values like every event here), by (system, external id): the
  // first one creates the invoice, the next ones replace it. A mirror never takes a number: `number` stays 0.
  InvoiceMirrored: z.object({
    source: z.string(), // 'stripe' | 'manual'
    mirror_key: z.string().min(1), // `${system}:${external_id}`
    external_refs: z.string(), // JSON array, serialized
    customer_id: z.string().min(1),
    customer_name: z.string(),
    currency: z.string().length(3),
    lines: z.string(),
    subtotal_cents: z.number().int(),
    tax_cents: z.number().int(),
    total_cents: z.number().int(),
    amount_paid_cents: z.number().int(), // from the payment entries, not from the provider
    status: InvoiceStatus,
    document_date: z.string().optional(), // 2.0; the four days are absent when there is none
    due_date: z.string().optional(),
    paid_date: z.string().optional(),
    void_date: z.string().optional(),
    issued_at: z.number().int().optional(), // the four before 2.0, epoch millis, 0 = none
    due_at: z.number().int().optional(),
    paid_at: z.number().int().optional(),
    voided_at: z.number().int().optional(),
    provider_updated_at: z.number().int(),
    metadata: z.string(),
    short_id: z.string().min(1),
    created_at: z.number().int(),
    at: z.number().int(),
  }),
  // 1.1.0. Where the invoice stands with a tax system. Only changed through `invoice.fiscal_update`.
  InvoiceFiscalChanged: z.object({
    status: z.string(), // FISCAL_STATUSES
    system: z.string(),
    external_id: z.string(),
    message: z.string(),
    at: z.number().int(),
  }),
})

/**
 * 1.2.0. An organization's numbering series, and the claims that keep numbers unique. One aggregate, many streams:
 * `numbering-settings` holds the series; one stream per (series key, counter) serializes who takes that number; one per
 * external number serializes who holds it.
 */
export const NumberingEvents = defineAggregate('numbering', {
  NumberingConfigured: z.object({
    prefix: z.string(), // 3 characters, A-Z 0-9
    digits: z.number().int(),
    yearly: z.boolean(),
    next: z.number().int(), // the counter `next_key` starts from
    next_key: z.string(), // the series key `next` applies to (prefix + year when yearly)
    time_zone: z.string().optional(), // before 2.0; read by nothing now: the year is the `document_date`'s
    at: z.number().int(),
  }),
  NumberingCleared: z.object({ at: z.number().int() }),
  NumberClaimed: z.object({ invoice_id: z.string().min(1), series_key: z.string(), number: z.number().int(), claim_id: z.string().optional(), at: z.number().int() }),
  NumberReleased: z.object({ invoice_id: z.string().min(1), at: z.number().int() }),
  // `invoice_version` (1.2.1): the version of the invoice's stream the claiming write emits at. While the stream is still
  // there, that write is in flight. Absent from claims written before.
  ExternalNumberClaimed: z.object({ external_number: z.string().min(1), invoice_id: z.string().min(1), invoice_version: z.number().int().optional(), claim_id: z.string().optional(), at: z.number().int() }),
  // 2.0, fencing. Written at the version a claim was made at, right before the write the claim is for: if the lease ran out
  // and another writer took the claim over, the stream has moved and this append is refused, so the write does not happen.
  // It also starts the lease again. Read like the claim it confirms.
  NumberConfirmed: z.object({ invoice_id: z.string().min(1), series_key: z.string(), number: z.number().int(), claim_id: z.string().optional(), at: z.number().int() }),
  ExternalNumberConfirmed: z.object({ external_number: z.string().min(1), invoice_id: z.string().min(1), invoice_version: z.number().int().optional(), claim_id: z.string().optional(), at: z.number().int() }),
  // 2.0. `claim_id` tells two writers of one invoice apart: a claim is given back, or confirmed, only by the writer that made it.
  // A finalize or a set that failed gives its external number back at once.
  ExternalNumberReleased: z.object({ external_number: z.string().min(1), invoice_id: z.string().min(1), at: z.number().int() }),
})

export const FISCAL_STATUSES = ['not_submitted', 'queued', 'submitted', 'accepted', 'rejected', 'cancelled'] as const
export type FiscalStatus = (typeof FISCAL_STATUSES)[number]
// 2.1. Where a refund stands (defined with the wire types, so the client does not load this module).
export { REFUND_STATUSES, type RefundStatus } from './types.js'

/**
 * 2.1. One stream per refund id, claimed once for good by the first invoice that records it (expected version 0, which
 * only one writer wins): a provider's refund belongs to one charge, so two invoices never both hold it.
 */
export const RefundIdEvents = defineAggregate('refund_id', {
  RefundIdClaimed: z.object({ refund_id: z.string().min(1), invoice_id: z.string().min(1), payment_id: z.string().min(1), at: z.number().int() }),
})
export const INVOICE_SOURCES = ['local', 'stripe', 'manual'] as const
export type InvoiceSource = (typeof INVOICE_SOURCES)[number]

/**
 * The transaction ledger — one stream (and one read-model row) PER money movement,
 * unlike the invoice's cached `amount_paid`. A payment emits BOTH `PaymentRecorded`
 * (on the invoice, to keep its balance/status fast) AND `TransactionRecorded` (here,
 * a durable per-payment record). Since 2.1 a refund adds rows too, append-only: `refund` (amount negative) when it
 * succeeds, and `refund_reversal` (amount positive) when a succeeded refund then fails or is canceled; it may succeed
 * again, which is another `refund`. Each row is written once and never changed, so a reader that has seen one sees the
 * change as a new row. The invoice's `InvoicePaymentRefundRecorded` decides; these rows follow it. 'adjustment' is not used.
 */
export const TransactionKind = z.enum(['payment', 'refund', 'refund_reversal', 'adjustment'])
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
    payment_id: z.string().optional(), // 1.1.0
    document_date: z.string().optional(), // 2.0: the day of the payment; before it, the day of `at`
    refund_id: z.string().optional(), // 2.1: kinds 'refund' and 'refund_reversal'
    at: z.number().int(),
  }),
})
