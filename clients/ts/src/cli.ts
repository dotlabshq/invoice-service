import { Command } from 'commander'
import { clr, kv, table, summary, success, fatal, printOutput, outputOption } from '@baseworks/cli/display'
import { fmtDate } from '@baseworks/cli/fmt'
import type { ColDef } from '@baseworks/cli/display'
import type { ApiClient } from '@baseworks/cli/client'

/**
 * Importable `invoices` command group. The `http` ApiClient points at the app's
 * invoice mount, carries the caller's identity token, and must send the active
 * org (X-Org-Id) — invoices are org-scoped. Mounts as:
 *
 *   program.addCommand(buildInvoiceCommand({ http, cliName: 'dtab' }))
 *
 * Usage: `dtab invoices` (list) · `inv` alias · `invoices create --customer <ref>
 *        --currency USD --line "Consulting|10|150.00"` · `invoices get <ref>` ·
 *        `invoices finalize <ref>` · `invoices pay <ref> --amount 150.00` ·
 *        `invoices void <ref>`
 */
export interface InvoiceCliDeps {
  http: ApiClient
  cliName?: string
}

type InvoiceRow = {
  id: string
  short_id: string
  number: number | null
  status: string
  customer_name: string | null
  customer_id: string
  currency: string
  total_cents: number
  amount_paid_cents: number
  balance_cents: number
  created_at?: number
  payment_status?: string
  source?: string
  fiscal?: { status: string } | null
}

const die = (e: unknown): never => fatal(e instanceof Error ? e.message : String(e))

/** integer cents + currency → display (`1500.00 USD`). */
function fmtMoney(cents: number, currency: string): string {
  return `${(cents / 100).toFixed(2)} ${currency}`
}

/** `12.50` | `12` → integer cents; rejects sub-cent / negatives. */
function toCents(amount: string, flag = '--amount'): number {
  const n = Number(amount)
  if (!Number.isFinite(n) || n < 0) fatal(`${flag} must be a non-negative number, got '${amount}'`)
  const cents = Math.round(n * 100)
  if (Math.abs(cents - n * 100) > 1e-6) fatal(`${flag} has sub-cent precision: '${amount}'`)
  return cents
}

/** `"<description>|<qty>|<unitPrice>"` → a line input. */
function parseLine(spec: string): { description: string; quantity: number; unit_price_cents: number } {
  const parts = spec.split('|')
  if (parts.length !== 3) fatal(`--line expects "description|qty|unitPrice", got '${spec}'`)
  const description = parts[0]!.trim()
  const quantity = Number(parts[1])
  if (!description) fatal(`--line description is empty in '${spec}'`)
  if (!Number.isFinite(quantity) || quantity <= 0) fatal(`--line qty must be > 0 in '${spec}'`)
  return { description, quantity, unit_price_cents: toCents(parts[2]!.trim(), '--line unitPrice') }
}

const NUMBER_COL = (v: unknown): string => (v ? `#${v}` : '—')

/** The list's filters, on the bare command and on `ls`. */
const filterOptions = (c: Command): Command =>
  c.option('--status <status>', 'Filter: draft | finalized | paid | void')
    .option('--payment-status <list>', 'unpaid | partially_paid | paid | not_due (comma-separated)')
    .option('--overdue', 'Owed, with a due date in the past')
    .option('--source <source>', 'local | stripe | manual')
    .option('--fiscal-status <status>', 'not_submitted | queued | submitted | accepted | rejected | cancelled')
    .option('--customer-id <id>', 'Only this customer (its id)')

