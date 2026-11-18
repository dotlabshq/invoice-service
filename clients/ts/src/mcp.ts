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
 * edits one, and recording a payment and voiding are separate permissions so an organization can
 * give a model drafts and not the books.
 */
import { z } from 'zod'
import { defineTool, type McpTool } from '@baseworks/mcp'
import type { FiscalStatus, InvoiceClient, InvoiceSource, PaymentStatus } from './client.js'

/** What `ctx.clients` must hold for these tools. */
export interface InvoiceMcpClients { invoice: InvoiceClient }

const REF = z.string().min(1).describe('The invoice\'s id or its short id.')

const Line = z.object({
  description: z.string().min(1).describe('What is being charged for.'),
  quantity: z.number().positive().describe('How many (may be fractional, e.g. 2.5 hours).'),
  unit_price_cents: z.number().int().min(0).describe('Price of one unit in integer cents: 150.00 is 15000.'),
  product_id: z.string().optional().describe('The id of a catalog product, if the line is one.'),
})

const customer_id = z.string().min(1).describe('The customer: its id, short id or external id in the customer directory (see customers_list). It must exist.')

export function invoiceTools(): McpTool<InvoiceMcpClients>[] {
  return [
    defineTool({
      name: 'invoice_list',
      title: 'List invoices',
      description:
        'Lists the organization\'s invoices, newest first. Narrow with `status`: draft (being prepared, no number yet), finalized (issued, owed), paid or void. ' +
        'Each invoice has its totals, the amount paid, the `balance_cents` still owed and a `payment_status` (unpaid, partially_paid, paid; not_due for a draft or void invoice), so the answer to "what is unpaid" is one call: ' +
        'filter with `payment_status`, `overdue`, `source`, `fiscal_status` and `customer_id`; filters combine. Money is integer cents. Returns `{ invoices }`. Read only.',
      input: z.object({
        status: z.enum(['draft', 'finalized', 'paid', 'void']).optional().describe('Only invoices in this status.'),
        payment_status: z.array(z.enum(['unpaid', 'partially_paid', 'paid', 'not_due'])).min(1).optional().describe('Only invoices in one of these payment states. `unpaid` and `partially_paid` are what is still owed; `not_due` is a draft or void invoice.'),
        overdue: z.boolean().optional().describe('true: only what is owed and past its due date.'),
        source: z.enum(['local', 'stripe', 'manual']).optional().describe('`local` was made here, `stripe` mirrors a Stripe invoice, `manual` was entered from a document issued elsewhere.'),
        fiscal_status: z.enum(['not_submitted', 'queued', 'submitted', 'accepted', 'rejected', 'cancelled']).optional().describe('Only invoices in this state with a tax system.'),
        customer_id: z.string().optional().describe('Only this customer\'s invoices: the customer\'s id.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size, 1 to 100 (default 25).'),
        offset: z.number().int().min(0).optional().describe('How many to skip, for the next page.'),
      }),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { status?: string; payment_status?: PaymentStatus[]; overdue?: boolean; source?: InvoiceSource; fiscal_status?: FiscalStatus; customer_id?: string; limit?: number; offset?: number }) => ({
        invoices: await ctx.clients.invoice.list({
          limit: a.limit ?? 25,
          ...(a.offset ? { offset: a.offset } : {}), ...(a.status ? { status: a.status } : {}),
          ...(a.payment_status ? { payment_status: a.payment_status } : {}), ...(a.overdue !== undefined ? { overdue: a.overdue } : {}),
          ...(a.source ? { source: a.source } : {}), ...(a.fiscal_status ? { fiscal_status: a.fiscal_status } : {}), ...(a.customer_id ? { customer_id: a.customer_id } : {}),
        }),
      }),
    }),

    defineTool({
      name: 'invoice_get',
      title: 'Get one invoice',
      description:
        'Returns one invoice in full: status, number (null while a draft), the customer (id and the name as it was when the invoice was drafted), every line, subtotal, tax, total, amount paid, balance, payment status, issue and due dates, where it came from (`source`, `external_refs`) and every payment recorded on it. ' +
        '`ref` is the invoice\'s id or short id. Fails with `not_found` if there is no such invoice. Read only.',
      input: z.object({ ref: REF }),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string }) => ({ invoice: await ctx.clients.invoice.get(a.ref) }),
    }),

    defineTool({
      name: 'invoice_transactions',
      title: 'List payments',
      description:
        'The money ledger: one entry per payment recorded, newest first. Give `ref` for one invoice\'s payments, or leave it out for every payment of the organization. ' +
        'Each entry says the invoice number, the customer, the amount in cents, the method and the reference. Read only.',
      input: z.object({
        ref: REF.optional().describe('An invoice id or short id; leave out for the whole organization.'),
        limit: z.number().int().min(1).max(100).optional().describe('Page size when listing the whole organization, 1 to 100 (default 25).'),
        offset: z.number().int().min(0).optional(),
      }),
      access: 'read',
      permission: 'invoice.read',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref?: string; limit?: number; offset?: number }) => ({
        transactions: a.ref
          ? await ctx.clients.invoice.invoiceTransactions(a.ref)
          : await ctx.clients.invoice.transactions({ limit: a.limit ?? 25, ...(a.offset ? { offset: a.offset } : {}) }),
      }),
    }),

    defineTool({
      name: 'invoice_create',
      title: 'Draft an invoice',
      description:
        'Creates a DRAFT invoice for a customer and returns it. WRITES. The draft has no number and nothing is owed until it is finalized (invoice_finalize), so it is safe to prepare and then show the user. ' +
        'The customer must already exist: find it with customers_list; an unknown one is refused with `customer_not_found`. ' +
        'Lines carry a description, a quantity and a unit price in integer cents; the amounts and totals are computed for you. There is no tax in this version. ' +
        'It is recorded as you, the agent acting for the person who connected you.',
      input: z.object({
        customer_id,
        currency: z.string().length(3).describe('ISO 4217 code, e.g. EUR, USD, TRY.'),
        lines: z.array(Line).min(1).describe('At least one line.'),
      }),
      access: 'write',
      permission: 'invoice.write',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { customer_id: string; currency: string; lines: z.infer<typeof Line>[] }) => ({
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
        'Issues a draft: it gets the next number of the organization, its lines and totals are frozen for good, and it becomes owed. WRITES, and it cannot be undone (only voided). ' +
        'Ask the user to confirm before you do it. Optionally set `issued_at` and `due_at` (epoch milliseconds; the issue date defaults to now, no due date by default). ' +
        'Only a draft can be finalized: otherwise `not_draft`.',
      input: z.object({
        ref: REF,
        issued_at: z.number().int().optional().describe('Epoch milliseconds; default now.'),
        due_at: z.number().int().optional().describe('Epoch milliseconds; omit for no due date.'),
      }),
      access: 'write',
      permission: 'invoice.finalize',
      async run(ctx: { clients: InvoiceMcpClients }, a: { ref: string; issued_at?: number; due_at?: number }) {
        const { ref, ...input } = a
        return { invoice: await ctx.clients.invoice.finalize(ref, input) }
      },
    }),

    defineTool({
      name: 'invoice_record_payment',
      title: 'Record a payment',
      description:
        'Records that money was received against a FINALIZED invoice, and returns the invoice with its new balance; when the balance reaches zero it becomes `paid`. WRITES to the books. ' +
        'The amount is integer cents and cannot exceed the balance (`overpayment`); a draft, void or already paid invoice is refused. ' +
        'Give `reference` (the bank or processor\'s own id) whenever you have one: a second call with the same reference on the same invoice changes nothing, so a retry is safe. ' +
        'This records a payment that happened; it does not charge anybody.',
      input: z.object({
        ref: REF,
        amount_cents: z.number().int().positive().describe('Integer cents received: 100.00 is 10000.'),
        method: z.string().optional().describe('e.g. bank, cash, card.'),
        reference: z.string().optional().describe('The payer\'s or processor\'s own id for this payment; makes a retry safe.'),
        payment_id: z.string().optional().describe('The id of the payment record this settles (from pay-service); the same payment_id twice records it once. Needed to record a payment on an invoice that mirrors Stripe\'s.'),
      }),
      access: 'write',
      permission: 'invoice.record_payment',
      async run(ctx: { clients: InvoiceMcpClients }, a: { ref: string; amount_cents: number; method?: string; reference?: string; payment_id?: string }) {
        const { ref, ...input } = a
        return { invoice: await ctx.clients.invoice.recordPayment(ref, input) }
      },
    }),

    defineTool({
      name: 'invoice_void',
      title: 'Void an invoice',
      description:
        'Cancels a FINALIZED invoice that has no payments: its status becomes `void` and it stays on record. WRITES, and it cannot be undone. Ask the user to confirm first. ' +
        'Drafts are not voided (edit them or leave them); an invoice with payments or already paid is refused (`has_payments`, `already_paid`). Give a `reason`.',
      input: z.object({ ref: REF, reason: z.string().optional().describe('Why it is being voided; kept on the record.') }),
      access: 'write',
      permission: 'invoice.void',
      run: async (ctx: { clients: InvoiceMcpClients }, a: { ref: string; reason?: string }) => ({ invoice: await ctx.clients.invoice.void(a.ref, a.reason) }),
    }),
  ]
}
