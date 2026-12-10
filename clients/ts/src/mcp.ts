/**
 * The invoice tools for an MCP server (`@baseworks/mcp`), over the same typed client the CLI uses:
 * a tool is a thin wrapper over invoice-service's `/api`, so it can never do what the API would
 * refuse. `permission` is the name the service registered with org-service (`invoice.read`,
 * `invoice.write`, …), used to hide a tool from somebody who may not use it.
 *
 *   import { invoiceTools } from '@baseworks/invoice/mcp'
 *   composeTools(invoiceTools())
 *   // ctx.clients.invoice is an InvoiceClient built from the realm token
 *
 * Money is integer cents everywhere. A finalized invoice is a legal record: there is no tool that
 * edits one (invoice_set_external_number and invoice_clear_external_number only write the portal number), and recording a payment and voiding are separate permissions so an organization can
 * give a model drafts and not the books.
 */
import { z } from 'zod'
import { defineTool, encodeCursor, pageArgs, withPaging, type McpTool } from '@baseworks/mcp'
import { documentDate, documentDateRange, parseDocumentDate } from '@baseworks/core'
import { INVOICE_REFUND_STATUSES, PAYMENT_STATUSES, type FiscalStatus, type InvoiceClient, type InvoiceRefundStatus, type InvoiceSource, type PaymentStatus } from './client.js'

/** What `ctx.clients` must hold for these tools. */
export interface InvoiceMcpClients { invoice: InvoiceClient }

const REF = z.string().min(1).describe('The invoice\'s id or its short id.')

const Line = z.object({
  description: z.string().min(1).describe('What is being charged for.'),
  quantity: z.number().positive().describe('How many (may be fractional, e.g. 2.5 hours).'),
  unit_price_cents: z.number().int().min(0).describe('Price of one unit in integer cents: 150.00 is 15000.'),
  product_id: z.string().optional().describe('The id of a catalog product, if the line is one.'),
})

const isDay = (v: string) => { try { parseDocumentDate(v); return true } catch { return false } }
/** The day an invoice is due: may be in the future, so not the `document_date` field. The service checks the calendar. */
const due_date = z.string().refine(isDay, { message: 'not a calendar day YYYY-MM-DD' }).optional().describe('The due date, a calendar day YYYY-MM-DD; omit for none.')

const customer_id = z.string().min(1).describe('The customer: its id, short id or external id in the customer directory (see customers_list). It must exist.')

const PAGED = 'Paged: at most `limit` (default 100, max 500); when `next` is not null there is more: call again with the same filters and `cursor: next`.'
/** `offset` is the input from before paging by cursor, kept for one release. */
const Offset = z.number().int().min(0).optional().describe('Deprecated: use `cursor`. How many to skip; not together with `cursor`.')
function pageOf(a: { limit?: number | undefined; cursor?: string | undefined; offset?: number | undefined }): { limit: number; offset: number } {
  if (a.offset === undefined) return pageArgs(a)
  if (a.cursor !== undefined) {
    throw Object.assign(new Error('give `cursor` or `offset`, not both: `offset` is deprecated, pass the `next` of the previous page as `cursor`'), { code: 'bad_request', status: 400 })
  }
  return { limit: pageArgs({ limit: a.limit }).limit, offset: a.offset }
}
const nextOf = (next_offset: number | null | undefined) => (next_offset == null ? null : encodeCursor(next_offset))

