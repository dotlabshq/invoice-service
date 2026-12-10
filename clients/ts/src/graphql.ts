import type { createInvoiceClient, Invoice } from './client.js'

/** GraphQL read module for invoices — invoices + transactions, `extend`s Customer. */
export interface InvoiceGraphContext {
  invoice: ReturnType<typeof createInvoiceClient>
  customerLoader: { load(id: string): Promise<unknown> }
}

export const typeDefs = /* GraphQL */ `
  type Invoice {
    id: ID!
    number: Int
    status: String!
    currency: String!
    subtotalCents: Int!
    totalCents: Int!
    amountPaidCents: Int!
    balanceCents: Int!
    refundedCents: Int!
    refundStatus: String!
    documentDate: String
    dueDate: String
    createdAt: Float!
    lines: [InvoiceLine!]!
    customer: Customer
    transactions: [Transaction!]!
  }
  type InvoiceLine {
    description: String!
    quantity: Float!
    unitPriceCents: Int!
    amountCents: Int!
  }
  type Transaction {
    id: ID!
    kind: String!
    amountCents: Int!
    currency: String!
    method: String
    reference: String
    createdAt: Float!
  }
  extend type Query {
    invoice(ref: String!): Invoice
    invoices(status: String): [Invoice!]!
  }
  extend type Customer {
    invoices(status: String): [Invoice!]!
  }
`

export const resolvers = {
  Query: {
    invoice: (_: unknown, { ref }: { ref: string }, ctx: InvoiceGraphContext) => ctx.invoice.get(ref).catch(() => null),
    invoices: (_: unknown, { status }: { status?: string }, ctx: InvoiceGraphContext) => ctx.invoice.list(status ? { status } : {}),
  },
  Customer: {
    invoices: async (parent: { id: string }, { status }: { status?: string }, ctx: InvoiceGraphContext) =>
      (await ctx.invoice.list(status ? { status } : {})).filter((i) => i.customer_id === parent.id),
  },
  InvoiceLine: {
    unitPriceCents: (l: { unit_price_cents: number }) => l.unit_price_cents,
    amountCents: (l: { amount_cents: number }) => l.amount_cents,
  },
  Transaction: {
    amountCents: (t: { amount_cents: number }) => t.amount_cents,
    createdAt: (t: { created_at: number }) => t.created_at,
  },
  Invoice: {
    // The schema is camelCase (that contract's own); the data is snake_case.
    subtotalCents: (p: Invoice) => p.subtotal_cents,
    totalCents: (p: Invoice) => p.total_cents,
    amountPaidCents: (p: Invoice) => p.amount_paid_cents,
    balanceCents: (p: Invoice) => p.balance_cents,
    refundedCents: (p: Invoice) => p.refunded_cents ?? 0,
    refundStatus: (p: Invoice) => p.refund_status ?? 'none',
    documentDate: (p: Invoice) => p.document_date,
    dueDate: (p: Invoice) => p.due_date,
    createdAt: (p: Invoice) => p.created_at,
    customer: (parent: Invoice, _: unknown, ctx: InvoiceGraphContext) => ctx.customerLoader.load(parent.customer_id),
    transactions: (parent: Invoice, _: unknown, ctx: InvoiceGraphContext) => ctx.invoice.invoiceTransactions(parent.id).catch(() => []),
  },
}
