import { newNamesOnFinalize, newNamesOnLines, newNamesOnPayment, oldNamesOnInvoice, oldNamesOnTransaction } from './compat.js'
import type {
  Invoice,
  ListInvoicesOptions,
  MirrorInvoiceInput,
  MirrorResult,
  FiscalInput,
  Numbering,
  NumberingInput,
  Transaction,
  CreateInvoiceInput,
  UpdateInvoiceInput,
  FinalizeInvoiceInput,
  RecordPaymentInput,
  RecordRefundInput,
  VoidInvoiceInput,
  DocumentDateRangeInput,
} from './types.js'

export { INVOICE_REFUND_STATUSES, PAYMENT_STATUSES, REFUND_STATUSES } from './types.js'
export type {
  Invoice,
  InvoiceRow,
  InvoiceDto,
  InvoiceLine,
  InvoiceLineDto,
  InvoiceDeprecated,
  ExternalRef,
  Fiscal,
  FiscalInput,
  FiscalStatus,
  InvoicePayment,
  InvoiceRefund,
  InvoiceRefundEntry,
  InvoiceRefundMovement,
  InvoiceRefundStatus,
  RecordRefundInput,
  RefundStatus,
  InvoiceSource,
  ListInvoicesOptions,
  Metadata,
  MirrorInvoiceInput,
  MirrorResult,
  Numbering,
  NumberingInput,
  PaymentStatus,
  InvoiceLineDeprecated,
  TransactionDeprecated,
  InvoiceLineInput,
  InvoiceStatus,
  Transaction,
  TransactionDto,
  TransactionRow,
  CreateInvoiceInput,
  UpdateInvoiceInput,
  FinalizeInvoiceInput,
  RecordPaymentInput,
  VoidInvoiceInput,
  DocumentDateRangeInput,
  DocumentDate,
} from './types.js'

export interface InvoiceClientOptions {
  /** Base URL of invoice-service (resolved by the SDK, e.g. INVOICE_SERVICE_URL). */
  base_url?: string
  /** Bearer token — the caller's token (a service forwards its request's `realm_token`). */
  token?: string
  /** Active org id — sent as X-Org-Id (invoices are org-scoped, tenant = org). */
  org_id?: string
  /** @deprecated Read `base_url`. Accepted until the last caller has moved. */
  baseUrl?: string
  /** @deprecated Read `org_id`. Accepted until the last caller has moved. */
  orgId?: string
  /** Injectable fetch (tests / non-global environments). */
  fetch?: typeof fetch
}

/** Thrown on any non-2xx response from invoice-service. */
export class InvoiceError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code)
    this.name = 'InvoiceError'
  }
}

/** Minimal ApiClient shape — structurally compatible with @baseworks/cli. */
export interface HttpClient {
  api<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<T>
  get<T>(path: string, headers?: Record<string, string>): Promise<T>
  post<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  patch<T>(path: string, body: unknown, headers?: Record<string, string>): Promise<T>
  del<T>(path: string, headers?: Record<string, string>): Promise<T>
}

/**
 * Typed HTTP client for invoice-service. Thin wrapper over the REST surface; the
 * service validates + owns the ledger math. Every call carries the org id
 * (X-Org-Id) — invoices are per-org, and the identity JWT is org-less (ADR-009).
 */
/**
 * Paths here are the service's own — `/invoices`, not `/v1/invoices`. A gateway
 * publishes the service at `/v1/<name>` and strips that prefix (ADR-042 §4), so
 * the client says what the service serves and `baseUrl` says where it is.
 */
