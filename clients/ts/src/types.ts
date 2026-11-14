import type { InvoiceStatus } from './events.js'
export type { InvoiceStatus } from './events.js'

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
  /** @deprecated Send `customer_id`. */
  customerId?: string
}

export interface UpdateInvoiceInput {
  customer_id?: string
  lines?: InvoiceLineInput[]
  /** @deprecated Send `customer_id`. */
  customerId?: string
}

export interface FinalizeInvoiceInput {
  /** Epoch millis; defaults to now server-side. */
  issued_at?: number
  /** Epoch millis; 0/omitted = no due date. */
  due_at?: number
  /** @deprecated Send `issued_at`. */
  issuedAt?: number
  /** @deprecated Send `due_at`. */
  dueAt?: number
}

export interface RecordPaymentInput {
  amount_cents?: number
  method?: string
  reference?: string
  /** @deprecated Send `amount_cents`. */
  amountCents?: number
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
