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

// ── REST DTOs (camelCase) ─────────────────────────────────────────────────────

export interface InvoiceLine {
  description: string
  /** May be fractional (e.g. hours). */
  quantity: number
  /** Unit price in integer cents. */
  unitPriceCents: number
  /** quantity × unitPriceCents, rounded to cents. */
  amountCents: number
  /** Optional catalog product reference. */
  productId: string | null
}

export interface Invoice {
  id: string
  shortId: string
  /** Per-org invoice number; `null` while draft. */
  number: number | null
  status: InvoiceStatus
  customerId: string
  customerName: string | null
  currency: string
  lines: InvoiceLine[]
  subtotalCents: number
  totalCents: number
  amountPaidCents: number
  /** totalCents − amountPaidCents (0 for draft/void semantics aside). */
  balanceCents: number
  issuedAt: number | null
  dueAt: number | null
  createdAt: number
  updatedAt: number
}

/** A line as supplied by the caller (amountCents is computed server-side). */
export interface InvoiceLineInput {
  description: string
  quantity: number
  unitPriceCents: number
  productId?: string
}

export interface CreateInvoiceInput {
  customerId: string
  currency: string
  lines: InvoiceLineInput[]
}

export interface UpdateInvoiceInput {
  customerId?: string
  lines?: InvoiceLineInput[]
}

export interface FinalizeInvoiceInput {
  /** Epoch millis; defaults to now server-side. */
  issuedAt?: number
  /** Epoch millis; 0/omitted = no due date. */
  dueAt?: number
}

export interface RecordPaymentInput {
  amountCents: number
  method?: string
  reference?: string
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

export interface Transaction {
  id: string
  invoiceId: string
  invoiceNumber: number
  customerId: string
  customerName: string | null
  kind: string
  amountCents: number
  currency: string
  method: string | null
  reference: string | null
  createdAt: number
}