export function buildInvoiceCommand(deps: InvoiceCliDeps): Command {
  const { http } = deps
  const cli = deps.cliName ?? 'cli'

  type ListOpts = { output: string; status?: string; paymentStatus?: string; overdue?: boolean; source?: string; fiscalStatus?: string; customerId?: string }
  const listInvoices = async (opts: ListOpts) => {
    const params = new URLSearchParams()
    if (opts.status) params.set('status', opts.status)
    if (opts.paymentStatus) params.set('payment_status', opts.paymentStatus)
    if (opts.overdue) params.set('overdue', 'true')
    if (opts.source) params.set('source', opts.source)
    if (opts.fiscalStatus) params.set('fiscal_status', opts.fiscalStatus)
    if (opts.customerId) params.set('customer_id', opts.customerId)
    const q = params.toString() ? `?${params}` : ''
    const res = await http.get<{ invoices: InvoiceRow[] }>(`/invoices${q}`).catch(die)
    printOutput(res.invoices, opts.output, (wide) => {
      table(res.invoices, [
        { key: 'short_id', label: 'ID' },
        { key: 'number', label: 'NO', fmt: NUMBER_COL },
        { key: 'status', label: 'STATUS' },
        { key: 'payment_status', label: 'PAYMENT', fmt: (v) => (v as string) ?? '' },
        { key: 'customer_name', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as InvoiceRow).customer_id },
        { key: 'total_cents', label: 'TOTAL', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'balance_cents', label: 'BALANCE', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'source', label: 'SOURCE', wide: true, fmt: (v) => (v as string) ?? 'local' },
        { key: 'created_at', label: 'CREATED', wide: true, fmt: (v) => fmtDate(v as number) },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<InvoiceRow>[], { wide, emptyHint: `No invoices yet.  Run: ${cli} invoices create --customer <ref> --currency USD --line "<desc>|<qty>|<price>"` })
      summary(`${res.invoices.length} invoice${res.invoices.length !== 1 ? 's' : ''}`)
    }, 'id')
  }

  const cmd: Command = new Command('invoices')
    .aliases(['inv', 'invoice'])
    .description('Manage invoices (org-scoped — run `use <org>` first)')
    .option(...outputOption())
  filterOptions(cmd).action(listInvoices)

  cmd.addCommand(
    filterOptions(new Command('ls')
      .description('List invoices (alias of the bare command)')
      .option(...outputOption()))
      .action(function (this: Command) {
        const self = this.opts() as ListOpts
        const parent = (this.parent?.opts() ?? {}) as ListOpts
        return listInvoices({
          output: self.output && self.output !== 'table' ? self.output : parent.output ?? 'table',
          ...(self.status ?? parent.status ? { status: (self.status ?? parent.status) as string } : {}),
          ...(self.paymentStatus ?? parent.paymentStatus ? { paymentStatus: (self.paymentStatus ?? parent.paymentStatus) as string } : {}),
          ...(self.overdue ?? parent.overdue ? { overdue: true } : {}),
          ...(self.source ?? parent.source ? { source: (self.source ?? parent.source) as string } : {}),
          ...(self.fiscalStatus ?? parent.fiscalStatus ? { fiscalStatus: (self.fiscalStatus ?? parent.fiscalStatus) as string } : {}),
          ...(self.customerId ?? parent.customerId ? { customerId: (self.customerId ?? parent.customerId) as string } : {}),
        })
      }),
  )

  cmd.addCommand(
    new Command('create')
      .description('Create a draft invoice')
      .requiredOption('--customer <ref>', 'Customer id, short_id, or external_id')
      .requiredOption('--currency <cur>', 'ISO-4217 currency (e.g. USD)')
      .requiredOption('--line <spec...>', 'Line "description|qty|unitPrice" (repeatable)')
      .action(async (opts: { customer: string; currency: string; line: string[] }) => {
        const lines = opts.line.map(parseLine)
        const res = await http.post<{ invoice: InvoiceRow }>('/invoices', {
          customer_id: opts.customer,
          currency: opts.currency,
          lines,
        }).catch(die)
        success(`Draft invoice created for ${res.invoice.customer_name ?? res.invoice.customer_id}`)
        kv([['id', res.invoice.short_id], ['status', res.invoice.status], ['total', fmtMoney(res.invoice.total_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('get').argument('<ref>', 'id or short_id')
      .description('Show invoice details (lines, totals, balance)')
      .option(...outputOption())
      .action(async (ref: string, opts: { output: string }) => {
        const res = await http.get<{ invoice: Record<string, unknown> }>(`/invoices/${ref}`).catch(die)
        const inv = res.invoice as Record<string, unknown>
        const cur = String(inv['currency'])
        printOutput(inv, opts.output, () => {
          kv([
            ['id', String(inv['short_id'])],
            ['number', inv['number'] ? `#${inv['number']}` : '— (draft)'],
            ['status', String(inv['status'])],
            ['customer', String(inv['customer_name'] ?? inv['customer_id'])],
            ['issued', inv['issued_at'] ? fmtDate(inv['issued_at'] as number) : '—'],
            ['due', inv['due_at'] ? fmtDate(inv['due_at'] as number) : '—'],
          ])
          const lines = (inv['lines'] as Array<{ description: string; quantity: number; unit_price_cents: number; amount_cents: number }>) ?? []
          if (lines.length) {
            console.log(`  ${clr.dim}── lines ──${clr.reset}`)
            table(lines, [
              { key: 'description', label: 'DESCRIPTION' },
              { key: 'quantity', label: 'QTY' },
              { key: 'unit_price_cents', label: 'UNIT', fmt: (v) => fmtMoney(v as number, cur) },
              { key: 'amount_cents', label: 'AMOUNT', fmt: (v) => fmtMoney(v as number, cur) },
            ] as ColDef<(typeof lines)[number]>[])
          }
          kv([
            ['subtotal', fmtMoney(inv['subtotal_cents'] as number, cur)],
            ['total', fmtMoney(inv['total_cents'] as number, cur)],
            ['paid', fmtMoney(inv['amount_paid_cents'] as number, cur)],
            ['balance', fmtMoney(inv['balance_cents'] as number, cur)],
            ['full_id', String(inv['id'])],
          ])
        }, 'id')
      }),
  )

  cmd.addCommand(
    new Command('update').argument('<ref>')
      .description('Edit a DRAFT invoice (replaces lines / customer)')
      .option('--customer <ref>', 'New customer ref')
      .option('--line <spec...>', 'Replace lines: "description|qty|unitPrice" (repeatable)')
      .action(async (ref: string, opts: { customer?: string; line?: string[] }) => {
        const body: Record<string, unknown> = {}
        if (opts.customer !== undefined) body['customer_id'] = opts.customer
        if (opts.line !== undefined) body['lines'] = opts.line.map(parseLine)
        if (!Object.keys(body).length) fatal('Provide --customer and/or --line')
        const res = await http.patch<{ invoice: InvoiceRow }>(`/invoices/${ref}`, body).catch(die)
        success('Draft updated.')
        kv([['id', res.invoice.short_id], ['total', fmtMoney(res.invoice.total_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('finalize').argument('<ref>')
      .description('Finalize a draft — assigns a number, freezes it (immutable)')
      .option('--due <date>', 'Due date YYYY-MM-DD')
      .action(async (ref: string, opts: { due?: string }) => {
        const body: Record<string, unknown> = {}
        if (opts.due) {
          const ms = Date.parse(opts.due)
          if (Number.isNaN(ms)) fatal(`--due is not a valid date: '${opts.due}'`)
          body['due_at'] = ms
        }
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/finalize`, body).catch(die)
        success(`Invoice finalized: #${res.invoice.number}`)
        kv([['id', res.invoice.short_id], ['number', `#${res.invoice.number}`], ['total', fmtMoney(res.invoice.total_cents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balance_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('pay').argument('<ref>')
      .description('Record a payment against a finalized invoice')
      .requiredOption('--amount <amount>', 'Amount, e.g. 150.00')
      .option('--method <method>', 'e.g. bank, cash, card')
      .option('--ref <reference>', 'External payment reference')
      .action(async (ref: string, opts: { amount: string; method?: string; ref?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/payments`, {
          amount_cents: toCents(opts.amount),
          ...(opts.method ? { method: opts.method } : {}),
          ...(opts.ref ? { reference: opts.ref } : {}),
        }).catch(die)
        success(`Payment recorded. Invoice is now ${res.invoice.status}.`)
        kv([['id', res.invoice.short_id], ['paid', fmtMoney(res.invoice.amount_paid_cents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balance_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('void').argument('<ref>')
      .description('Void a finalized invoice')
      .option('--reason <reason>', 'Reason')
      .action(async (ref: string, opts: { reason?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/void`, { reason: opts.reason ?? '' }).catch(die)
        success(`Invoice voided: ${res.invoice.short_id}`)
      }),
  )

  type TxnRow = {
    id: string; invoice_number: number; customer_name: string | null; customer_id: string
    kind: string; amount_cents: number; currency: string; method: string | null; reference: string | null; created_at?: number
  }
  cmd.addCommand(
    new Command('payments').alias('transactions').argument('[ref]', 'invoice id/short_id (omit for all org transactions)')
      .description('List payments / transactions (the money ledger)')
      .option(...outputOption())
      .action(async (ref: string | undefined, opts: { output: string }) => {
        const path = ref ? `/invoices/${ref}/payments` : '/transactions'
        const res = await http.get<{ transactions: TxnRow[] }>(path).catch(die)
        printOutput(res.transactions, opts.output, (wide) => {
          table(res.transactions, [
            { key: 'created_at', label: 'DATE', fmt: (v) => fmtDate(v as number) },
            { key: 'invoice_number', label: 'INVOICE', fmt: (v) => (v ? `#${v}` : '—') },
            { key: 'customer_name', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as TxnRow).customer_id },
            { key: 'kind', label: 'KIND' },
            { key: 'amount_cents', label: 'AMOUNT', fmt: (v, r) => fmtMoney(v as number, (r as TxnRow).currency) },
            { key: 'method', label: 'METHOD', fmt: (v) => (v as string) ?? '' },
            { key: 'reference', label: 'REF', wide: true, fmt: (v) => (v as string) ?? '' },
            { key: 'id', label: 'TXN ID', wide: true },
          ] as ColDef<TxnRow>[], { wide, emptyHint: 'No transactions yet.' })
          summary(`${res.transactions.length} transaction${res.transactions.length !== 1 ? 's' : ''}`)
        }, 'id')
      }),
  )

  return cmd
}
