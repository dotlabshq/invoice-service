# invoice-service

The per-org **accounts-receivable ledger** capability service (ADR-010).
Foldbase-backed, org-scoped (tenant = org id). Membership via org-service; invoices
reference a customer, resolved + validated against customers-service.

- **Client / CLI / MCP tools**: [`@baseworks/invoice`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.

**In the local realm:** port 3010, published by the gateway at `/v1/invoice`.
From the workspace root: `just start invoice` · `just logs invoice` · `just restart invoice`.
See the workspace [README](../../README.md) for the whole map and
[AGENTS.md](../../AGENTS.md) for the rules every service here follows.

## Model

`draft → finalized → paid | void`. Money is **integer cents**. Finalize dates the invoice, assigns a
per-org number, freezes lines + totals (immutable after). Payments apply to the
balance (overpayment rejected) and, in addition to updating the invoice, write a
row to the **transaction ledger** (`read_transactions`, one row per money movement).

## Surfaces

The mounts follow the workspace ADR 0003:

| Mount | What |
|---|---|
| `/api` | The API, discovery (`/api/.well-known/service`) and the contract (`/api/openapi.yaml`). A gateway publishes it at `/v1/invoice`, replacing that prefix with `/api`. |
| `/healthz` | Liveness, at the root only. |
| `/ui`, `/_` | Not mounted: this service has no pages and no service-to-service routes yet. |
| `/` and `/v1` | **Legacy aliases** of the same routes, with the same gates, for callers that predate `/api` (stripe-service and billing-service through the published client, a gateway that strips `/v1/invoice` without adding `/api`). They go once every caller names `/api`. |

`Authorization: Bearer <realm token | bwt_ API token>` + `X-Org-Id: <org>` (an id, a slug or a short id). Paths below are
under `/api`.

| Method | Path | Needs |
|---|---|---|
| `GET` | `/invoices` | `invoice.read` — list, every row with its `payment_status` (`?from`, `?to`, `?status`, `?payment_status=unpaid,partially_paid`, `?overdue=true`, `?source=`, `?fiscal_status=`, `?customer_id=`, `?external_number=`, `?limit&offset`, answers `next_offset`; filters combine with AND). `/transactions` and `/invoices/:ref/payments` take `from`, `to`, `limit&offset` and answer `next_offset` too |
| `GET` | `/invoices/:ref` | `invoice.read` — one invoice (lines, totals, balance, `payments`) |
| `GET` `PUT` `DELETE` | `/settings/numbering` | `invoice.read` / `invoice.configure` — the numbering series |
| `PUT` | `/invoices/mirror` | `invoice.mirror` — keep a provider's document as an invoice (create or replace) |
| `PUT` | `/invoices/:ref/fiscal` | `invoice.fiscal_update` — record the invoice's state with a tax system |
| `PUT` `DELETE` | `/invoices/:ref/external-number` | `invoice.fiscal_update` — set, change or clear the number another system gave an issued invoice |
| `POST` | `/invoices` | `invoice.write` — create a draft (resolves the customer) |
| `PATCH` | `/invoices/:ref` | `invoice.write` — edit a draft |
| `POST` | `/invoices/:ref/finalize` | `invoice.finalize` — assign number + freeze |
| `POST` | `/invoices/:ref/payments` | `invoice.record_payment` — record a payment |
| `PUT` | `/invoices/:ref/payments/:payment_id/refunds/:refund_id` | `invoice.refund_record` — record a refund of that payment, or a change of its status (2.1) |
| `POST` | `/invoices/:ref/void` | `invoice.void` — void |
| `GET` | `/invoices/:ref/payments` | `invoice.read` — this invoice's transactions |
| `GET` | `/transactions` | `invoice.read` — the org's whole payment ledger |

Every field is **snake_case** (`short_id`, `customer_id`, `total_cents`, `unit_price_cents`, …). A request body that still
uses the old camelCase names (`customerId`, `unitPriceCents`, `productId`, `issuedAt`, `dueAt`, `amountCents`) is read the
way it was meant; answers are snake_case only. The contract is [`openapi.yaml`](./openapi.yaml).

## Upgrading to 2.0

Workspace [ADR 0010](../../docs/adr/0010-document-dates-and-numbers.md). Business dates are calendar days (`YYYY-MM-DD`, no
time zone) read through `@baseworks/core`; `created_at` and `updated_at` stay, for audit.

### Renamed fields

Answers carry only the new names.

| Where | Before | 2.0 |
|---|---|---|
| invoice | `issued_at` (ms) | `document_date` (day; `null` while a draft) |
| invoice | `due_at` (ms) | `due_date` (day) |
| invoice | not answered | `paid_date`, `void_date`, `void_reason`, `display_number` |
| invoice `payments[]` | `paid_at` (ms, server time) | `document_date` (day of the payment), `created_at` (ms) |
| transaction | — | `document_date` |
| finalize input | `issued_at`, `due_at` | `document_date`, `due_date` |
| mirror input | `issued_at`, `due_at`, `paid_at`, `voided_at` | `document_date`, `due_date`, `paid_date`, `void_date` |
| payment input | — | `document_date` |
| void input | — | `void_date` |
| numbering | `time_zone` | gone |
| client types | `issuedAt`, `dueAt` aliases | gone |
| GraphQL | `dueAt: Float` | `documentDate: String`, `dueDate: String` |

For **this release only**, the old inputs are still read: `issued_at`, `due_at` (and `issuedAt`, `dueAt`), `paid_at`,
`voided_at` as the UTC day of the instant (`0` = none), never together with the new name (`400 bad_request`); `time_zone`
on `PUT /settings/numbering` is accepted and **ignored**.

### Changed rules

- **Every local invoice takes an internal number at finalize**, also one with an `external_number` (before: `number` 0 and
  the external number as `number_text`). Invoices already finalized that way stay as they are.
- **Numbers and dates rise together**: a finalize whose `document_date` is before the latest numbered invoice of the same
  series is `409 date_before_series`. A series that already holds a future-dated invoice refuses until that day.
- **A `document_date` or `void_date` is never in the future** (UTC). Before, `issued_at` could be.
- **Dates keep their order between documents**: a payment's `document_date` or a `void_date` before the invoice's
  `document_date` is `400 date_before_invoice`, and a `due_date` before the `document_date` is
  `400 due_before_document_date`. A mirror is exempt: it holds the provider's facts as they came.
- **The year of a number is the year of `document_date`**; no time zone. A caller that wants its own calendar day sends it:
  the default is today in UTC.
- **The external number is not set once any more**: `PUT` changes it, `DELETE` clears it, on finalized, paid and **void**
  invoices (`409 void` and `409 external_number_set` are gone from that route). A Stripe mirror stays refused.
- **It is unique among the invoices that hold one, void ones included**: to move it, clear it first, or send
  `from_invoice_id` (below) and it moves in one operation.
- **An invoice finalized by 1.2.x with an external number** (`number` 0) answers `number: null` and `number_text: null`
  (before, `number_text` held the external number); `display_number` is its external number as it is now, or null.
- **A claim that outlived its lease is fenced**: a finalize or a set whose number was taken over while it waited is
  `409 claim_lost` (retry), and writes nothing. A finalize that fails gives its external number back at once.
- **`PUT /settings/numbering` takes `year`** (a yearly series): which year's counter `next` applies to; default the
  current year (UTC). `next: 500, year: 2025` continues the 2025 series without touching 2026.
- **Every payment of an invoice is read** (`payments` is no longer cut at 500).
- **A mirror needs a `document_date`** (or the deprecated `issued_at`).
- **Lists** take `from` / `to` and are ordered newest first by (`document_date`, `created_at`, `id`), no longer by creation
  time; drafts come first and are left out by a window.
- **Overdue** is a due date before today (UTC); before, an instant before now.
- `api_version` in the manifest is `2.0`.

### Kept as they are (decided in review)

A mirror requires a `document_date` (the provider always has one: no "today" default). A void mirror without `void_date`
keeps none. Legacy rows are read as UTC days (an Istanbul invoice finalized between 00:00 and 03:00 local shows the day
before). Duplicate external numbers on void / replacement pairs from 1.2.x remain until one is cleared. There is no
rollback to 1.2.x after 2.0 has written.

### Deploy

Publish `@baseworks/core` 0.6.0 first. Deploy the service before any caller takes the 2.0 client: a 1.x service ignores
`document_date`. Nothing is migrated or rewritten: rows from before are read as days. **Rolling back to 1.2.x** shows
invoices written by 2.0 with no issue or due date, and its numbering would not see their dates: treat 2.0 as one-way.

## Who may do what

This service decides nothing by role. At boot it tells org-service what its actions ask for (the app `invoice`,
`POST /_/apps/register`, retried in the background; until it succeeds everybody is refused), and for each request it
asks org-service, with the caller's own token, which of them the caller has in that organization. Each route names the
one it needs; no route is open by default, and when org-service cannot be asked the answer is `502 authz_unavailable`, not
yes. A permission answer is remembered for a few seconds **per credential** (`credentialKey(principal)`), never per person:
the same person's session, read-only token and agent get different answers.

| Action | Minimum role | Access | For |
|---|---|---|---|
| `invoice.read` | viewer | read | listing and reading invoices and payments |
| `invoice.write` | member | write | drafting, editing a draft |
| `invoice.finalize` | member | write | issuing a draft (number, frozen) |
| `invoice.record_payment` | member | write | recording money received |
| `invoice.refund_record` | member | write | recording that a payment was given back, or that such a refund moved (2.1) |
| `invoice.void` | member | write | cancelling an issued invoice |
| `invoice.mirror` | member | write | the mirror upsert (stripe-service, a person's hand-entered documents) |
| `invoice.fiscal_update` | admin | write | the fiscal state, and the external number of an issued invoice; nobody gets it by being able to write |
| `invoice.configure` | admin | write | the numbering series |

A read-only credential (a read-only API token, an agent or key with read access) can read and never write. A service token
is a plane caller acting as itself (stripe-service records payments and refunds this way): it is not asked about, and which services may
do what is not narrowed yet.

Who is acting is on every event: each emit carries the audit envelope of the request (`auditOf(c, { org_id })`), and the
event's `actor` is `user:<id>`, `agent:<name>@<handle>`, `machine:<key>@<org>` or `service:<name>`.

## Refunds (2.1)

A refund made in the provider (Stripe's `charge.refunded`, which stripe-service 1.6.0 forwards) or by hand reaches the
invoice it paid. The shape is the smallest useful one:

- **Recorded on the payment.** `PUT /invoices/:ref/payments/:payment_id/refunds/:refund_id { amount_cents, status, document_date? }`,
  where `payment_id` is the one the payment was recorded with (`POST /invoices/:ref/payments`). `status` is `pending`,
  `succeeded`, `failed` or `canceled`; only `succeeded` refunds count. Unknown payment: `404 payment_not_found`. Local, manual
  **and mirrored** invoices take it: a mirror's document is the provider's, but a refund, like the payment entry before it, is
  a payment fact.
- **Idempotent and order-proof.** An upsert keyed by `refund_id`: the same body again writes nothing (an omitted
  `document_date` keeps the stored day), a status change writes one event. Statuses are ordered `pending` < `succeeded` <
  `failed` / `canceled` (final), and one behind the stored status is a late delivery that changes nothing, so the end state
  does not depend on the order the webhooks came in. A succeeded refund can still fail (the bank returns it) and is then no
  longer counted. A refund's amount does not change (`409 refund_mismatch`); a `refund_id` is one refund in the organization
  (`409 refund_id_taken`).
- **Never more than the payment.** The succeeded refunds of one payment add up to at most its amount
  (`409 refund_exceeds_payment`, with `payment_amount_cents` and `refunded_cents`). The invoice's row holds its refunds and the
  event is written at the version the decision read, so two refunds racing cannot both pass.
- **Nothing is reversed.** `amount_paid_cents`, `balance_cents` and `status` stay: a refunded invoice is still `paid`, so it is
  never listed as unpaid or overdue. The invoice answers `refunded_cents` (the succeeded refunds), and a paid invoice's
  `payment_status` is `partially_refunded`, or `refunded` once they reach the amount paid. **A partially paid invoice with a
  refund keeps `partially_paid`** (it is still owed; `refunded_cents` shows the refund). `GET /invoices/:ref` lists each
  payment's `refunded_cents` and `refunds[]`. `?payment_status=refunded,partially_refunded` filters by them, and `paid` no
  longer returns paid invoices that were refunded.
- **Dates** (ADR 0010): `document_date` absent is today (UTC), a future one is refused, and it is not before the payment's day
  (`400 date_before_payment`); mirrors are exempt from the order rule, as in 2.0.
- **The ledger.** A succeeded refund is a transaction of kind `refund` with a negative amount and its `document_date` in
  `/transactions` and `/invoices/:ref/payments` (one row per `refund_id`, following its status; pending, failed and canceled
  refunds moved no money and are not listed there). The invoice is written first; a ledger write a crash left behind is
  written by the next delivery of that refund.
- **Event** `InvoicePaymentRefundRecorded` on the invoice (`refund_id`, `payment_id`, `amount_cents`, `status`,
  `previous_status`, `document_date`, and the invoice's absolute `refunded_cents`, `refund_state`, `refunds`);
  `TransactionRecorded` of kind `refund` gains `refund_id`, `refund_status`; `PaymentRecorded` gains `refund_state`.
- **No credit note and no number.** Recording a refund issues no document, voids nothing and changes no number. Whether a
  refund should also produce a credit note (an e-Fatura iade faturası, say) is a separate, later decision, waiting on
  accounting; billing does nothing automatically either.

Once a refund event is written there is no rollback to 2.0: a 2.0 service does not fold `InvoicePaymentRefundRecorded` and
reads the invoice as plainly paid.

## One record per invoice, whatever its source (1.1.0)

`source` is `local` (made here: driptab or a person; every invoice that predates 1.1.0), `stripe`, or `manual` (entered by a
person from a document issued elsewhere). Every invoice also has `external_refs` (`[{ system, id, number?, url?, pdf_url?,
account_id?, livemode? }]`, at most 10), `metadata` (at most 50 snake_case keys; a string of at most 500 characters, a number,
a boolean or null each), `tax_cents`, `fiscal` and a derived `payment_status`.

- **A mirror is the provider's document, not a second issue.** `PUT /invoices/mirror` carries the provider's current document
  whole and creates or replaces the invoice by `(org, system, external id)`. It never takes a number from the organization's
  own sequence (the provider's number is in `external_refs`). A document older than the one stored (`provider_updated_at`) is
  ignored (`stale: true`); an identical one writes nothing; two racing upserts make one invoice (the stream id is made from the
  key). `source: local` is `422`.
- **A mirror is read-only through the API.** `PATCH`, `finalize`, `void`, and a payment without a `payment_id` on a `stripe`
  invoice answer `409 mirrored` (with `source`). Only the mirror upsert changes it. A hand-entered (`manual`) document takes a
  hand-entered payment.
- **The payment link has one source: the pay record.** `POST /invoices/:ref/payments` takes `payment_id`, the idempotency key:
  the same one twice answers the invoice unchanged (it used to count a retried payment twice, whatever the `reference`); on
  another invoice it is `409 payment_id_taken`. Each payment is one entry of the ledger (`GET /invoices/:ref` lists them as
  `payments`), and paid status and `amount_paid_cents` follow from them. If a call dies between its two writes the retry
  finishes it. Allowed on mirrors too: it is how a Stripe payment reaches its mirror, and a mirror takes the amount the
  provider says (it may differ from the total).
- **`payment_status`** is `unpaid`, `partially_paid`, `paid`, or `not_due` (a draft and a void invoice); since 2.1 also
  `partially_refunded` and `refunded` (see Refunds). The list shows it on
  every row and filters by it, by `overdue=true` (finalized, so owed, with a due date before today), `source`, `fiscal_status`
  and `customer_id`.
- **Fiscal state** (`not_submitted`, `queued`, `submitted`, `accepted`, `rejected`, `cancelled`) is changed only through
  `PUT /invoices/:ref/fiscal`, which needs `invoice.fiscal_update`, on any invoice that is not a draft. Each change is an
  event and audited; the moves allowed are in `openapi.yaml`. **invoice-service sends nothing to any tax system**: the
  accounting product's e-invoicing extension calls this API with that permission.

Events: `InvoiceMirrored`, `InvoiceFiscalChanged`; `PaymentRecorded` and `TransactionRecorded` gain `payment_id`;
`InvoiceDrafted` / `InvoiceUpdated` gain `source` / `metadata`. All additive: old events fold with the new defaults (`local`,
no refs, `{}`, no tax, no fiscal state). Rolling back to 1.0 leaves mirrors unreadable as invoices, so treat 1.1.0 as one-way.

## Dates

- `document_date` is the one date a period, a number, a balance or a list follows. Given at finalize (default today, UTC); a
  draft has none. A payment has its own (`POST /invoices/:ref/payments`, default today); `paid_date` is derived from the one
  that settled the invoice. A void has `void_date` (default today) and `void_reason`.
- Events written before 2.0 hold `issued_at` / `due_at` / `paid_at` / `voided_at` in epoch millis; the service reads them as
  UTC days. A list asks the read model for old and new rows apart and merges them, so no migration or rebuild is needed.

## Numbers

Two numbers with two names.

- **Internal** (`number`, `number_text`, `series_key`): the service's own series, assigned at finalize to every local invoice,
  never changed or reused; a void invoice keeps it. A mirror has none.
- **A series per organization**, set with `PUT /settings/numbering` (`invoice.configure`): `{ prefix, digits, yearly, next }`.
  A number reads `PREFIX` (3 uppercase letters or digits) + the **year of `document_date`** + the counter zero-padded to
  `digits`: prefix `BSF`, 9 digits, counter 148 → `BSF2026000000148` (the e-Fatura shape). `yearly: true` restarts the
  counter each calendar year; `next` continues an existing series and can only go forward (`409 next_behind`). `GET` shows
  `next` and `next_text` (for today); `DELETE` goes back to plain 1, 2, 3. A different prefix is a different series.
  **Changing the series never renumbers a finalized invoice.**
- **Numbers and dates rise together** inside a series: a finalize dated before its latest numbered invoice is
  `409 date_before_series` (with `latest_invoice_id`, `latest_number_text`, `latest_document_date`).
- **Fenced.** A claim holds for 10 seconds, and a write can outlive that. So right before it writes, a finalize (or a set of
  an external number) confirms each claim it holds by appending to the claim's stream at the version it claimed: if
  another writer took the claim over, that append is refused and the write does not happen (`409 claim_lost`). A refused or
  failed write gives back the number and the external number it held.
- **Gap-free and race-free.** The next counter is read from what has been finalized, and two finalizes that pick the same
  counter are told apart by a claim: a stream of its own written at expected version, so only one wins and the other looks
  again. A claim is given back when its finalize fails. A process that dies between the two leaves a claim that expires after
  10 seconds, so even that opens no gap. The series' `digits` bound the counter: past them `409 series_exhausted`.
- **External** (`external_number`, up to 64 characters, no stray spaces): a number another system gave a local invoice. Set on
  create, on a draft's `PATCH` (`null` clears) or at finalize (`409 external_number_set` if the draft has a different one);
  `GET /invoices?external_number=` is exact. **Unique among the invoices that hold one**, void ones included
  (`409 external_number_taken`).
- **`display_number`** (read only) is the external number if there is one, else `number_text`.
- Records are linked by invoice id, never by either number.

### The external number of an issued invoice

`PUT /invoices/:ref/external-number` `{ external_number }` sets or changes it; `DELETE` clears it. Both need
`invoice.fiscal_update`; `PATCH` stays closed on an issued invoice.

- **Moving**: `PUT /invoices/:ref/external-number { external_number, from_invoice_id }` takes the number from a **void**
  invoice (`from_invoice_id`: id or short id) and puts it on this one under one claim, so nobody can take it in between.
  One event on each side: `InvoiceExternalNumberCleared { previous, moved_to }` on the void one and
  `InvoiceExternalNumberSet { external_number, previous, moved_from }` here, each with the actor. `409 from_not_void`,
  `409 from_number_mismatch`, `400 bad_move`. A draft's changed external number is kept in its `InvoiceUpdated` event as
  `previous_external_number`.
- On a **finalized, paid or void** invoice that is not a Stripe mirror (a hand-entered `manual` document takes it too, as
  before). `409 use_update` for a draft, `409 mirrored` for a `stripe` mirror.
- The same number again, or clearing none, answers `200` and writes nothing.
- A number is **moved** by clearing it where it is, then setting it on the other (a void invoice and its replacement).
- Events `InvoiceExternalNumberSet { external_number, previous, moved_from?, at }` and
  `InvoiceExternalNumberCleared { previous, moved_to?, at }`, with the actor.

## Writes decide on the version they write

Every write reads the stream's version first and the invoice second, then emits at that version: a competing write is either seen
or makes this one a `409 conflict` (retry). Until 1.2.0 the order was the other way round, so two concurrent finalizes could both
succeed (leaving a hole in the numbers) and two concurrent payments could overwrite each other.

## Customers

An invoice references a customer. On create and update the reference (id, short id or external id) is resolved against
customers-service with `@baseworks/customers` (snake_case options), **forwarding the request's realm token** and the
organization it resolved: an API token never travels past this service. The customer's name is snapshotted onto the invoice.

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3) — a
console sends the id it has, a CLI that ran `use acme` sends the slug. The org
id is also the storage tenant, and invoice numbers are consecutive *per tenant*,
so taking the header verbatim would give one organization two number sequences.
`requireOrg` (`@baseworks/org/hono`) resolves it through the PDP, and the canonical id is what this service stores against.

## Stored events

Payload fields are snake_case since 0.3.0 (`customer_id`, `subtotal_cents`, `short_id`, …), and so are the lines inside
`lines` (`unit_price_cents`, `amount_cents`, `product_id`). Events written before are camelCase and stay so in the log: foldbase
reads a snake_case path from a camelCase payload, and the store reads old lines. **A release that writes snake_case cannot
be rolled back**: 0.2.x reads the new events as if their fields were missing. Deploy it after foldbase 0.5.1 (the version
with the fallback) and after org-service, which must know how to register apps.

## Env

| Variable | |
|---|---|
| `FOLDBASE_SERVICE_URL` | the shared foldbase |
| `ORG_SERVICE_URL` | org-service's own address (membership, permissions, registration) |
| `CUSTOMERS_SERVICE_URL` | customers-service (its `/` mount or `/api`) |
| `AUTH_URL` | auth-service's API: accepts `bwt_` API tokens (the exchange) and gives this service its own token to register with |
| `INVOICE_SERVICE_CLIENT_ID` | the name it registers as; default `invoice` |
| `INVOICE_SERVICE_CLIENT_SECRET` | its secret at auth-service (`AUTH_SERVICE_CLIENTS`) |
| `INVOICE_PERMISSION_CACHE_SECONDS` | how long a permission answer is kept; default 15 |
| `APP_PUBLIC_URL` | the origin it tells org-service it lives at (optional) |
| `JWT_SECRET` | only in a realm still on the shared secret |
| `PORT` | default 3000 |

## MCP tools

`@baseworks/invoice/mcp` exports `invoiceTools()` for an MCP server built with `@baseworks/mcp` (`invoice_list`,
`invoice_get`, `invoice_numbering`, `invoice_transactions`, `invoice_create`, `invoice_update`, `invoice_finalize`,
`invoice_set_external_number`, `invoice_clear_external_number`, `invoice_record_payment`, `invoice_configure_numbering`, `invoice_void`). See the [client README](./clients/ts/README.md). mcp-service has not composed them yet. There is no tool to record a refund: refunds come from stripe-service (or a person, through the API); `invoice_get` and `invoice_list` show them.

## Tests

`pnpm test`: the principal matrix (every write route × every kind of principal, refused writes store nothing), the audit
envelope per kind, old-shaped events beside new ones, the surfaces, the source grep, and
`src/__tests__/e2e/realm.e2e.test.ts`: real auth, iam, org and customers in one process. `refunds.test.ts` covers 2.1.

## Run

From the workspace root: `just start invoice` (see the workspace
[README](../../README.md)). A container image is built with this repo's own
justfile — `just build-docker <tag>` → `ghcr.io/dotlabshq/invoice-service:<tag>` — but the
local cluster manifests in `deploy/local` do not carry this service yet; only
auth, org and iam are published there.
