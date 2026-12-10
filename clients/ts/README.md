# @baseworks/invoice

Typed client, event catalog, projections, and CLI plugin for **invoice-service** —
the per-org **AR ledger** (invoices + a transaction ledger). Contract-first,
versioned with the service.

```bash
pnpm add @baseworks/invoice
```

## Client

Invoices are **org-scoped** (`X-Org-Id` + token). **Money is integer
cents** throughout. Status machine: `draft → finalized → paid | void`. A finalized
invoice is immutable (only payments / void follow).

Every field is **snake_case** (since 0.3.0, as the service speaks): options `base_url`, `org_id`; inputs and answers
`customer_id`, `unit_price_cents`, `total_cents`, `short_id`, …

```ts
import { createInvoiceClient } from '@baseworks/invoice'

const invoices = createInvoiceClient({
  base_url: process.env.INVOICE_SERVICE_URL!,
  token:    realmToken,   // a service forwards its request's `c.get('realm_token')`, never the raw Authorization header
  org_id:   activeOrgId,
})

// 1. draft — customer_id is a customers-service ref (validated + name snapshotted)
const draft = await invoices.create({
  customer_id: 'acct-42',
  currency: 'USD',
  lines: [
    { description: 'Consulting', quantity: 10, unit_price_cents: 15000 }, // $150.00 × 10
    { description: 'Setup',      quantity: 1,  unit_price_cents: 50000 },
  ],
})

// 2. finalize — assigns a per-org number, freezes lines + totals
const final = await invoices.finalize(draft.id, { document_date: '2026-07-01', due_date: '2026-08-01' })   // days; document_date defaults to today (UTC)

// 3. record payments — balance can't go below zero (overpayment is rejected)
await invoices.recordPayment(final.id, { amount_cents: 100000, method: 'bank', reference: 'TXN-1' })
await invoices.recordPayment(final.id, { amount_cents: 100000 }) // → status 'paid'

// 4. the ledger — one row per money movement
await invoices.transactions()                 // all org transactions
await invoices.invoiceTransactions(final.id)   // this invoice's payments

await invoices.list({ status: 'finalized' })
await invoices.get(final.id)
await invoices.void(final.id, 'issued in error')
```

Errors throw `InvoiceError` (`.status`, `.code`): `403 forbidden` (with the missing permission, e.g. `invoice.write`),
`409 not_draft` (edit a finalized invoice), `409 overpayment` / `409 already_paid`, `404 customer_not_found`.

### 1.1.0: sources, payment status, filters, fiscal state

```ts
// what is still owed, and what is late
await invoices.list({ payment_status: ['unpaid', 'partially_paid'] })
await invoices.list({ overdue: true, source: 'local', customer_id: 'cus_1' })   // filters combine

const inv = await invoices.get(id)   // inv.payment_status, inv.source, inv.external_refs, inv.metadata, inv.fiscal, inv.payments

// a provider's document, whole: creates or replaces by external_ref (system + id); `created`, `stale`
await invoices.mirror({ source: 'stripe', external_ref: { system: 'stripe', id: 'in_…', number, url, pdf_url, account_id, livemode },
  customer_id, currency, lines, subtotal_cents, tax_cents, total_cents, status: 'finalized', document_date, provider_updated_at })

await invoices.recordPayment(id, { amount_cents: 990, payment_id: 'pay_…' })     // the same payment_id twice records it once
await invoices.setFiscal(id, { status: 'submitted', system: 'gib', external_id })  // needs invoice.fiscal_update
```

The CLI lists with `--payment-status unpaid,partially_paid`, `--overdue`, `--source`, `--fiscal-status`, `--customer-id`, and shows
a PAYMENT column. A mirror (`source: stripe | manual`) is read-only except through `mirror`: `update`, `finalize` and `void`
throw `InvoiceError` `409 mirrored`.

### 2.1.0: refunds

```ts
// stripe-service (a service token) records a provider's refund of the payment 'pay_…': an upsert keyed by refund_id
await invoices.recordRefund(id, 'pay_…', 'stripe:re_…', { amount_cents: 300, status: 'pending' })
const inv = await invoices.recordRefund(id, 'pay_…', 'stripe:re_…', { amount_cents: 300, status: 'succeeded', document_date: '2026-12-09' })
inv.refunded_cents          // 300: the succeeded refunds
inv.refund_status           // 'partially_refunded' (or 'refunded' once they reach what was paid; 'none')
inv.status, inv.payment_status, inv.amount_paid_cents, inv.balance_cents   // unchanged: nothing is reversed
inv.payments![0]!.refunds   // [{ refund_id, amount_cents, status, document_date, created_at, updated_at }]

// an admin records a refund made by hand, on a payment entered by hand
await invoices.recordRefund(id, 'pay_bank_1', 'manual:r1', { amount_cents: 300, status: 'succeeded' })

await invoices.list({ refund_status: ['refunded', 'partially_refunded'] })
```

