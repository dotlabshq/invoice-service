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
  shortId: string
  number: number | null
  status: string
  customerName: string | null
  customerId: string
  currency: string
  totalCents: number
  amountPaidCents: number
  balanceCents: number
  createdAt?: number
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
function parseLine(spec: string): { description: string; quantity: number; unitPriceCents: number } {
  const parts = spec.split('|')
  if (parts.length !== 3) fatal(`--line expects "description|qty|unitPrice", got '${spec}'`)
  const description = parts[0]!.trim()
  const quantity = Number(parts[1])
  if (!description) fatal(`--line description is empty in '${spec}'`)
  if (!Number.isFinite(quantity) || quantity <= 0) fatal(`--line qty must be > 0 in '${spec}'`)
  return { description, quantity, unitPriceCents: toCents(parts[2]!.trim(), '--line unitPrice') }
}

const NUMBER_COL = (v: unknown): string => (v ? `#${v}` : '—')

export function buildInvoiceCommand(deps: InvoiceCliDeps): Command {
  const { http } = deps
  const cli = deps.cliName ?? 'cli'

  const listInvoices = async (opts: { output: string; status?: string }) => {
    const q = opts.status ? `?status=${encodeURIComponent(opts.status)}` : ''
    const res = await http.get<{ invoices: InvoiceRow[] }>(`/v1/invoices${q}`).catch(die)
    printOutput(res.invoices, opts.output, (wide) => {
      table(res.invoices, [
        { key: 'shortId', label: 'ID' },
        { key: 'number', label: 'NO', fmt: NUMBER_COL },
        { key: 'status', label: 'STATUS' },
        { key: 'customerName', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as InvoiceRow).customerId },
        { key: 'totalCents', label: 'TOTAL', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'balanceCents', label: 'BALANCE', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'createdAt', label: 'CREATED', wide: true, fmt: (v) => fmtDate(v as number) },
        { key: 'id', label: 'FULL ID', wide: true },
      ] as ColDef<InvoiceRow>[], { wide, emptyHint: `No invoices yet.  Run: ${cli} invoices create --customer <ref> --currency USD --line "<desc>|<qty>|<price>"` })
      summary(`${res.invoices.length} invoice${res.invoices.length !== 1 ? 's' : ''}`)
    }, 'id')
  }

  const cmd = new Command('invoices')
    .aliases(['inv', 'invoice'])
    .description('Manage invoices (org-scoped — run `use <org>` first)')
    .option(...outputOption())
    .option('--status <status>', 'Filter: draft | finalized | paid | void')
    .action(listInvoices)

  cmd.addCommand(
    new Command('ls')
      .description('List invoices (alias of the bare command)')
      .option(...outputOption())
      .option('--status <status>', 'Filter by status')
      .action(function (this: Command) {
        const self = this.opts() as { output?: string; status?: string }
        const parent = (this.parent?.opts() ?? {}) as { output?: string; status?: string }
        return listInvoices({
          output: self.output && self.output !== 'table' ? self.output : parent.output ?? 'table',
          status: self.status ?? parent.status,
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
        const res = await http.post<{ invoice: InvoiceRow }>('/v1/invoices', {
          customerId: opts.customer,
          currency: opts.currency,
          lines,
        }).catch(die)
        success(`Draft invoice created for ${res.invoice.customerName ?? res.invoice.customerId}`)
        kv([['id', res.invoice.shortId], ['status', res.invoice.status], ['total', fmtMoney(res.invoice.totalCents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('get').argument('<ref>', 'id or short_id')
      .description('Show invoice details (lines, totals, balance)')
      .option(...outputOption())
      .action(async (ref: string, opts: { output: string }) => {
        const res = await http.get<{ invoice: Record<string, unknown> }>(`/v1/invoices/${ref}`).catch(die)
        const inv = res.invoice as Record<string, unknown>
        const cur = String(inv['currency'])
        printOutput(inv, opts.output, () => {
          kv([
            ['id', String(inv['shortId'])],
            ['number', inv['number'] ? `#${inv['number']}` : '— (draft)'],
            ['status', String(inv['status'])],
            ['customer', String(inv['customerName'] ?? inv['customerId'])],
            ['issued', inv['issuedAt'] ? fmtDate(inv['issuedAt'] as number) : '—'],
            ['due', inv['dueAt'] ? fmtDate(inv['dueAt'] as number) : '—'],
          ])
          const lines = (inv['lines'] as Array<{ description: string; quantity: number; unitPriceCents: number; amountCents: number }>) ?? []
          if (lines.length) {
            console.log(`  ${clr.dim}── lines ──${clr.reset}`)
            table(lines, [
              { key: 'description', label: 'DESCRIPTION' },
              { key: 'quantity', label: 'QTY' },
              { key: 'unitPriceCents', label: 'UNIT', fmt: (v) => fmtMoney(v as number, cur) },
              { key: 'amountCents', label: 'AMOUNT', fmt: (v) => fmtMoney(v as number, cur) },
            ] as ColDef<(typeof lines)[number]>[])
          }
          kv([
            ['subtotal', fmtMoney(inv['subtotalCents'] as number, cur)],
            ['total', fmtMoney(inv['totalCents'] as number, cur)],
            ['paid', fmtMoney(inv['amountPaidCents'] as number, cur)],
            ['balance', fmtMoney(inv['balanceCents'] as number, cur)],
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
        if (opts.customer !== undefined) body['customerId'] = opts.customer
        if (opts.line !== undefined) body['lines'] = opts.line.map(parseLine)
        if (!Object.keys(body).length) fatal('Provide --customer and/or --line')
        const res = await http.patch<{ invoice: InvoiceRow }>(`/v1/invoices/${ref}`, body).catch(die)
        success('Draft updated.')
        kv([['id', res.invoice.shortId], ['total', fmtMoney(res.invoice.totalCents, res.invoice.currency)]])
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
          body['dueAt'] = ms
        }
        const res = await http.post<{ invoice: InvoiceRow }>(`/v1/invoices/${ref}/finalize`, body).catch(die)
        success(`Invoice finalized: #${res.invoice.number}`)
        kv([['id', res.invoice.shortId], ['number', `#${res.invoice.number}`], ['total', fmtMoney(res.invoice.totalCents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balanceCents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('pay').argument('<ref>')
      .description('Record a payment against a finalized invoice')
      .requiredOption('--amount <amount>', 'Amount, e.g. 150.00')
      .option('--method <method>', 'e.g. bank, cash, card')
      .option('--ref <reference>', 'External payment reference')
      .action(async (ref: string, opts: { amount: string; method?: string; ref?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/v1/invoices/${ref}/payments`, {
          amountCents: toCents(opts.amount),
          ...(opts.method ? { method: opts.method } : {}),
          ...(opts.ref ? { reference: opts.ref } : {}),
        }).catch(die)
        success(`Payment recorded. Invoice is now ${res.invoice.status}.`)
        kv([['id', res.invoice.shortId], ['paid', fmtMoney(res.invoice.amountPaidCents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balanceCents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('void').argument('<ref>')
      .description('Void a finalized invoice')
      .option('--reason <reason>', 'Reason')
      .action(async (ref: string, opts: { reason?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/v1/invoices/${ref}/void`, { reason: opts.reason ?? '' }).catch(die)
        success(`Invoice voided: ${res.invoice.shortId}`)
      }),
  )

  type TxnRow = {
    id: string; invoiceNumber: number; customerName: string | null; customerId: string
    kind: string; amountCents: number; currency: string; method: string | null; reference: string | null; createdAt?: number
  }
  cmd.addCommand(
    new Command('payments').alias('transactions').argument('[ref]', 'invoice id/short_id (omit for all org transactions)')
      .description('List payments / transactions (the money ledger)')
      .option(...outputOption())
      .action(async (ref: string | undefined, opts: { output: string }) => {
        const path = ref ? `/v1/invoices/${ref}/payments` : '/v1/transactions'
        const res = await http.get<{ transactions: TxnRow[] }>(path).catch(die)
        printOutput(res.transactions, opts.output, (wide) => {
          table(res.transactions, [
            { key: 'createdAt', label: 'DATE', fmt: (v) => fmtDate(v as number) },
            { key: 'invoiceNumber', label: 'INVOICE', fmt: (v) => (v ? `#${v}` : '—') },
            { key: 'customerName', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as TxnRow).customerId },
            { key: 'kind', label: 'KIND' },
            { key: 'amountCents', label: 'AMOUNT', fmt: (v, r) => fmtMoney(v as number, (r as TxnRow).currency) },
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
