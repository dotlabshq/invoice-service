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
 *        `invoices finalize <ref> [--date YYYY-MM-DD]` · `invoices set-external-number <ref> <number>` ·
 *        `invoices clear-external-number <ref>` · `invoices pay <ref> --amount 150.00` · `invoices void <ref>` ·
 *        `invoices ls --from 2027-01-01 --to 2027-01-31`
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
  refunded_cents?: number
  refund_status?: string
  created_at?: number
  document_date?: string | null
  due_date?: string | null
  display_number?: string | null
  number_text?: string | null
  external_number?: string | null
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

/** A plain counter reads `#7`; a series number or an external number reads as it is. */
const NUMBER_COL = (v: unknown): string => (v ? (/^\d+$/.test(String(v)) ? `#${v}` : String(v)) : '—')

/** The list's filters, on the bare command and on `ls`. */
const filterOptions = (c: Command): Command =>
  c.option('--status <status>', 'Filter: draft | finalized | paid | void')
    .option('--from <date>', 'Invoice date on or after, YYYY-MM-DD')
    .option('--to <date>', 'Invoice date on or before, YYYY-MM-DD')
    .option('--payment-status <list>', 'unpaid | partially_paid | paid | not_due (comma-separated)')
    .option('--refund-status <list>', 'none | partially_refunded | refunded (comma-separated)')
    .option('--overdue', 'Owed, with a due date in the past')
    .option('--source <source>', 'local | stripe | manual')
    .option('--fiscal-status <status>', 'not_submitted | queued | submitted | accepted | rejected | cancelled')
    .option('--customer-id <id>', 'Only this customer (its id)')
    .option('--external-number <number>', 'Only the invoice with this external number (exact)')

