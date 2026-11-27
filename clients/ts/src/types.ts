import type { FiscalStatus, InvoiceSource, InvoiceStatus } from './events.js'
export type { FiscalStatus, InvoiceSource, InvoiceStatus } from './events.js'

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
  issued_at: number // 0 while draft
  due_at: number // 0 = none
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

/** `unpaid`, `partially_paid`, `paid`; `not_due` for a draft and a void invoice. Derived, never stored. */
export type PaymentStatus = 'unpaid' | 'partially_paid' | 'paid' | 'not_due'

export interface Fiscal {
  status: FiscalStatus
  system: string | null
  external_id: string | null
  message: string | null
  updated_at: number
}

/** One payment on an invoice, as `GET /invoices/:ref` lists them. */
export interface InvoicePayment {
  payment_id: string
  amount_cents: number
  currency: string
  method: string | null
  reference: string | null
  paid_at: number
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
  amount_paid_cents: number
  /** total_cents − amount_paid_cents (0 for draft/void semantics aside). */
  balance_cents: number
  issued_at: number | null
  due_at: number | null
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
   * The number as printed: `BSF2026000000148` in a series, `7` without one, the external number when the invoice has one.
   * `null` while a draft. `number` is the series' counter (`null` when the number is the external one).
   */
  number_text: string | null
  /** A number given by another system (an e-Fatura portal, say), up to 64 characters. Unique among non-void invoices. */
  external_number: string | null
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
  /** @deprecated Read `issued_at`. */
  issuedAt: number | null
  /** @deprecated Read `due_at`. */
  dueAt: number | null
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
  /** A number from another system; the invoice keeps it and takes none from the series at finalize. */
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
  /** Epoch millis; defaults to now server-side. */
  issued_at?: number
  /** Epoch millis; 0/omitted = no due date. */
  due_at?: number
  /** The number another system gave it. Then it is the invoice's number and the series does not advance. */
  external_number?: string
  /** @deprecated Send `issued_at`. */
  issuedAt?: number
  /** @deprecated Send `due_at`. */
  dueAt?: number
}

export interface RecordPaymentInput {
  amount_cents?: number
  method?: string
  reference?: string
  /** The pay record this settles. Idempotency key: the same id twice changes nothing. */
  payment_id?: string
  /** @deprecated Send `amount_cents`. */
  amountCents?: number
}

export interface ListInvoicesOptions {
  limit?: number
  offset?: number
  status?: string
  /** One or several (an array is sent comma-separated). */
  payment_status?: PaymentStatus | PaymentStatus[]
  /** Unpaid or partially paid, with a due date in the past. */
  overdue?: boolean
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
  issued_at: number
  due_at?: number
  paid_at?: number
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

/** An organization's numbering series. `number_text` is `${prefix}${issue year}${counter, zero-padded to digits}`. */
export interface Numbering {
  prefix: string
  digits: number
  yearly: boolean
  /** IANA name (`Europe/Istanbul`); `UTC` when none is set. The year in the number and the yearly reset follow the issue date in it. */
  time_zone: string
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
  /** true: the counter restarts each calendar year (of the issue date). */
  yearly: boolean
  /** IANA name. Omitted: stays as it was (UTC if never set). */
  time_zone?: string
  /** The counter to continue from (this year's, when yearly). Omitted: the series continues where it is. It can only go forward. */
  next?: number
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
  created_at: number
  updated_at: number
}

export interface TransactionDto {
  id: string
  invoice_id: string
  invoice_number: number
  customer_id: string
  customer_name: string | null
  kind: string
  amount_cents: number
  currency: string
  method: string | null
  reference: string | null
  payment_id: string | null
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
