import type { DocumentDate } from '@baseworks/core/document-date'
import type { FiscalStatus, InvoiceSource, InvoiceStatus } from './events.js'
export type { DocumentDate } from '@baseworks/core/document-date'
export type { FiscalStatus, InvoiceSource, InvoiceStatus } from './events.js'

/**
 * 2.1. Where a refund stands. Only `succeeded` counts in `refunded_cents`; `pending` and `succeeded` count against the
 * payment. `succeeded`, `failed` and `canceled` are final: `pending` never overwrites one, and between them the last write wins.
 */
export const REFUND_STATUSES = ['pending', 'succeeded', 'failed', 'canceled'] as const
export type RefundStatus = (typeof REFUND_STATUSES)[number]

// ── read-model row (snake_case — foldbase read_invoices table) ────────────────

export interface InvoiceRow {
  id: string
  short_id: string
  number: number // 0 while draft
  status: InvoiceStatus
  customer_id: string
  customer_name: string
  currency: string
  lines: string // JSON string
  subtotal_cents: number
  total_cents: number
  amount_paid_cents: number
  // Before 2.0 (epoch millis): what rows folded from old events hold. Newer rows hold the days below.
  issued_at: number | null // 0 while draft
  due_at: number | null // 0 = none
  created_at: number
  updated_at: number
  // 1.1.0: NULL on rows written before it (read as `local`, no refs, `{}`, no tax, no fiscal state).
  source: string | null
  mirror_key: string | null
  external_refs: string | null // JSON array
  metadata: string | null // JSON object
  tax_cents: number | null
  paid_at: number | null
  voided_at: number | null
  provider_updated_at: number | null
  fiscal_status: string | null
  fiscal_system: string | null
  fiscal_external_id: string | null
  fiscal_message: string | null
  fiscal_updated_at: number | null
  // 1.2.0
  number_text: string | null
  series_key: string | null
  external_number: string | null
  // 2.0: calendar days `YYYY-MM-DD`
  document_date: string | null
  due_date: string | null
  paid_date: string | null
  void_date: string | null
  void_reason: string | null
  // 2.1: NULL on rows that never had a refund (read as 0, none, [])
  refunded_cents: number | null
  refunds: string | null // JSON array of InvoiceRefundEntry
}

/** A refund's money movement as the invoice row holds it (2.1): one ledger row each, written once. */
export interface InvoiceRefundMovement {
  kind: 'refund' | 'refund_reversal'
  document_date: string
  /** When it was recorded (epoch millis): the ledger row's `created_at`. */
  recorded_at: number
}

/** One refund as the invoice row holds it (2.1). `amount_cents` is positive. */
export interface InvoiceRefundEntry {
  refund_id: string
  payment_id: string
  amount_cents: number
  status: RefundStatus
  document_date: string
  /** First recorded (epoch millis). */
  created_at: number
  /** Last changed (epoch millis). */
  updated_at: number
  /** Its ledger rows: a `refund` each time it succeeds, a `refund_reversal` each time a succeeded refund fails or is canceled. */
  movements?: InvoiceRefundMovement[]
}

// ── REST DTOs (snake_case, as every service in the realm speaks: ADR-0003) ───
//
// Until 0.3.0 the wire was camelCase. The service now answers snake_case only;
// this client puts the old camelCase names back on what it returns, as
// non-enumerable properties (readable, but `JSON.stringify` and
// `toEqual` do not see them), so a caller that has not moved still builds and
// runs. Every such name is marked @deprecated and listed in the README.

export interface InvoiceLineDto {
  description: string
  /** May be fractional (e.g. hours). */
  quantity: number
  /** Unit price in integer cents. */
  unit_price_cents: number
  /** quantity × unit_price_cents, rounded to cents. */
  amount_cents: number
  /** Optional catalog product reference. */
  product_id: string | null
}

export interface InvoiceLineDeprecated {
  /** @deprecated Read `unit_price_cents`. */
  unitPriceCents: number
  /** @deprecated Read `amount_cents`. */
  amountCents: number
  /** @deprecated Read `product_id`. */
  productId: string | null
}
export type InvoiceLine = InvoiceLineDto & InvoiceLineDeprecated

/** A reference to the same document in another system. At most 10 per invoice. */
export interface ExternalRef {
  system: string
  id: string
  number?: string
  url?: string
  pdf_url?: string
  account_id?: string
  livemode?: boolean
}

