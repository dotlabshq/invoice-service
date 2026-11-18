# Changelog

invoice-service and `@baseworks/invoice` are versioned together.

## 1.1.0

One invoice record for every source, and invoices tied to payments (clave #188). All additive: no caller changes, no event
history rewritten, old events fold with the new defaults.

- Every invoice has `source` (`local` | `stripe` | `manual`; `local` for everything before 1.1.0), `external_refs`, `metadata`,
  `tax_cents`, a derived `payment_status` (`unpaid` | `partially_paid` | `paid` | `not_due`) and `fiscal`.
- `PUT /invoices/mirror` (new permission `invoice.mirror`): the provider's document, whole, created or replaced by (system,
  external id); idempotent, ignores a stale document, never takes a local number. A mirror is read-only through the API
  (`409 mirrored`).
- `POST /invoices/:ref/payments` takes `payment_id`, the idempotency key. **Fixes** a retried payment being counted twice, and a
  call that died between its two writes. `payment_id` on `PaymentRecorded` and `TransactionRecorded`.
- `GET /invoices/:ref` includes `payments`.
- `GET /invoices` shows `payment_status` on every row and filters by `payment_status`, `overdue`, `source`, `fiscal_status` and
  `customer_id` (and the existing `status`); filters combine with AND. The client, the CLI (`--payment-status`, `--overdue`,
  `--source`, `--fiscal-status`, `--customer-id`) and the `invoice_list` MCP tool take the same filters.
- `PUT /invoices/:ref/fiscal` (new permission `invoice.fiscal_update`, admin): the fiscal state, with its moves, each change an
  audited `InvoiceFiscalChanged` event. invoice-service sends nothing to any tax system.
- Client: `mirror()`, `setFiscal()`, `recordPayment({ payment_id })`, `list()` filters; `invoice_record_payment` takes `payment_id`.
- Events: `InvoiceMirrored`, `InvoiceFiscalChanged`. Manifest: `invoice.mirror`, `invoice.fiscal_update`.

## 1.0.0

The first major on the November 2026 realm: snake_case, permissions from org-service, the audit envelope, `/api`. See the README.

## 0.3.0

The realm upgrade itself (`/api`, permissions, audit, snake_case, MCP tools); camelCase names kept as deprecated aliases in the client.
