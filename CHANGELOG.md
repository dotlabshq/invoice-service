# Changelog

invoice-service and `@baseworks/invoice` are versioned together.

## 2.1.0

An invoice shows that its payment was refunded (December release plan, wave 1; stripe-service 1.6.0 calls it from
`charge.refunded`). Additive; see "Refunds (2.1)" in the [README](./README.md#refunds-21).

- `PUT /invoices/:ref/payments/:payment_id/refunds/:refund_id { amount_cents, status, document_date? }` — an upsert keyed by
  `refund_id` on the payment entry `payment_id`, for local, manual and mirrored invoices. Idempotent (the same body writes
  nothing) and order-proof (`pending` < `succeeded` < `failed` / `canceled`; a status behind the stored one changes nothing).
  `404 payment_not_found`, `409 refund_exceeds_payment` (succeeded refunds of a payment above its amount), `409 refund_mismatch`
  (a refund's amount changed), `409 refund_id_taken`, `400 date_before_payment` (mirrors exempt), future dates refused.
  New permission `invoice.refund_record` (member, write), registered with org-service at boot; service callers pass as on the
  payment route.
- The invoice answers `refunded_cents`; `payments[]` on `GET /invoices/:ref` answers `refunded_cents` and `refunds[]`.
  `payment_status` gains `partially_refunded` and `refunded` for a paid invoice with succeeded refunds. **Nothing is reversed**:
  `amount_paid_cents`, `balance_cents` and `status` (`paid`) stay, so a refunded invoice is never unpaid or overdue. A
  partially paid invoice with a refund keeps `partially_paid`. Invoices without refunds (all older ones) read `refunded_cents: 0`.
- `GET /invoices?payment_status=refunded|partially_refunded`. **Changed meaning:** `payment_status=paid` (and the derived value)
  no longer covers a paid invoice that has succeeded refunds; ask for `paid,partially_refunded,refunded` to get them all.
  `status=paid` is unchanged.
- Event `InvoicePaymentRefundRecorded`; a succeeded refund is a transaction of kind `refund` (amount negative, `refund_id`,
  `document_date`) in `/transactions` and `/invoices/:ref/payments`. `TransactionRecorded` gains `refund_id`, `refund_status`;
  `PaymentRecorded` gains `refund_state`. New read-model columns (`refunded_cents`, `refund_state`, `refunds`; `refund_id`,
  `refund_status`) are added at boot.
- **No credit note and no change to numbers**: a credit note is a separate, later decision (accounting's).
- Client `recordRefund(ref, payment_id, refund_id, input)`, types `RecordRefundInput`, `InvoiceRefund`, `RefundStatus`,
  `PAYMENT_STATUSES`, `REFUND_STATUSES`; the list filter takes the new values; GraphQL `refundedCents`. MCP: `invoice_get` and
  `invoice_list` describe the fields and `invoice_list` takes the new filter values; **no MCP tool records a refund** (still 12
  tools). CLI: `get` shows the refunded amount, the payment status and each refund; `--payment-status` takes the new values.
- Manifest capability `refunds`; `api_version` stays 2.0 (additive).
- **No rollback once a refund event is written:** a 2.0 service does not fold `InvoicePaymentRefundRecorded` and would show
  the invoice as plainly paid. Deploy the service before stripe-service 1.6.0.

## 2.0.0

Workspace ADR 0010: one business date per document, and two invoice numbers with two names. **Read "Upgrading to 2.0" in
the [README](./README.md#upgrading-to-20)** for every renamed field and changed rule. Publish `@baseworks/core` 0.6.0
first and deploy the service before its callers; treat it as one-way.

- **Breaking:** `issued_at` → `document_date`, `due_at` → `due_date` (calendar days); answers carry only the new names.
  `payments[].paid_at` → `document_date` + `created_at`. The client's `issuedAt` / `dueAt` aliases and the GraphQL `dueAt`
  are gone. The numbering `time_zone` is gone. `api_version` 2.0.
- Payments take `document_date`, voids `void_date`; invoices answer `paid_date`, `void_date`, `void_reason`,
  `display_number`. Mirrors use the same names. The old ms inputs and `time_zone` are accepted for this release.
- **Breaking:** every local invoice takes an internal number at finalize, also with an external number;
  `409 date_before_series`; no future `document_date`; the external number can be changed and cleared (also on void
  invoices; `DELETE /invoices/:ref/external-number`) and is unique among all invoices that hold one.
- **Review fixes (still 2.0.0, never published):**
  - claims are fenced: a finalize or an external-number set confirms its claims right before it writes, so a claim taken over
    after its lease ran out cannot write (`409 claim_lost`); a failed or refused write gives its external number back at once;
  - invoices finalized by 1.2.x with an external number (`number` 0) answer `number_text: null`, `display_number` is the
    external number as it is now;
  - `PUT /invoices/:ref/external-number { external_number, from_invoice_id }` moves a number from a void invoice in one
    operation (an event on each side; a draft's change is kept as `previous_external_number`); client, CLI
    (`--from-invoice`) and MCP (`from_invoice_id`) take it;
  - a payment's `document_date` or a `void_date` before the invoice's is `400 date_before_invoice`, a `due_date` before
    `document_date` is `400 due_before_document_date` (mirrors exempt);
  - `payments` of an invoice are read in full (was cut at 500); `PUT /settings/numbering` takes `year`;
  - a source scan (`d6-source-scan.test.ts`) fails if business code reads `created_at` or the clock to decide a period, a
    number or a balance; the MCP descriptions of finalize, payment and void say what an omitted day means.
  - Kept as decided: a mirror requires `document_date`; a void mirror without `void_date` keeps none; legacy rows are read
    as UTC days (Istanbul invoices finalized between 00:00 and 03:00 local show the day before); duplicate external numbers on
    void / replacement pairs from 1.2.x remain; no rollback to 1.2.x after 2.0 has written.
- `from` / `to` on the invoice and transaction lists; both ordered by (`document_date`, `created_at`, `id`).
- Client `clearExternalNumber`, `void(ref, reason, { void_date })`; CLI `clear-external-number`, `--date`, `--from`,
  `--to`; MCP tool `invoice_clear_external_number` (12 tools). Depends on `@baseworks/core` ^0.6.0.

## 1.2.3

**Deploy the service before a server picks up this client:** against an older service `invoice_list` and `invoice_transactions` say `next: null` although there is more.

- `GET /invoices`, `/transactions` and `/invoices/:ref/payments` answer `next_offset`; the last takes `limit` / `offset`.
  Default page sizes are unchanged (50, 100, 100). Rows created in the same millisecond now order by `id`.
- Client: `listPage()`, `transactionsPage()`, `invoiceTransactionsPage()`.
- **MCP:** `invoice_list` and `invoice_transactions` are paged: `limit` default 100, max 500 (was 25, max 100), `cursor`
  in, `next` out. With a `ref`, `invoice_transactions` pages too. `offset` is deprecated, still accepted for this
  release, and refused together with `cursor`.

## 1.2.2

- `@baseworks/invoice` takes `@baseworks/mcp` 0.3.0: every `invoice_*` MCP tool refuses an unknown argument, top-level and nested,
  with a "did you mean" message, where it used to drop it. No API or tool change otherwise; the service code is unchanged.

## 1.2.1

An invoice issued elsewhere (the e-Arşiv / GİB portal) gets its number after it is finalized. Additive.

- **`PUT /invoices/:ref/external-number`** `{ external_number }`, needs `invoice.fiscal_update`: once, on a finalized or paid
  invoice of source `local` or `manual` without one. `409 use_update` (draft), `409 external_number_set`, `409 void`,
  `409 mirrored` (`stripe`), `409 external_number_taken`; the same number again is `200` and writes nothing. `number`,
  `number_text` and the series are not touched. A wrong number is corrected by void and re-issue only.
- Event `InvoiceExternalNumberSet`. Client `setExternalNumber(ref, external_number)`, CLI `invoices set-external-number`,
  MCP tool `invoice_set_external_number` (write, `invoice.fiscal_update`); capability `set-external-number`.
- **Fixed (1.2.0):** two concurrent writes could both give existing invoices the same `external_number` (draft `PATCH` or
  finalize): a claim whose invoice did not hold the number *yet* was taken over at once. A claim now records the invoice
  version its write emits at (`ExternalNumberClaimed.invoice_version`) and is waited for while that write is in flight.
- A create or `PATCH` refused for bad metadata no longer claims the external number first.

## 1.2.0

From tallyroll's first real use (request 2026-11-21, item 1): an organization continues an existing e-Fatura series. Additive.

- **Numbering series** per organization: `GET/PUT/DELETE /settings/numbering` (`invoice.read` / new `invoice.configure`, admin),
  `{ prefix, digits, yearly, next }`; a number is prefix (3 uppercase letters or digits) + issue year + counter zero-padded to
  `digits` (`BSF2026000000148`). `yearly` restarts the counter each calendar year; `next` continues a series and only goes
  forward. Without a series: 1, 2, 3 as before. Changing the series never renumbers a finalized invoice.
  `time_zone` (IANA, validated; UTC when none is set; kept when a later change omits it): the year in the number and the yearly
  restart follow the issue date in that zone. A change that omits `next` keeps a starting point not yet reached.
- **Fixes a concurrency bug present since 1.0:** writes read the invoice before they read the stream version, so a competing write
  could slip between: two finalizes of one invoice both succeeded (a hole in the numbers), concurrent payments overwrote each
  other, an invoice finalized or paid in between could still be edited or voided. Version first, then the row.
- **Gap-free and race-free numbers.** The `nextNumber` race is closed: a claim stream per (series, counter), written at expected
  version, serializes finalizes; a failed finalize gives its number back; a crashed claim expires after 10 s. Tests hammer
  concurrent finalizes.
- **`external_number`** (≤64 chars) on a local invoice: on create, on a draft's patch, or at finalize; in every answer;
  `GET /invoices?external_number=` exact; unique among non-void invoices (`409 external_number_taken`). Given, it IS the number
  and the series does not advance.
- Every invoice answers `number_text` (the number as printed) next to `number` (the counter). `number` is `null` for an invoice
  with an external number.
- Client: `getNumbering()`, `setNumbering()`, `clearNumbering()`, `external_number` on create/finalize/list; CLI `numbering`,
  `numbering set|clear`, `--number`, `--external-number`; MCP `invoice_numbering`, `invoice_configure_numbering`, `external_number`
  on `invoice_create`/`invoice_finalize`/`invoice_list`.
- Events: `InvoiceFinalized` gains `number_text`, `series_key`, `external_number`; `InvoiceDrafted`/`InvoiceUpdated` gain
  `external_number`; new `numbering` aggregate (`NumberingConfigured`, `NumberingCleared`, `NumberClaimed`, `NumberReleased`,
  `ExternalNumberClaimed`). Old events fold with the new defaults.
- Verified, not changed: VAT on a subscription invoice that billing raises (see `src/__tests__/tax-behaviour.test.ts`): plans carry
  no tax, the invoice total is the plan price with `tax_cents: 0`.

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