export function invoiceTools(): McpTool<InvoiceMcpClients>[] {
  return [
    defineTool({
      name: 'invoice_list',
      title: 'List invoices',
      description:
        'Lists the organization\'s invoices, newest `document_date` first (drafts, which have none yet, before them). Narrow with `from` / `to` (invoice dates, both included; drafts are then left out), with `status`: draft (being prepared, no number yet), finalized (issued, owed), paid or void. ' +
        'Each invoice has its totals, the amount paid, the `balance_cents` still owed and a `payment_status` (unpaid, partially_paid, paid; not_due for a draft or void invoice), so the answer to "what is unpaid" is one call. A refund changes none of those: `refunded_cents` and `refund_status` (none, partially_refunded, refunded) say what was given back. ' +
        'Filter with `payment_status`, `refund_status`, `overdue`, `source`, `fiscal_status`, `customer_id` and `external_number` (exact: find the invoice a number belongs to); filters combine. Money is integer cents. Returns `{ invoices, next }`. ' +
        `${PAGED} Read only.`,
      input: z.object(withPaging(z, {
        ...documentDateRange(z),
        status: z.enum(['draft', 'finalized', 'paid', 'void']).optional().describe('Only invoices in this status.'),
        payment_status: z.array(z.enum(PAYMENT_STATUSES)).min(1).optional().describe('Only invoices in one of these payment states. `unpaid` and `partially_paid` are what is still owed; `not_due` is a draft or void invoice.'),
        refund_status: z.array(z.enum(INVOICE_REFUND_STATUSES)).min(1).optional().describe('Only invoices whose payments were given back: `refunded` (all that was paid), `partially_refunded`, or `none`.'),
        overdue: z.boolean().optional().describe('true: only what is owed and past its due date (never a paid invoice, refunded or not).'),
        source: z.enum(['local', 'stripe', 'manual']).optional().describe('`local` was made here, `stripe` mirrors a Stripe invoice, `manual` was entered from a document issued elsewhere.'),
        fiscal_status: z.enum(['not_submitted', 'queued', 'submitted', 'accepted', 'rejected', 'cancelled']).optional().describe('Only invoices in this state with a tax system.'),
        customer_id: z.string().optional().describe('Only this customer\'s invoices: the customer\'s id.'),
        external_number: z.string().optional().describe('Only the invoice with this exact external number (the number another system gave it).'),
        offset: Offset,
      })),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { from?: string; to?: string; status?: string; payment_status?: PaymentStatus[]; refund_status?: InvoiceRefundStatus[]; overdue?: boolean; source?: InvoiceSource; fiscal_status?: FiscalStatus; customer_id?: string; external_number?: string; limit?: number; cursor?: string; offset?: number }) => {
        const page = pageOf(a)
        const res = await ctx.clients.invoice.listPage({
          limit: page.limit,
          ...(a.from !== undefined ? { from: a.from } : {}), ...(a.to !== undefined ? { to: a.to } : {}),
          ...(page.offset ? { offset: page.offset } : {}), ...(a.status ? { status: a.status } : {}),
          ...(a.payment_status ? { payment_status: a.payment_status } : {}), ...(a.refund_status ? { refund_status: a.refund_status } : {}), ...(a.overdue !== undefined ? { overdue: a.overdue } : {}),
          ...(a.source ? { source: a.source } : {}), ...(a.fiscal_status ? { fiscal_status: a.fiscal_status } : {}), ...(a.customer_id ? { customer_id: a.customer_id } : {}), ...(a.external_number ? { external_number: a.external_number } : {}),
        })
        return { invoices: res.invoices, next: nextOf(res.next_offset) }
      },
    }),

    defineTool({
      name: 'invoice_get',
      title: 'Get one invoice',
      description:
        'Returns one invoice in full: status, the internal number (`number`, `number_text`; null while a draft), `external_number` and `display_number` (the external one if there is one, else the internal), the customer (id and the name as it was when the invoice was drafted), every line, subtotal, tax, total, amount paid, balance, payment status, `refunded_cents` and `refund_status`, `document_date` (the invoice date), `due_date`, `paid_date`, `void_date` and `void_reason`, where it came from (`source`, `external_refs`) and every payment recorded on it, each with its `refunded_cents` and its `refunds` (id, amount, status: pending, succeeded, failed or canceled; only succeeded ones count). A refund reverses nothing: the amount paid, balance, status and payment status stay; `refund_status` says it was refunded. ' +
        '`ref` is the invoice\'s id or short id. Fails with `not_found` if there is no such invoice. Read only.',
      input: z.object({ ref: REF }),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string }) => ({ invoice: await ctx.clients.invoice.get(a.ref) }),
    }),

    defineTool({
      name: 'invoice_numbering',
      title: 'Show the numbering series',
      description:
        'Shows how the organization numbers its invoices: `{ prefix, digits, yearly, next, next_text }`, or `null` when it has no series and invoices are numbered 1, 2, 3. ' +
        '`next_text` is the number the next invoice finalized now would get (for example BSF2026000000149: the prefix, the year of the invoice date, then the counter). ' +
        'Read it before you finalize or before you tell someone what an invoice\'s number will be. Changing the series is invoice_configure_numbering, which is for administrators. Read only.',
      input: z.object({}),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }) => ({ numbering: await ctx.clients.invoice.getNumbering() }),
    }),

    defineTool({
      name: 'invoice_transactions',
      title: 'List payments',
      description:
        'The money ledger: one entry per payment recorded, newest `document_date` (day of the payment) first. Narrow with `from` / `to`. Give `ref` for one invoice\'s payments, or leave it out for every payment of the organization. ' +
        'Each entry says the invoice number, the customer, the amount in cents, the method and the reference. ' +
        `${PAGED} Read only.`,
      input: z.object(withPaging(z, {
        ref: REF.optional().describe('An invoice id or short id; leave out for the whole organization.'),
        ...documentDateRange(z),
        offset: Offset,
      })),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref?: string; from?: string; to?: string; limit?: number; cursor?: string; offset?: number }) => {
        const page = pageOf(a)
        const q = { limit: page.limit, ...(page.offset ? { offset: page.offset } : {}), ...(a.from !== undefined ? { from: a.from } : {}), ...(a.to !== undefined ? { to: a.to } : {}) }
        const res = a.ref ? await ctx.clients.invoice.invoiceTransactionsPage(a.ref, q) : await ctx.clients.invoice.transactionsPage(q)
        return { transactions: res.transactions, next: nextOf(res.next_offset) }
      },
    }),

    defineTool({
      name: 'invoice_create',
      title: 'Draft an invoice',
      description:
        'Creates a DRAFT invoice for a customer and returns it. WRITES. The draft has no number and nothing is owed until it is finalized (invoice_finalize), so it is safe to prepare and then show the user. ' +
        'The customer must already exist: find it with customers_list; an unknown one is refused with `customer_not_found`. ' +
        'Lines carry a description, a quantity and a unit price in integer cents; the amounts and totals are computed for you. There is no tax in this version. ' +
        'Give `external_number` only when another system (an e-Fatura portal, say) has already given this invoice a number: the invoice keeps it beside the internal number it gets when finalized. Otherwise leave it out. ' +
        'It is recorded as you, the agent acting for the person who connected you.',
      input: z.object({
        customer_id,
        currency: z.string().length(3).describe('ISO 4217 code, e.g. EUR, USD, TRY.'),
        lines: z.array(Line).min(1).describe('At least one line.'),
        external_number: z.string().min(1).max(64).optional().describe('A number another system already gave this invoice (an e-Fatura portal\'s, say), up to 64 characters. Give it only when you have one: it is kept beside the internal number the invoice gets at finalize. Unique among the organization\'s invoices (`external_number_taken`).'),
      }),
      access: 'write',
      permission: 'invoice.write',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { customer_id: string; currency: string; lines: z.infer<typeof Line>[]; external_number?: string }) => ({
        invoice: await ctx.clients.invoice.create(a),
      }),
    }),

    defineTool({
      name: 'invoice_update',
      title: 'Edit a draft invoice',
      description:
        'Changes a DRAFT invoice\'s customer and/or replaces ALL its lines, and returns it. WRITES. Send the full new list of lines, not a delta. ' +
        'Only drafts can be edited: a finalized, paid or void invoice is refused with `not_draft` (a finalized invoice is a legal record; to undo one, void it and draft a new one).',
      input: z.object({
        ref: REF,
        customer_id: customer_id.optional(),
        lines: z.array(Line).min(1).optional().describe('The complete new set of lines.'),
      }),
      access: 'write',
      permission: 'invoice.write',
      async run(ctx: { clients: InvoiceMcpClients }, a: { ref: string; customer_id?: string; lines?: z.infer<typeof Line>[] }) {
        const { ref, ...patch } = a
        if (patch.customer_id === undefined && patch.lines === undefined) throw Object.assign(new Error('Send customer_id and/or lines'), { code: 'nothing_to_update', status: 400 })
        return { invoice: await ctx.clients.invoice.update(ref, patch) }
      },
    }),

    defineTool({
      name: 'invoice_finalize',
      title: 'Finalize an invoice',
      description:
        'Issues a draft: it gets the next internal number of the organization\'s series (see invoice_numbering for what that reads like), always; its lines and totals are frozen for good, and it becomes owed. WRITES, and it cannot be undone (only voided). ' +
        'Ask the user to confirm before you do it. `document_date` is the invoice date: send the day the user means: omitted, it is today in UTC, which is yesterday in Türkiye between 00:00 and 03:00. It is never in the future and decides the year and series of the number: a date before the latest numbered invoice of that series is refused (`date_before_series`, naming it). `due_date` is optional and not before `document_date`. ' +
        'If another system already numbered it, give `external_number`: it is kept beside the internal number and shown as the `display_number`. Only a draft can be finalized: otherwise `not_draft`.',
      input: z.object({
        ref: REF,
        document_date: documentDate(z),
        due_date,
        external_number: z.string().min(1).max(64).optional().describe('A number another system already gave this invoice. Refused with `external_number_set` if the draft already has a different one.'),
        issued_at: z.number().int().optional().describe('Deprecated: use `document_date`. Epoch milliseconds, read as its UTC day; not together with `document_date`.'),
        due_at: z.number().int().optional().describe('Deprecated: use `due_date`. Epoch milliseconds; not together with `due_date`.'),
      }),
      access: 'write',
      permission: 'invoice.finalize',
      async run(ctx: { clients: InvoiceMcpClients }, a: { ref: string; document_date?: string; due_date?: string; external_number?: string; issued_at?: number; due_at?: number }) {
        const { ref, ...input } = a
        return { invoice: await ctx.clients.invoice.finalize(ref, input) }
      },
    }),

    defineTool({
      name: 'invoice_set_external_number',
      title: 'Set or change the portal number',
      description:
        'Sets or CHANGES the number another system (the e-Arşiv / GİB portal, say) gave an invoice that is already finalized, paid or void, and returns the invoice. WRITES; every change is kept on record with the previous value. ' +
        'It needs the fiscal permission (`invoice.fiscal_update`). Ask the user to confirm the number first. The same number again changes nothing; a number another invoice holds (a void one included) is `external_number_taken`: to move it from a void invoice give `from_invoice_id` (one operation), or take it off that one first (invoice_clear_external_number). ' +
        'The invoice\'s internal `number` and `number_text` never change; `display_number` shows the external one. A draft is `use_update` (give `external_number` on invoice_finalize instead), a Stripe mirror `mirrored`.',
      input: z.object({
        ref: REF,
        external_number: z.string().min(1).max(64).describe('The number exactly as the other system printed it, up to 64 characters, no leading or trailing spaces.'),
        from_invoice_id: z.string().min(1).optional().describe('To MOVE the number: the VOID invoice that holds it now (its id or short id). The number leaves it and arrives on `ref` in one operation, so nobody can take it in between. Both changes are recorded.'),
      }),
      access: 'write',
      permission: 'invoice.fiscal_update',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string; external_number: string; from_invoice_id?: string }) => ({ invoice: await ctx.clients.invoice.setExternalNumber(a.ref, a.external_number, a.from_invoice_id ? { from_invoice_id: a.from_invoice_id } : {}) }),
    }),

    defineTool({
      name: 'invoice_clear_external_number',
      title: 'Take the portal number off',
      description:
        'Removes the external number from a finalized, paid or void invoice, and returns the invoice. WRITES; the change is kept on record with the previous value. The number is then free for another invoice (how a portal number is moved from a void invoice to the one that replaces it). ' +
        'It needs the fiscal permission (`invoice.fiscal_update`); ask the user to confirm first. The internal number stays. Nothing to remove changes nothing; a draft is `use_update`, a Stripe mirror `mirrored`.',
      input: z.object({ ref: REF }),
      access: 'write',
      permission: 'invoice.fiscal_update',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string }) => ({ invoice: await ctx.clients.invoice.clearExternalNumber(a.ref) }),
    }),

    defineTool({
      name: 'invoice_record_payment',
      title: 'Record a payment',
      description:
        'Records that money was received against a FINALIZED invoice, and returns the invoice with its new balance; when the balance reaches zero it becomes `paid`. WRITES to the books. ' +
        'The amount is integer cents and cannot exceed the balance (`overpayment`); a draft, void or already paid invoice is refused. ' +
        'Give `reference` (the bank or processor\'s own id) whenever you have one: a second call with the same reference on the same invoice changes nothing, so a retry is safe. ' +
        '`document_date` is the day the money was received: send the day the user means: omitted, it is today in UTC, which is yesterday in Türkiye between 00:00 and 03:00. It is not before the invoice\'s own `document_date` (`date_before_invoice`); the payment that settles the invoice gives its `paid_date`. ' +
        'This records a payment that happened; it does not charge anybody.',
      input: z.object({
        ref: REF,
        amount_cents: z.number().int().positive().describe('Integer cents received: 100.00 is 10000.'),
        method: z.string().optional().describe('e.g. bank, cash, card.'),
        reference: z.string().optional().describe('The payer\'s or processor\'s own id for this payment; makes a retry safe.'),
        document_date: documentDate(z),
        payment_id: z.string().optional().describe('The id of the payment record this settles (from pay-service); the same payment_id twice records it once. Needed to record a payment on an invoice that mirrors Stripe\'s.'),
      }),
      access: 'write',
      permission: 'invoice.record_payment',
      async run(ctx: { clients: InvoiceMcpClients }, a: { ref: string; amount_cents: number; method?: string; reference?: string; payment_id?: string; document_date?: string }) {
        const { ref, ...input } = a
        return { invoice: await ctx.clients.invoice.recordPayment(ref, input) }
      },
    }),

    defineTool({
      name: 'invoice_configure_numbering',
      title: 'Set the numbering series',
      description:
        'Sets how the organization numbers its invoices from now on: a `prefix` of 3 uppercase letters or digits, then the year of the invoice date, then a counter zero-padded to `digits` (prefix BSF, 9 digits: BSF2026000000148). ' +
        'WRITES, and it is for an administrator (permission `invoice.configure`). It never renumbers a finalized invoice. `yearly: true` restarts the counter each calendar year; the year (in the number and for the restart) is that of the invoice\'s `document_date`; `next` continues an existing series from that counter and can only go forward (`next_behind` otherwise). ' +
        'Ask the person to confirm the prefix, the width and the next number before you change it: these are legal numbers. Use invoice_numbering to read the current series; to give one invoice a number from another system use `external_number` on invoice_create or invoice_finalize instead.',
      input: z.object({
        prefix: z.string().regex(/^[A-Z0-9]{3}$/).describe('Exactly 3 uppercase letters or digits.'),
        digits: z.number().int().min(1).max(12).describe('Counter width: 9 for e-Fatura.'),
        yearly: z.boolean().describe('true: the counter restarts each calendar year (of `document_date`).'),
        time_zone: z.string().optional().describe('Deprecated: accepted and ignored.'),
        next: z.number().int().min(1).optional().describe('The counter to continue from (this year\'s, when yearly). Omit to continue where the series is.'),
        year: z.number().int().min(1).max(9999).optional().describe('Which year\'s series `next` applies to (yearly series only). Omit for the current year (UTC).'),
      }),
      access: 'write',
      permission: 'invoice.configure',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { prefix: string; digits: number; yearly: boolean; time_zone?: string; next?: number; year?: number }) => ({ numbering: await ctx.clients.invoice.setNumbering(a) }),
    }),

    defineTool({
      name: 'invoice_void',
      title: 'Void an invoice',
      description:
        'Cancels a FINALIZED invoice that has no payments: its status becomes `void` and it stays on record. WRITES, and it cannot be undone. Ask the user to confirm first. ' +
        'Drafts are not voided (edit them or leave them); an invoice with payments or already paid is refused (`has_payments`, `already_paid`). Give a `reason`. `void_date` is the day it is voided, not before the invoice date: send the day the user means: omitted, it is today in UTC, which is yesterday in Türkiye between 00:00 and 03:00. The invoice keeps its numbers.',
      input: z.object({ ref: REF, reason: z.string().optional().describe('Why it is being voided; kept on the record.'), void_date: documentDate(z).describe('The day it is voided, YYYY-MM-DD. Defaults to today in UTC; a future date is refused.') }),
      access: 'write',
      permission: 'invoice.void',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string; reason?: string; void_date?: string }) => ({ invoice: await ctx.clients.invoice.void(a.ref, a.reason, a.void_date !== undefined ? { void_date: a.void_date } : {}) }),
    }),
  ]
}
