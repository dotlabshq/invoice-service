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
    // 1.2.0. `number` is the counter of the series (0 when the number is the external one); `number_text` is the number as
    // printed (`BSF2026000000148`, `7`, or the external number); `series_key` says which counter `number` belongs to.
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
    at: z.number().int(),
  }),
  InvoiceVoided: z.object({
    reason: z.string(),
    at: z.number().int(),
  }),
  // 1.2.1. The number another system gave an invoice that was already issued (the e-Arşiv / GİB portal's), set once.
  // `number`, `number_text` and the series are not touched.
  InvoiceExternalNumberSet: z.object({
    external_number: z.string().min(1),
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
    issued_at: z.number().int(),
    due_at: z.number().int(), // 0 = none
    paid_at: z.number().int(), // 0 = none
    voided_at: z.number().int(), // 0 = none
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
    time_zone: z.string().optional(), // IANA name; absent = UTC. The year in the number and the yearly reset follow it
    at: z.number().int(),
  }),
  NumberingCleared: z.object({ at: z.number().int() }),
  NumberClaimed: z.object({ invoice_id: z.string().min(1), series_key: z.string(), number: z.number().int(), at: z.number().int() }),
  NumberReleased: z.object({ invoice_id: z.string().min(1), at: z.number().int() }),
  // `invoice_version` (1.2.1): the version of the invoice's stream the claiming write emits at. While the stream is still
  // there, that write is in flight. Absent from claims written before.
  ExternalNumberClaimed: z.object({ external_number: z.string().min(1), invoice_id: z.string().min(1), invoice_version: z.number().int().optional(), at: z.number().int() }),
})

export const FISCAL_STATUSES = ['not_submitted', 'queued', 'submitted', 'accepted', 'rejected', 'cancelled'] as const
export type FiscalStatus = (typeof FISCAL_STATUSES)[number]
export const INVOICE_SOURCES = ['local', 'stripe', 'manual'] as const
export type InvoiceSource = (typeof INVOICE_SOURCES)[number]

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
    payment_id: z.string().optional(), // 1.1.0
    at: z.number().int(),
  }),
})