export type Metadata = Record<string, string | number | boolean | null>

/** `unpaid`, `partially_paid`, `paid`; `not_due` for a draft and a void invoice. Derived, never stored. A refund does not change it. */
export type PaymentStatus = 'unpaid' | 'partially_paid' | 'paid' | 'not_due'
export const PAYMENT_STATUSES = ['unpaid', 'partially_paid', 'paid', 'not_due'] as const satisfies readonly PaymentStatus[]

/**
 * 2.1. What of the invoice's payments was given back: `none`; `refunded` once the succeeded refunds reach the amount paid
 * (for a paid invoice, the larger of the linked payments and the total: a mirror the provider calls paid was paid in
 * full, even while only part of it is linked); `partially_refunded` between. Derived on every read, never stored.
 */
export type InvoiceRefundStatus = 'none' | 'partially_refunded' | 'refunded'
export const INVOICE_REFUND_STATUSES = ['none', 'partially_refunded', 'refunded'] as const satisfies readonly InvoiceRefundStatus[]

export interface Fiscal {
  status: FiscalStatus
  system: string | null
  external_id: string | null
  message: string | null
  updated_at: number
}

/** One refund of a payment, as `GET /invoices/:ref` lists them under the payment (2.1). */
export interface InvoiceRefund {
  refund_id: string
  /** Positive: what was (or is being) given back. */
  amount_cents: number
  status: RefundStatus
  document_date: DocumentDate
  created_at: number
  updated_at: number
}

/** One payment on an invoice, as `GET /invoices/:ref` lists them. */
export interface InvoicePayment {
  payment_id: string
  amount_cents: number
  currency: string
  method: string | null
  reference: string | null
  /** The day of the payment. */
  document_date: DocumentDate
  /** When it was recorded (epoch millis): audit and the order inside one day. */
  created_at: number
  /** 2.1: the sum of its succeeded refunds. */
  refunded_cents: number
  /** 2.1: every refund of it, whatever its status, by (document_date, created_at, refund_id). */
  refunds: InvoiceRefund[]
}

export interface InvoiceDto {
  id: string
  short_id: string
  /** Per-org invoice number; `null` while draft. */
  number: number | null
  status: InvoiceStatus
  customer_id: string
  customer_name: string | null
  currency: string
  lines: InvoiceLineDto[]
  subtotal_cents: number
  total_cents: number
  /** Not reduced by a refund. */
  amount_paid_cents: number
  /** total_cents − amount_paid_cents (0 for draft/void semantics aside). Not raised by a refund. */
  balance_cents: number
  /** 2.1: the sum of the succeeded refunds of its payments; 0 for an invoice that has none. */
  refunded_cents: number
  /** 2.1: `none`, `partially_refunded` or `refunded`. `payment_status` is not changed by a refund. */
  refund_status: InvoiceRefundStatus
  /** The invoice date (calendar day); `null` while a draft. Every period, number and list window follows it. */
  document_date: DocumentDate | null
  due_date: DocumentDate | null
  /** The day of the payment that settled it; `null` unless paid (and for a mirror paid with no date and no payment). */
  paid_date: DocumentDate | null
  void_date: DocumentDate | null
  void_reason: string | null
  created_at: number
  updated_at: number
  /** `local` (made here), `stripe`, `manual` (entered from a document issued elsewhere). Old invoices are `local`. */
  source: InvoiceSource
  external_refs: ExternalRef[]
  metadata: Metadata
  tax_cents: number
  payment_status: PaymentStatus
  fiscal: Fiscal | null
  /**
   * The internal number as printed: `BSF2026000000148` in a series, `7` without one. `null` while a draft and for a
   * mirror. (An invoice finalized with an external number before 2.0 took no internal one: `number` is `null` and this
   * holds that external number.)
   */
  number_text: string | null
  /** A number given by another system (an e-Fatura portal, say), up to 64 characters. Unique among the invoices that hold one. */
  external_number: string | null
  /** Read only: `external_number` if there is one, else `number_text`. */
  display_number: string | null
  /** Only `GET /invoices/:ref` includes the payments. */
  payments?: InvoicePayment[]
}

