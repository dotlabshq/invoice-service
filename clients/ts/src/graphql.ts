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
    dueAt: Float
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
      (await ctx.invoice.list(status ? { status } : {})).filter((i) => i.customerId === parent.id),
  },
  Invoice: {
    customer: (parent: Invoice, _: unknown, ctx: InvoiceGraphContext) => ctx.customerLoader.load(parent.customerId),
    transactions: (parent: Invoice, _: unknown, ctx: InvoiceGraphContext) => ctx.invoice.invoiceTransactions(parent.id).catch(() => []),
  },
}
