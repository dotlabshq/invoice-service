import type {
  Invoice,
  Transaction,
  CreateInvoiceInput,
  UpdateInvoiceInput,
  FinalizeInvoiceInput,
  RecordPaymentInput,
} from './types.js'

export type {
  Invoice,
  InvoiceRow,
  InvoiceLine,
  InvoiceLineInput,
  InvoiceStatus,
  Transaction,
  TransactionRow,
  CreateInvoiceInput,
  UpdateInvoiceInput,
  FinalizeInvoiceInput,
  RecordPaymentInput,
} from './types.js'

export interface InvoiceClientOptions {
  /** Base URL of invoice-service (resolved by the SDK, e.g. INVOICE_SERVICE_URL). */
  baseUrl: string
  /** Bearer token — the caller's identity JWT. */
  token?: string
  /** Active org id — sent as X-Org-Id (invoices are org-scoped, tenant = org). */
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
  private readonly baseUrl: string
  private readonly fetchImpl: typeof fetch
  constructor(private readonly opts: InvoiceClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '')
    this.fetchImpl = opts.fetch ?? globalThis.fetch
  }

  withOrg(orgId: string): InvoiceClient {
    return new InvoiceClient({ ...this.opts, orgId })
  }

  private headers(json: boolean, extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = {}
    if (json) h['Content-Type'] = 'application/json'
    if (this.opts.token) h['Authorization'] = `Bearer ${this.opts.token}`
    if (this.opts.orgId) h['X-Org-Id'] = this.opts.orgId
    return { ...h, ...extra }
  }

  async api<T>(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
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

  async list(opts: { limit?: number; offset?: number; status?: string } = {}): Promise<Invoice[]> {
    const q = new URLSearchParams()
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.offset !== undefined) q.set('offset', String(opts.offset))
    if (opts.status) q.set('status', opts.status)
    const qs = q.toString()
    const { invoices } = await this.api<{ invoices: Invoice[] }>('GET', `/invoices${qs ? `?${qs}` : ''}`)
    return invoices
  }
  async get(ref: string): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('GET', `/invoices/${ref}`)
    return invoice
  }
  async create(input: CreateInvoiceInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', '/invoices', input)
    return invoice
  }
  async update(ref: string, input: UpdateInvoiceInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('PATCH', `/invoices/${ref}`, input)
    return invoice
  }
  async finalize(ref: string, input: FinalizeInvoiceInput = {}): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/finalize`, input)
    return invoice
  }
  async recordPayment(ref: string, input: RecordPaymentInput): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/payments`, input)
    return invoice
  }
  async void(ref: string, reason?: string): Promise<Invoice> {
    const { invoice } = await this.api<{ invoice: Invoice }>('POST', `/invoices/${ref}/void`, { reason: reason ?? '' })
    return invoice
  }

  // ── transactions (the payment ledger) ───────────────────────────────────────

  /** All transactions for the org, newest first. */
  async transactions(opts: { limit?: number; offset?: number } = {}): Promise<Transaction[]> {
    const q = new URLSearchParams()
    if (opts.limit !== undefined) q.set('limit', String(opts.limit))
    if (opts.offset !== undefined) q.set('offset', String(opts.offset))
    const qs = q.toString()
    const { transactions } = await this.api<{ transactions: Transaction[] }>('GET', `/transactions${qs ? `?${qs}` : ''}`)
    return transactions
  }

  /** Transactions recorded against one invoice. */
  async invoiceTransactions(ref: string): Promise<Transaction[]> {
    const { transactions } = await this.api<{ transactions: Transaction[] }>('GET', `/invoices/${ref}/payments`)
    return transactions
  }
}

/** Factory used by the SDK capability registry. */
export function createInvoiceClient(opts: InvoiceClientOptions): InvoiceClient {
  return new InvoiceClient(opts)
}