export function buildInvoiceCommand(deps: InvoiceCliDeps): Command {
  const { http } = deps
  const cli = deps.cliName ?? 'cli'

  type ListOpts = { output: string; from?: string; to?: string; status?: string; paymentStatus?: string; refundStatus?: string; overdue?: boolean; source?: string; fiscalStatus?: string; customerId?: string; externalNumber?: string }
  const listInvoices = async (opts: ListOpts) => {
    const params = new URLSearchParams()
    if (opts.from) params.set('from', opts.from)
    if (opts.to) params.set('to', opts.to)
    if (opts.status) params.set('status', opts.status)
    if (opts.paymentStatus) params.set('payment_status', opts.paymentStatus)
    if (opts.refundStatus) params.set('refund_status', opts.refundStatus)
    if (opts.overdue) params.set('overdue', 'true')
    if (opts.source) params.set('source', opts.source)
    if (opts.fiscalStatus) params.set('fiscal_status', opts.fiscalStatus)
    if (opts.customerId) params.set('customer_id', opts.customerId)
    if (opts.externalNumber) params.set('external_number', opts.externalNumber)
    const q = params.toString() ? `?${params}` : ''
    const res = await http.get<{ invoices: InvoiceRow[] }>(`/invoices${q}`).catch(die)
    printOutput(res.invoices, opts.output, (wide) => {
      table(res.invoices, [
        { key: 'short_id', label: 'ID' },
        { key: 'display_number', label: 'NO', fmt: NUMBER_COL },
        { key: 'document_date', label: 'DATE', fmt: (v) => (v as string) ?? '—' },
        { key: 'status', label: 'STATUS' },
        { key: 'payment_status', label: 'PAYMENT', fmt: (v) => (v as string) ?? '' },
        { key: 'customer_name', label: 'CUSTOMER', fmt: (v, r) => (v as string) ?? (r as InvoiceRow).customer_id },
        { key: 'total_cents', label: 'TOTAL', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'balance_cents', label: 'BALANCE', fmt: (v, r) => fmtMoney(v as number, (r as InvoiceRow).currency) },
        { key: 'refund_status', label: 'REFUND', wide: true, fmt: (v) => (v as string) ?? 'none' },
        { key: 'refunded_cents', label: 'REFUNDED', wide: true, fmt: (v, r) => fmtMoney((v as number | undefined) ?? 0, (r as InvoiceRow).currency) },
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
          ...(self.from ?? parent.from ? { from: (self.from ?? parent.from) as string } : {}),
          ...(self.to ?? parent.to ? { to: (self.to ?? parent.to) as string } : {}),
          ...(self.status ?? parent.status ? { status: (self.status ?? parent.status) as string } : {}),
          ...(self.paymentStatus ?? parent.paymentStatus ? { paymentStatus: (self.paymentStatus ?? parent.paymentStatus) as string } : {}),
          ...(self.refundStatus ?? parent.refundStatus ? { refundStatus: (self.refundStatus ?? parent.refundStatus) as string } : {}),
          ...(self.overdue ?? parent.overdue ? { overdue: true } : {}),
          ...(self.source ?? parent.source ? { source: (self.source ?? parent.source) as string } : {}),
          ...(self.fiscalStatus ?? parent.fiscalStatus ? { fiscalStatus: (self.fiscalStatus ?? parent.fiscalStatus) as string } : {}),
          ...(self.customerId ?? parent.customerId ? { customerId: (self.customerId ?? parent.customerId) as string } : {}),
          ...(self.externalNumber ?? parent.externalNumber ? { externalNumber: (self.externalNumber ?? parent.externalNumber) as string } : {}),
        })
      }),
  )

  cmd.addCommand(
    new Command('create')
      .description('Create a draft invoice')
      .requiredOption('--customer <ref>', 'Customer id, short_id, or external_id')
      .requiredOption('--currency <cur>', 'ISO-4217 currency (e.g. USD)')
      .requiredOption('--line <spec...>', 'Line "description|qty|unitPrice" (repeatable)')
      .option('--number <external>', 'A number another system gave it (up to 64 characters), kept beside the internal number it gets at finalize')
      .action(async (opts: { customer: string; currency: string; line: string[]; number?: string }) => {
        const lines = opts.line.map(parseLine)
        const res = await http.post<{ invoice: InvoiceRow }>('/invoices', {
          customer_id: opts.customer,
          currency: opts.currency,
          lines,
          ...(opts.number ? { external_number: opts.number } : {}),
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
            ['number', inv['number_text'] ? NUMBER_COL(inv['number_text']) : '—'],
            ...(inv['external_number'] ? [['external_number', String(inv['external_number'])] as [string, string]] : []),
            ['status', String(inv['status'])],
            ['customer', String(inv['customer_name'] ?? inv['customer_id'])],
            ['date', String(inv['document_date'] ?? '—')],
            ['due', String(inv['due_date'] ?? '—')],
            ...(inv['paid_date'] ? [['paid on', String(inv['paid_date'])] as [string, string]] : []),
            ...(inv['void_date'] ? [['voided on', String(inv['void_date'])] as [string, string]] : []),
            ...(inv['void_reason'] ? [['void reason', String(inv['void_reason'])] as [string, string]] : []),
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
            ...((inv['refunded_cents'] as number | undefined) ? [['refunded', `${fmtMoney(inv['refunded_cents'] as number, cur)} (${String(inv['refund_status'] ?? '')})`] as [string, string]] : []),
            ['payment', String(inv['payment_status'] ?? '')],
            ['full_id', String(inv['id'])],
          ])
          // 2.1: each payment's refunds, whatever their status (only succeeded ones count in `refunded`)
          type Refund = { refund_id: string; amount_cents: number; status: string; document_date: string; payment_id: string }
          const refunds: Refund[] = ((inv['payments'] as Array<{ payment_id: string; refunds?: Array<Omit<Refund, 'payment_id'>> }> | undefined) ?? [])
            .flatMap((p) => (p.refunds ?? []).map((r) => ({ ...r, payment_id: p.payment_id })))
          if (refunds.length) {
            console.log(`  ${clr.dim}── refunds ──${clr.reset}`)
            table(refunds, [
              { key: 'refund_id', label: 'REFUND' },
              { key: 'payment_id', label: 'PAYMENT' },
              { key: 'document_date', label: 'DATE' },
              { key: 'status', label: 'STATUS' },
              { key: 'amount_cents', label: 'AMOUNT', fmt: (v) => fmtMoney(v as number, cur) },
            ] as ColDef<Refund>[])
          }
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
      .option('--date <date>', 'Invoice date YYYY-MM-DD (default today, UTC)')
      .option('--due <date>', 'Due date YYYY-MM-DD')
      .option('--number <external>', 'A number another system gave it, kept beside the internal number')
      .action(async (ref: string, opts: { date?: string; due?: string; number?: string }) => {
        const body: Record<string, unknown> = {}
        if (opts.number) body['external_number'] = opts.number
        if (opts.date) body['document_date'] = opts.date
        if (opts.due) body['due_date'] = opts.due
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/finalize`, body).catch(die)
        success(`Invoice finalized: ${NUMBER_COL(res.invoice.display_number)}`)
        kv([['id', res.invoice.short_id], ['number', NUMBER_COL(res.invoice.number_text)], ['date', res.invoice.document_date ?? '—'], ...(res.invoice.external_number ? [['external_number', res.invoice.external_number] as [string, string]] : []), ['total', fmtMoney(res.invoice.total_cents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balance_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('set-external-number').argument('<ref>', 'id or short_id').argument('<number>', 'the number the other system gave it (up to 64 characters)')
      .option('--from-invoice <invoice>', 'MOVE the number from this VOID invoice (id or short_id) to <ref>, in one operation')
      .description('Set or change the portal number of a finalized, paid or void invoice (needs `invoice.fiscal_update`)')
      .action(async (ref: string, number: string, opts: { fromInvoice?: string }) => {
        const res = await http.api<{ invoice: InvoiceRow }>('PUT', `/invoices/${ref}/external-number`, { external_number: number, ...(opts.fromInvoice ? { from_invoice_id: opts.fromInvoice } : {}) }).catch(die)
        success(`External number set: ${res.invoice.external_number}`)
        kv([['id', res.invoice.short_id], ['status', res.invoice.status], ['number', NUMBER_COL(res.invoice.number_text)], ['external_number', res.invoice.external_number ?? '']])
      }),
  )

  cmd.addCommand(
    new Command('clear-external-number').argument('<ref>', 'id or short_id')
      .description('Take the portal number off a finalized, paid or void invoice, freeing it (needs `invoice.fiscal_update`)')
      .action(async (ref: string) => {
        const res = await http.del<{ invoice: InvoiceRow }>(`/invoices/${ref}/external-number`).catch(die)
        success('External number cleared.')
        kv([['id', res.invoice.short_id], ['status', res.invoice.status], ['number', NUMBER_COL(res.invoice.number_text)]])
      }),
  )

  cmd.addCommand(
    new Command('pay').argument('<ref>')
      .description('Record a payment against a finalized invoice')
      .requiredOption('--amount <amount>', 'Amount, e.g. 150.00')
      .option('--method <method>', 'e.g. bank, cash, card')
      .option('--ref <reference>', 'External payment reference')
      .option('--date <date>', 'The day of the payment, YYYY-MM-DD (default today, UTC)')
      .action(async (ref: string, opts: { amount: string; method?: string; ref?: string; date?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/payments`, {
          amount_cents: toCents(opts.amount),
          ...(opts.method ? { method: opts.method } : {}),
          ...(opts.ref ? { reference: opts.ref } : {}),
          ...(opts.date ? { document_date: opts.date } : {}),
        }).catch(die)
        success(`Payment recorded. Invoice is now ${res.invoice.status}.`)
        kv([['id', res.invoice.short_id], ['paid', fmtMoney(res.invoice.amount_paid_cents, res.invoice.currency)], ['balance', fmtMoney(res.invoice.balance_cents, res.invoice.currency)]])
      }),
  )

  cmd.addCommand(
    new Command('void').argument('<ref>')
      .description('Void a finalized invoice')
      .option('--reason <reason>', 'Reason')
      .option('--date <date>', 'The day it is voided, YYYY-MM-DD (default today, UTC)')
      .action(async (ref: string, opts: { reason?: string; date?: string }) => {
        const res = await http.post<{ invoice: InvoiceRow }>(`/invoices/${ref}/void`, { reason: opts.reason ?? '', ...(opts.date ? { void_date: opts.date } : {}) }).catch(die)
        success(`Invoice voided: ${res.invoice.short_id}`)
      }),
  )

  const showNumbering = (n: { prefix: string; digits: number; yearly: boolean; next: number; next_text: string } | null) =>
    n
      ? kv([['prefix', n.prefix], ['digits', String(n.digits)], ['yearly', n.yearly ? 'yes (the counter restarts each year)' : 'no'], ['next', `${n.next}  →  ${n.next_text}`]])
      : console.log('No series: invoices are numbered 1, 2, 3.')
  cmd.addCommand(
    new Command('numbering')
      .description('Show the organization\'s numbering series (needs `invoice.read`)')
      .option(...outputOption())
      .action(async (opts: { output: string }) => {
        const res = await http.get<{ numbering: Parameters<typeof showNumbering>[0] }>('/settings/numbering').catch(die)
        printOutput(res.numbering ?? {}, opts.output, () => showNumbering(res.numbering), 'prefix')
      })
      .addCommand(
        new Command('set')
          .description('Set the series: PREFIX (3 uppercase letters or digits) + the year of the invoice date + a counter of --digits. Never renumbers a finalized invoice. Needs `invoice.configure`.')
          .requiredOption('--prefix <prefix>', '3 uppercase letters or digits, e.g. BSF')
          .requiredOption('--digits <n>', 'Counter width, 1 to 12 (9 for e-Fatura)')
          .option('--yearly', 'The counter restarts each calendar year')
          .option('--time-zone <zone>', 'Deprecated: accepted and ignored')
          .option('--next <n>', 'Continue from this counter (this year\'s, when yearly); it can only go forward')
          .option('--year <year>', 'Which year\'s series --next applies to (yearly only; default the current year, UTC)')
          .action(async (opts: { prefix: string; digits: string; yearly?: boolean; next?: string; year?: string }) => {
            const res = await http.api<{ numbering: Parameters<typeof showNumbering>[0] }>('PUT', '/settings/numbering', {
              prefix: opts.prefix, digits: Number(opts.digits), yearly: !!opts.yearly, ...(opts.next ? { next: Number(opts.next) } : {}), ...(opts.year ? { year: Number(opts.year) } : {}),
            }).catch(die)
            success('Numbering series set.')
            showNumbering(res.numbering)
          }),
      )
      .addCommand(
        new Command('clear')
          .description('Back to plain 1, 2, 3 for what is finalized from now on. Needs `invoice.configure`.')
          .action(async () => {
            await http.del('/settings/numbering').catch(die)
            success('No series: invoices are numbered 1, 2, 3.')
          }),
      ),
  )

  type TxnRow = {
    id: string; invoice_number: number; customer_name: string | null; customer_id: string
    kind: string; amount_cents: number; currency: string; method: string | null; reference: string | null; document_date?: string; created_at?: number
  }
  cmd.addCommand(
    new Command('payments').alias('transactions').argument('[ref]', 'invoice id/short_id (omit for all org transactions)')
      .description('List payments / transactions (the money ledger)')
      .option('--from <date>', 'Paid on or after, YYYY-MM-DD')
      .option('--to <date>', 'Paid on or before, YYYY-MM-DD')
      .option(...outputOption())
      .action(async function (this: Command, ref: string | undefined, opts: { output: string; from?: string; to?: string }) {
        // `--from` / `--to` are the list's options too: commander gives them to whichever command declares them first
        const parent = (this.parent?.opts() ?? {}) as { from?: string; to?: string }
        const params = new URLSearchParams()
        const from = opts.from ?? parent.from
        const to = opts.to ?? parent.to
        if (from) params.set('from', from)
        if (to) params.set('to', to)
        const path = `${ref ? `/invoices/${ref}/payments` : '/transactions'}${params.size ? `?${params}` : ''}`
        const res = await http.get<{ transactions: TxnRow[] }>(path).catch(die)
        printOutput(res.transactions, opts.output, (wide) => {
          table(res.transactions, [
            { key: 'document_date', label: 'DATE', fmt: (v) => (v as string) ?? '—' },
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