export interface InvoiceDeprecated {
  /** @deprecated Read `short_id`. */
  shortId: string
  /** @deprecated Read `customer_id`. */
  customerId: string
  /** @deprecated Read `customer_name`. */
  customerName: string | null
  /** @deprecated Read `subtotal_cents`. */
  subtotalCents: number
  /** @deprecated Read `total_cents`. */
  totalCents: number
  /** @deprecated Read `amount_paid_cents`. */
  amountPaidCents: number
  /** @deprecated Read `balance_cents`. */
  balanceCents: number
  /** @deprecated Read `created_at`. */
  createdAt: number
  /** @deprecated Read `updated_at`. */
  updatedAt: number
}
export type Invoice = Omit<InvoiceDto, 'lines'> & { lines: InvoiceLine[] } & InvoiceDeprecated

/** A line as supplied by the caller (amount_cents is computed server-side). */
export interface InvoiceLineInput {
  description: string
  quantity: number
  /** Integer cents. */
  unit_price_cents?: number
  product_id?: string
  /** @deprecated Send `unit_price_cents`. */
  unitPriceCents?: number
  /** @deprecated Send `product_id`. */
  productId?: string
}

export interface CreateInvoiceInput {
  /** A customers-service ref: id, short id or external id. */
  customer_id?: string
  currency: string
  lines: InvoiceLineInput[]
  metadata?: Metadata
  /** A number from another system; the invoice keeps it beside the internal number it gets at finalize. */
  external_number?: string
  /** @deprecated Send `customer_id`. */
  customerId?: string
}

export interface UpdateInvoiceInput {
  customer_id?: string
  lines?: InvoiceLineInput[]
  /** Replaces the invoice's metadata. */
  metadata?: Metadata
  /** Sets (or, with null, clears) the external number of a draft. */
  external_number?: string | null
  /** @deprecated Send `customer_id`. */
  customerId?: string
}

export interface FinalizeInvoiceInput {
  /** `YYYY-MM-DD`; defaults to today (UTC) server-side; a future date is refused. */
  document_date?: DocumentDate | string
  /** `YYYY-MM-DD`; omitted = no due date. */
  due_date?: DocumentDate | string
  /** The number another system gave it, kept beside the internal number. */
  external_number?: string
  /** @deprecated Send `document_date`. Epoch millis, read as its UTC day; not together with `document_date`. */
  issued_at?: number
  /** @deprecated Send `due_date`. Epoch millis, read as its UTC day (0 = none); not together with `due_date`. */
  due_at?: number
  /** @deprecated Send `document_date`. */
  issuedAt?: number
  /** @deprecated Send `due_date`. */
  dueAt?: number
}

export interface RecordPaymentInput {
  amount_cents?: number
  method?: string
  reference?: string
  /** The pay record this settles. Idempotency key: the same id twice changes nothing. */
  payment_id?: string
  /** The day of the payment, `YYYY-MM-DD`; defaults to today (UTC); a future date is refused. */
  document_date?: DocumentDate | string
  /** @deprecated Send `amount_cents`. */
  amountCents?: number
}

/** `PUT /invoices/:ref/payments/:payment_id/refunds/:refund_id` (2.1). The same body again writes nothing. */
export interface RecordRefundInput {
  /** Positive integer cents. A refund's amount does not change. */
  amount_cents: number
  status: RefundStatus
  /** The day of the refund, `YYYY-MM-DD`; defaults to today (UTC) when first recorded, and is kept after; a future date is refused. */
  document_date?: DocumentDate | string
}

export interface VoidInvoiceInput {
  /** `YYYY-MM-DD`; defaults to today (UTC); a future date is refused. */
  void_date?: DocumentDate | string
}

/** The `from` / `to` window of a list: calendar days, both included, compared with `document_date`. */
export interface DocumentDateRangeInput {
  from?: DocumentDate | string
  to?: DocumentDate | string
}

export interface ListInvoicesOptions {
  /** Only invoices dated this day or later (`document_date`); drafts have no date and are left out. */
  from?: DocumentDate | string
  /** Only invoices dated this day or earlier. */
  to?: DocumentDate | string
  limit?: number
  offset?: number
  status?: string
  /** One or several (an array is sent comma-separated). */
  payment_status?: PaymentStatus | PaymentStatus[]
  /** Unpaid or partially paid, with a due date before today (UTC). Never a paid invoice, refunded or not. */
  overdue?: boolean
  /** 2.1: one or several (an array is sent comma-separated). */
  refund_status?: InvoiceRefundStatus | InvoiceRefundStatus[]
  source?: InvoiceSource
  fiscal_status?: FiscalStatus
  customer_id?: string
  /** Exact. */
  external_number?: string
}