export class InvoiceClient {
  private readonly root: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: InvoiceClientOptions) {
    const base = opts.base_url ?? opts.baseUrl // deprecated spelling, read until the last caller has moved
    if (!base) throw new Error('InvoiceClient needs base_url')
    this.root = base.replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  withOrg(orgId: string): InvoiceClient {
    return new InvoiceClient({ ...this.opts, org_id: orgId, orgId }) // orgId: deprecated spelling, kept in step
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    const org = this.opts.org_id ?? this.opts.orgId // deprecated spelling, read until the last caller has moved
    if (org) h['X-Org-Id'] = org
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.root}${path}`, {
      method,
      headers: this.headers(body !== undefined, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    if (res.status === 204) return null as T
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : undefined
    if (!res.ok) {
      const e = (data ?? {}) as { error?: string | { code?: string; message?: string }; message?: string }
      const code = typeof e.error === 'string' ? e.error : e.error?.code ?? 'error'
      const msg = typeof e.error === 'object' ? e.error?.message : e.message
      throw new InvoiceError(res.status, code, msg)
    }
    return data as T
  }

  /** Generic ApiClient (get/post/patch/del) — used by the CLI plugin. */
  get http(): HttpClient {
    return {
      api: this.api.bind(this),
      get: <T>(p: string, h?: Record<string, string>) => this.api<T>('GET', p, undefined, h),
      post: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('POST', p, b, h),
      patch: <T>(p: string, b: unknown, h?: Record<string, string>) => this.api<T>('PATCH', p, b, h),
      del: <T>(p: string, h?: Record<string, string>) => this.api<T>('DELETE', p, undefined, h),
    }
  }

  // ── invoices ──────────────────────────────────────────────────────────────

  async list(opts: ListInvoicesOptions = {}): Promise<Invoice[]> {
    return (await this.listPage(opts)).invoices
  }
  /** One page and `next_offset` (null on the last page): pass it back as `offset` to read on. */
  async listPage(opts: ListInvoicesOptions = {}): Promise<{ invoices: Invoice[]; next_offset?: number | null }> {
    const q = new URLSearchParams()
    if (opts.from !== undefined) q.set('from', opts.from)
    if (opts.to !== undefined) q.set('to', opts.to)
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.offset !== undefined) q.set('offset', String(opts.offset))
    if (opts.status) q.set('status', opts.status)
    if (opts.payment_status) q.set('payment_status', [opts.payment_status].flat().join(','))
    if (opts.overdue !== undefined) q.set('overdue', String(opts.overdue))
    if (opts.refund_status) q.set('refund_status', [opts.refund_status].flat().join(','))
    if (opts.source) q.set('source', opts.source)
    if (opts.fiscal_status) q.set('fiscal_status', opts.fiscal_status)
    if (opts.customer_id) q.set('customer_id', opts.customer_id)
    if (opts.external_number) q.set('external_number', opts.external_number)
    const qs = q.toString()
    const { invoices, next_offset } = await this.api<{ invoices: Invoice[]; next_offset?: number | null }>('GET', `/invoices${qs ? `?${qs}` : ''}`)
    return { invoices: invoices.map(oldNamesOnInvoice), next_offset }
  }
  async get(ref: string): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('GET', `/invoices/${ref}`)
    return oldNamesOnInvoice(invoice)
  }
  async create(input: CreateInvoiceInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', '/invoices', newNamesOnLines(input))
    return oldNamesOnInvoice(invoice)
  }
  async update(ref: string, input: UpdateInvoiceInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('PATCH', `/invoices/${ref}`, newNamesOnLines(input))
    return oldNamesOnInvoice(invoice)
  }
  /**
   * Keep the provider's document (Stripe's invoice, a hand-entered one) as this invoice: creates it or replaces it by
   * `external_ref` (system + id). An older document than the one stored is ignored (`stale`). Needs `invoice.mirror`.
   */
  async mirror(input: MirrorInvoiceInput): Promise<MirrorResult> {
    const r = await this.api<MirrorResult>('PUT', '/invoices/mirror', input)
    return { ...r, invoice: oldNamesOnInvoice(r.invoice) }
  }
  /** The organization's numbering series; `null` while it has none (invoices are numbered 1, 2, 3). */
  async getNumbering(): Promise<Numbering | null> {
    return (await this.api<{ numbering: Numbering | null }>('GET', '/settings/numbering')).numbering
  }
  /** Set the series (`BSF` + issue year + a counter of `digits`). Needs `invoice.configure`. Never renumbers a finalized invoice. */
  async setNumbering(input: NumberingInput): Promise<Numbering> {
    return (await this.api<{ numbering: Numbering }>('PUT', '/settings/numbering', input)).numbering
  }
  /** Back to 1, 2, 3 for what is finalized from now on. Needs `invoice.configure`. */
  async clearNumbering(): Promise<void> {
    await this.api('DELETE', '/settings/numbering')
  }
  /** Record where the invoice stands with a tax system. Needs `invoice.fiscal_update`; nothing is sent to any tax system. */
  async setFiscal(ref: string, input: FiscalInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('PUT', `/invoices/${ref}/fiscal`, input)
    return oldNamesOnInvoice(invoice)
  }
  /**
   * Set or change the number another system gave an issued invoice (finalized, paid or void; the e-Arşiv / GİB portal's).
   * The same number again changes nothing; one another invoice holds is `409 external_number_taken`. A draft is
   * `409 use_update`. Needs `invoice.fiscal_update`.
   * `from_invoice_id` MOVES the number from that void invoice to this one in one operation (nobody can take it in between;
   * `409 from_not_void`, `409 from_number_mismatch`).
   */
  async setExternalNumber(ref: string, external_number: string, opts: { from_invoice_id?: string } = {}): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('PUT', `/invoices/${ref}/external-number`, { external_number, ...(opts.from_invoice_id ? { from_invoice_id: opts.from_invoice_id } : {}) })
    return oldNamesOnInvoice(invoice)
  }
  /** Take the external number off an issued invoice, which frees it for another. Needs `invoice.fiscal_update`. */
  async clearExternalNumber(ref: string): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('DELETE', `/invoices/${ref}/external-number`)
    return oldNamesOnInvoice(invoice)
  }
  async finalize(ref: string, input: FinalizeInvoiceInput = {}): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/finalize`, newNamesOnFinalize(input))
    return oldNamesOnInvoice(invoice)
  }
  async recordPayment(ref: string, input: RecordPaymentInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/payments`, newNamesOnPayment(input))
    return oldNamesOnInvoice(invoice)
  }
  /**
   * Record a refund of the payment `payment_id` of this invoice, or a change of its status (2.1): an upsert keyed by
   * `refund_id`. The same body again writes nothing; `pending` never overwrites `succeeded`, `failed` or `canceled`, and
   * between those the last write wins. Nothing is reversed: `status`, `payment_status`, `amount_paid_cents` and
   * `balance_cents` stay; `refunded_cents` and `refund_status` say it was refunded. A refund id with a provider prefix
   * (anything but `manual:`) is a service's to record (`403 provider_refund`); a person (an admin) records `manual:`
   * refunds, never on a mirror (`409 mirrored`) or on a payment a provider recorded (`409 provider_managed`).
   * `404 payment_not_found`, `409 refund_exceeds_payment` (pending and succeeded refunds above the payment),
   * `409 refund_mismatch`, `409 refund_id_taken`. Needs `invoice.refund_record`. `payment_id` is the payment's
   * `payment_id` as `get()` lists it (its ledger id when it was recorded without one).
   */
  async recordRefund(ref: string, payment_id: string, refund_id: string, input: RecordRefundInput): Promise<Invoice> {
    const path = `/invoices/${ref}/payments/${encodeURIComponent(payment_id)}/refunds/${encodeURIComponent(refund_id)}`
    const { invoice } = await this.api<{ invoice: Invoice }>('PUT', path, input)
    return oldNamesOnInvoice(invoice)
  }
  /** `void_date` defaults to today (UTC) server-side. */
  async void(ref: string, reason?: string, input: VoidInvoiceInput = {}): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/void`, { reason: reason ?? '', ...(input.void_date !== undefined ? { void_date: input.void_date } : {}) })
    return oldNamesOnInvoice(invoice)
  }

  // ── transactions (the payment ledger) ───────────────────────────────────────

  /** All transactions for the org, newest first by (document_date, created_at, id). */
  async transactions(opts: TransactionListOptions = {}): Promise<Transaction[]> {
    return (await this.transactionsPage(opts)).transactions
  }

  /** One page of the organization's transactions and `next_offset` (null on the last page). */
  transactionsPage(opts: TransactionListOptions = {}): Promise<{ transactions: Transaction[]; next_offset?: number | null }> {
    return this.transactionList('/transactions', opts)
  }

  private async transactionList(path: string, opts: TransactionListOptions): Promise<{ transactions: Transaction[]; next_offset?: number | null }> {
    const q = new URLSearchParams()
    if (opts.from !== undefined) q.set('from', opts.from)
    if (opts.to !== undefined) q.set('to', opts.to)
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.offset !== undefined) q.set('offset', String(opts.offset))
    const qs = q.toString()
    const { transactions, next_offset } = await this.api<{ transactions: Transaction[]; next_offset?: number | null }>('GET', `${path}${qs ? `?${qs}` : ''}`)
    return { transactions: transactions.map(oldNamesOnTransaction), next_offset }
  }

  /** Transactions recorded against one invoice: its first 100. `invoiceTransactionsPage` reads on. */
  async invoiceTransactions(ref: string): Promise<Transaction[]> {
    return (await this.invoiceTransactionsPage(ref)).transactions
  }

  /** One page of an invoice's transactions and `next_offset` (null on the last page). */
  invoiceTransactionsPage(ref: string, opts: TransactionListOptions = {}): Promise<{ transactions: Transaction[]; next_offset?: number | null }> {
    return this.transactionList(`/invoices/${ref}/payments`, opts)
  }
}

export type TransactionListOptions = DocumentDateRangeInput & { limit?: number; offset?: number }

/** Factory used by the SDK capability registry. */
export function createInvoiceClient(opts: InvoiceClientOptions): InvoiceClient {
  return new InvoiceClient(opts)
}