`status` is `pending`, `succeeded`, `failed` or `canceled` (`REFUND_STATUSES`). The upsert rule is pay-service's: the amount
never changes, `pending` never overwrites a final status, between final statuses the last write wins, and the same body
again writes nothing. Pending and succeeded refunds of a payment never exceed it. `InvoiceError` `403 provider_refund` (a
person with a provider's refund id), `404 payment_not_found`, `409 refund_exceeds_payment`, `409 refund_mismatch`,
`409 refund_id_taken`, `409 mirrored`, `409 provider_managed`. A person needs `invoice.refund_record` (admin).
`INVOICE_REFUND_STATUSES` lists the invoice's refund statuses. Transactions of kind `refund` (amount negative) and
`refund_reversal` (a succeeded refund that failed after, amount positive) appear in `transactions()`; rows never change.
No credit note is made and no number changes. The CLI shows `refunded` with its status and each refund on `get` (and a
REFUND column with `-o wide`) and filters with `--refund-status`. MCP: `invoice_get` and `invoice_list` show the fields and
`invoice_list` takes `refund_status`; there is no tool that records a refund.

## Upgrading to 2.0

The full list of renamed fields and changed rules is in the [service README](../../README.md#upgrading-to-20). For a caller:

- Read `document_date`, `due_date`, `paid_date`, `void_date` (`YYYY-MM-DD` strings, typed `DocumentDate` from
  `@baseworks/core`); `issued_at`, `due_at`, `issuedAt`, `dueAt` and `payments[].paid_at` are gone from answers.
- Send days. `issued_at` / `due_at` (finalize) and `issued_at` / `due_at` / `paid_at` / `voided_at` (mirror) are still
  accepted for this release, never together with the new names; `time_zone` is accepted and ignored.
- `number` is now set on every local invoice, also with an external number: print `display_number`.
- A payment or void dated before the invoice, or a `due_date` before `document_date`, is `400`; a finalize or set that lost its claim while waiting is `409 claim_lost` (retry).
- `finalize` can refuse with `409 date_before_series`; an external number can be changed, cleared, and is unique even
  against void invoices.
- Needs **invoice-service 2.0** and `@baseworks/core` ^0.6.0.

```ts
await invoices.finalize(id, { document_date: '2026-07-01', due_date: '2026-08-01', external_number: 'GIB2026000000001' })
await invoices.recordPayment(id, { amount_cents: 990, document_date: '2026-07-10' })
await invoices.void(id, 'issued in error', { void_date: '2026-07-11' })
await invoices.list({ from: '2026-07-01', to: '2026-07-31' })       // by document_date; newest first
await invoices.transactions({ from: '2026-07-01' })

await invoices.setExternalNumber(id, 'GIB2026000000002')            // set or change; needs invoice.fiscal_update
await invoices.clearExternalNumber(id)                              // frees it
await invoices.setExternalNumber(id, 'GIB2026000000002', { from_invoice_id: voidId })   // MOVE it from a void invoice, in one operation

await invoices.getNumbering()   // null (plain 1, 2, 3) or { prefix, digits, yearly, next, next_text, updated_at }
await invoices.setNumbering({ prefix: 'BSF', digits: 9, yearly: true, next: 148 })   // needs invoice.configure; never renumbers
// `year: 2025` says which year's counter `next` applies to (yearly only; default the current year, UTC)
await invoices.clearNumbering()
// invoice.number / number_text (internal), invoice.external_number, invoice.display_number
```

CLI: `invoices --from <date> --to <date>`; `invoices finalize <ref> --date <date> --due <date> --number <external>`;
`invoices pay <ref> --amount 9.90 --date <date>`; `invoices void <ref> --date <date>`; `invoices payments [<ref>] --from <date>`;
`invoices set-external-number <ref> <number> [--from-invoice <void invoice>]`; `invoices clear-external-number <ref>`;
`invoices numbering set --prefix BSF --digits 9 --yearly --next 148 [--year 2025]`, `invoices numbering clear`. The NO column shows
`display_number`, DATE the `document_date`.

### Deprecated names

Until 0.3.0 the client and the service spoke camelCase. A caller that has not moved (billing-service, stripe-service, apps)
still builds and runs: **every old name is kept as a deprecated alias** and goes when the last caller has moved.

| | Old | Now |
|---|---|---|
| options | `baseUrl`, `orgId` | `base_url`, `org_id` |
| invoice | `shortId`, `customerId`, `customerName`, `subtotalCents`, `totalCents`, `amountPaidCents`, `balanceCents`, `createdAt`, `updatedAt` | `short_id`, `customer_id`, `customer_name`, `subtotal_cents`, `total_cents`, `amount_paid_cents`, `balance_cents`, `created_at`, `updated_at` |
| line | `unitPriceCents`, `amountCents`, `productId` | `unit_price_cents`, `amount_cents`, `product_id` |
| transaction | `invoiceId`, `invoiceNumber`, `customerId`, `customerName`, `amountCents`, `createdAt` | `invoice_id`, `invoice_number`, `customer_id`, `customer_name`, `amount_cents`, `created_at` |
| inputs | `customerId`, `unitPriceCents`, `productId`, `issuedAt`, `dueAt`, `amountCents` | `customer_id`, `unit_price_cents`, `product_id`, `issued_at`, `due_at` (themselves deprecated, see 2.0), `amount_cents` |

On **answers** the old names are readable properties (`invoice.totalCents`) but not data: they are non-enumerable getters of
the snake_case field, so `JSON.stringify`, spreading and `toEqual` see the snake_case object only. On **inputs** the old names
are renamed to snake_case before they are sent, and the new name wins when both are given. The types carry the aliases
marked `@deprecated`. The method names (`recordPayment`, `invoiceTransactions`, …) are unchanged. The GraphQL module's schema is
camelCase, as that contract's own, and resolves from the snake_case data.

The service needs **invoice-service 0.3.0**: an older service answers camelCase and this client no longer reads it.

## CLI plugin

```ts
import { buildInvoiceCommand } from '@baseworks/invoice/cli'

program.addCommand(buildInvoiceCommand({ http, cliName: 'dtab' }))
// the CLI reads and sends the service's snake_case, so it needs invoice-service 0.3.0
// dtab invoices | inv   list (--status, --from, --to) · create · get · update · finalize · pay · void · set/clear-external-number
//   dtab invoices create --customer <ref> --currency USD --line "Consulting|10|150.00"
//   dtab invoices pay <ref> --amount 150.00 --method bank
//   dtab invoices payments [<ref>]   (the transaction ledger)
```

## MCP tools

`@baseworks/invoice/mcp` is the tool set a model uses, for an MCP server built with `@baseworks/mcp` (`composeTools(invoiceTools())`;
`ctx.clients.invoice` is an `InvoiceClient` built from the realm token). `@baseworks/mcp` is a dependency, the MCP SDK an
optional peer.

| Tool | Access | Permission |
|---|---|---|
| `invoice_list`, `invoice_get`, `invoice_transactions` | read | `invoice.read` |
| `invoice_create`, `invoice_update` (drafts only) | write | `invoice.write` |
| `invoice_finalize` (irreversible) | write | `invoice.finalize` |
| `invoice_set_external_number` (set or change), `invoice_clear_external_number` | write | `invoice.fiscal_update` |
| `invoice_numbering` | read | `invoice.read` |
| `invoice_configure_numbering` | write | `invoice.configure` |
| `invoice_record_payment` | write | `invoice.record_payment` |
| `invoice_void` (irreversible) | write | `invoice.void` |

The list tools are paged: `limit` (default 100, max 500) and `cursor` in, `next` out (null when there is nothing more). `offset` is still accepted for one release (not together with `cursor`).

`invoice_create` and `invoice_finalize` take `external_number`; `invoice_list` takes the same filters as the client (`external_number` too); `invoice_record_payment` takes `payment_id` and `document_date`; `invoice_void` takes `void_date`; `invoice_list` and `invoice_transactions` take `from` / `to`. There is no tool for the mirror upsert, the fiscal state or recording a refund (2.1): those are for services and for the tax-system extension. The external-number tools take the fiscal permission, as that is fiscal identity.

A tool is a thin wrapper over the same client, so it can never do what the API would refuse, and `permission` is the name
the service registered with org-service, used to hide a tool from somebody who may not use it. Money is integer cents; a
finalized invoice is never edited.

## Service integration

```ts
import { PROJECTIONS, POLICIES } from '@baseworks/invoice/projections'
import { InvoiceEvents, TransactionEvents } from '@baseworks/invoice/events'
```

Projections `invoices` → `read_invoices`, `transactions` → `read_transactions`
(one row per payment). Tenant = org id. Event payloads are snake_case since 0.3.0; older camelCase events still fold
(foldbase reads a snake_case path from a camelCase payload).

## See also

Service: `projects/invoice-service` · [ADR-010](../../../../docs/decisions/010-driptab-erp-decomposition.md).