/** The provider's whole document, for `PUT /invoices/mirror`. */
export interface MirrorInvoiceInput {
  source: 'stripe' | 'manual'
  external_ref: ExternalRef
  customer_id: string
  currency: string
  lines: Array<{ description: string; quantity: number; unit_price_cents: number; amount_cents: number; product_id?: string }>
  subtotal_cents: number
  tax_cents: number
  total_cents: number
  status: 'finalized' | 'paid' | 'void'
  /** The provider's invoice date, `YYYY-MM-DD`. Required (unless the deprecated `issued_at` is sent). */
  document_date?: DocumentDate | string
  due_date?: DocumentDate | string
  paid_date?: DocumentDate | string
  void_date?: DocumentDate | string
  /** @deprecated Send `document_date`. Epoch millis, read as its UTC day; never together with the new name. */
  issued_at?: number
  /** @deprecated Send `due_date`. */
  due_at?: number
  /** @deprecated Send `paid_date`. */
  paid_at?: number
  /** @deprecated Send `void_date`. */
  voided_at?: number
  /** The provider's own "updated" time: an upsert older than what is stored is ignored. */
  provider_updated_at: number
  metadata?: Metadata
}

export interface MirrorResult {
  invoice: Invoice
  /** True when this call created the invoice. */
  created: boolean
  /** True when the document was older than the one stored and was ignored. */
  stale?: boolean
}

/** An organization's numbering series. `number_text` is `${prefix}${year of document_date}${counter, zero-padded to digits}`. */
export interface Numbering {
  prefix: string
  digits: number
  yearly: boolean
  /** The counter the next invoice finalized now would get. */
  next: number
  /** What that number would read, for the current year. */
  next_text: string
  updated_at: number
}

export interface NumberingInput {
  /** 3 uppercase letters or digits. */
  prefix: string
  /** 1 to 12; 9 for e-Fatura. */
  digits: number
  /** true: the counter restarts each calendar year (of `document_date`). */
  yearly: boolean
  /** @deprecated Accepted and ignored in 2.0, to be removed: the year is that of `document_date`, a calendar day. */
  time_zone?: string
  /** The counter to continue from (this year's, when yearly). Omitted: the series continues where it is. It can only go forward. */
  next?: number
  /** Which year's series `next` applies to, for a yearly series. Default: the current year (UTC). */
  year?: number
}

export interface FiscalInput {
  status: FiscalStatus
  system?: string
  external_id?: string
  message?: string
}

// ── transactions (the ledger) ─────────────────────────────────────────────────

export interface TransactionRow {
  id: string
  invoice_id: string
  invoice_number: number
  customer_id: string
  customer_name: string
  kind: string
  amount_cents: number
  currency: string
  method: string
  reference: string
  payment_id: string | null
  /** 2.0; NULL on rows folded from older events (the day of `created_at`). */
  document_date: string | null
  /** 2.1, kinds `refund` and `refund_reversal`. */
  refund_id: string | null
  created_at: number
  updated_at: number
}

export interface TransactionDto {
  id: string
  invoice_id: string
  invoice_number: number
  customer_id: string
  customer_name: string | null
  /** `payment`; 2.1: `refund` (a refund succeeded, amount negative) or `refund_reversal` (a succeeded refund failed or was canceled, amount positive). */
  kind: string
  amount_cents: number
  currency: string
  method: string | null
  reference: string | null
  /** For a refund: the payment it gives back. */
  payment_id: string | null
  /** 2.1: the refund's id, for `refund` and `refund_reversal`; null for a payment. */
  refund_id: string | null
  /** The day of the payment (or refund). */
  document_date: DocumentDate
  created_at: number
}

export interface TransactionDeprecated {
  /** @deprecated Read `invoice_id`. */
  invoiceId: string
  /** @deprecated Read `invoice_number`. */
  invoiceNumber: number
  /** @deprecated Read `customer_id`. */
  customerId: string
  /** @deprecated Read `customer_name`. */
  customerName: string | null
  /** @deprecated Read `amount_cents`. */
  amountCents: number
  /** @deprecated Read `created_at`. */
  createdAt: number
}
export type Transaction = TransactionDto & TransactionDeprecated
