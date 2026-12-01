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

`draft → finalized → paid | void`. Money is **integer cents**. Finalize assigns a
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
| `GET` | `/invoices` | `invoice.read` — list, every row with its `payment_status` (`?status`, `?payment_status=unpaid,partially_paid`, `?overdue=true`, `?source=`, `?fiscal_status=`, `?customer_id=`, `?external_number=`, `?limit&offset`, answers `next_offset`; filters combine with AND). `/transactions` and `/invoices/:ref/payments` take `limit&offset` and answer `next_offset` too |
| `GET` | `/invoices/:ref` | `invoice.read` — one invoice (lines, totals, balance, `payments`) |
| `GET` `PUT` `DELETE` | `/settings/numbering` | `invoice.read` / `invoice.configure` — the numbering series |
| `PUT` | `/invoices/mirror` | `invoice.mirror` — keep a provider's document as an invoice (create or replace) |
| `PUT` | `/invoices/:ref/fiscal` | `invoice.fiscal_update` — record the invoice's state with a tax system |
| `PUT` | `/invoices/:ref/external-number` | `invoice.fiscal_update` — the number another system gave an issued invoice, once |
| `POST` | `/invoices` | `invoice.write` — create a draft (resolves the customer) |
| `PATCH` | `/invoices/:ref` | `invoice.write` — edit a draft |
| `POST` | `/invoices/:ref/finalize` | `invoice.finalize` — assign number + freeze |
| `POST` | `/invoices/:ref/payments` | `invoice.record_payment` — record a payment |
| `POST` | `/invoices/:ref/void` | `invoice.void` — void |
| `GET` | `/invoices/:ref/payments` | `invoice.read` — this invoice's transactions |
| `GET` | `/transactions` | `invoice.read` — the org's whole payment ledger |

Every field is **snake_case** (`short_id`, `customer_id`, `total_cents`, `unit_price_cents`, …). A request body that still
uses the old camelCase names (`customerId`, `unitPriceCents`, `productId`, `issuedAt`, `dueAt`, `amountCents`) is read the
way it was meant; answers are snake_case only. The contract is [`openapi.yaml`](./openapi.yaml).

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
| `invoice.void` | member | write | cancelling an issued invoice |
| `invoice.mirror` | member | write | the mirror upsert (stripe-service, a person's hand-entered documents) |
| `invoice.fiscal_update` | admin | write | the fiscal state, and the external number of an issued invoice; nobody gets it by being able to write |
| `invoice.configure` | admin | write | the numbering series |

A read-only credential (a read-only API token, an agent or key with read access) can read and never write. A service token
is a plane caller acting as itself (stripe-service records payments this way): it is not asked about, and which services may
do what is not narrowed yet.

Who is acting is on every event: each emit carries the audit envelope of the request (`auditOf(c, { org_id })`), and the
event's `actor` is `user:<id>`, `agent:<name>@<handle>`, `machine:<key>@<org>` or `service:<name>`.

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
- **`payment_status`** is `unpaid`, `partially_paid`, `paid`, or `not_due` (a draft and a void invoice). The list shows it on
  every row and filters by it, by `overdue=true` (finalized, so owed, with a due date in the past), `source`, `fiscal_status`
  and `customer_id`.
- **Fiscal state** (`not_submitted`, `queued`, `submitted`, `accepted`, `rejected`, `cancelled`) is changed only through
  `PUT /invoices/:ref/fiscal`, which needs `invoice.fiscal_update`, on any invoice that is not a draft. Each change is an
  event and audited; the moves allowed are in `openapi.yaml`. **invoice-service sends nothing to any tax system**: the
  accounting product's e-invoicing extension calls this API with that permission.

Events: `InvoiceMirrored`, `InvoiceFiscalChanged`; `PaymentRecorded` and `TransactionRecorded` gain `payment_id`;
`InvoiceDrafted` / `InvoiceUpdated` gain `source` / `metadata`. All additive: old events fold with the new defaults (`local`,
no refs, `{}`, no tax, no fiscal state). Rolling back to 1.0 leaves mirrors unreadable as invoices, so treat 1.1.0 as one-way.

## Numbers (1.2.0)

- **A series per organization**, set with `PUT /settings/numbering` (`invoice.configure`): `{ prefix, digits, yearly, next, time_zone }`. A
  number reads `PREFIX` (3 uppercase letters or digits) + the **issue year** (4 digits, the calendar year of the issue date in `time_zone`) + the counter zero-padded to `digits`:
  prefix `BSF`, 9 digits, counter 148 → `BSF2026000000148` (the e-Fatura shape). `yearly: true` restarts the counter each
  calendar year of the issue date; `next` continues an existing series (this year's counter, when yearly) and can only go
  forward (`409 next_behind`). `GET` shows it with `next` and `next_text` (what the next invoice would read); `DELETE` goes back to
  plain 1, 2, 3. An organization without a series keeps today's numbering. A different prefix is a different series with its own
  counter. **Changing the series never renumbers a finalized invoice**; it only decides what comes next.
- **`time_zone`** (an IANA name such as `Europe/Istanbul`, validated; **UTC when none is set**) decides which year an invoice belongs
  to, for the year in the number and for the yearly restart: an invoice issued at 00:30 on 1 January in Istanbul is in the new
  year's series although UTC still says December. A later `PUT` that omits it keeps it. Changing it renumbers nothing. **Set it
  before the first invoice of a series.**
- Every invoice answers `number` (the counter; `null` for a draft and for an invoice whose number is external) and `number_text`
  (the number as printed). For plain numbering they read `7` and `"7"`.
- **`external_number`** (up to 64 characters, no stray spaces) is a number another system gave a *local* invoice (an e-Fatura
  portal's): set on create, on a draft's `PATCH` (`null` clears), or at finalize; shown in every answer; `GET /invoices?external_number=`
  is exact. It is **unique among the organization's non-void invoices** (`409 external_number_taken`; a void invoice lets go of it).
  **When an invoice has one at finalize, that is its number and the series does not advance**, so the two cannot disagree
  (`number: null`, `number_text` = the external number). A finalize that names a different one than the draft has is
  `409 external_number_set`. Mirrors keep their `external_refs` as they are.
- **Gap-free and race-free.** The next counter is read from what has been finalized, and two finalizes that pick the same counter
  are told apart by a claim: a stream of its own written at expected version, so only one wins and the other looks again. A claim
  is given back when its finalize fails (a concurrent finalize of the same invoice, say), so a failed finalize does not burn a
  number. What can still leave a gap: **nothing reachable through the API**. A process that dies between taking a number and
  writing the finalize leaves a claim that expires after 10 seconds; until then other finalizes wait for it, afterwards one takes
  the number over, so even that opens no gap (the counter is always recomputed from the finalized invoices). A *void* invoice keeps
  its number (it was issued) and the series does not reuse it, which is what a legal sequence wants. Tests hammer concurrent finalizes.
  The series' `digits` bound the counter: past them a finalize is `409 series_exhausted`.

### The number of an invoice already issued (1.2.1)

An invoice entered or issued before the other system (the e-Arşiv / GİB portal, say) has numbered it gets that number
afterwards with `PUT /invoices/:ref/external-number`, body `{ external_number }`. It is fiscal identity, so it takes
`invoice.fiscal_update`; `PATCH` stays closed on an issued invoice.

- Only a **finalized or paid** invoice of source `local` or `manual`, and only **once**. `409 use_update` for a draft (set it
  by `PATCH` or at finalize), `409 void`, `409 mirrored` for a `stripe` mirror, `409 external_number_set` if it already has a
  different one. The same number again answers `200` and writes nothing.
- Same shape and uniqueness as on create (`409 external_number_taken`; of two invoices asking for one number at once, one wins).
- It only records `external_number`: **`number`, `number_text` and the series stay as issued** (a manual mirror keeps both null).
- **A mistaken number is not corrected here.** Correct it as any issued document: void the invoice and issue it again (a paid
  invoice, or one with payments, cannot be voided yet, so check the number before you send it). A manual mirror is voided by
  the mirror upsert.

Event: `InvoiceExternalNumberSet { external_number, at }`, audited like the rest; old events fold unchanged.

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
`invoice_set_external_number`, `invoice_record_payment`, `invoice_configure_numbering`, `invoice_void`). See the [client README](./clients/ts/README.md). mcp-service has not composed them yet.

## Tests

`pnpm test`: the principal matrix (every write route × every kind of principal, refused writes store nothing), the audit
envelope per kind, old-shaped events beside new ones, the surfaces, the source grep, and
`src/__tests__/e2e/realm.e2e.test.ts`: real auth, iam, org and customers in one process.

## Run

From the workspace root: `just start invoice` (see the workspace
[README](../../README.md)). A container image is built with this repo's own
justfile — `just build-docker <tag>` → `ghcr.io/dotlabshq/invoice-service:<tag>` — but the
local cluster manifests in `deploy/local` do not carry this service yet; only
auth, org and iam are published there.
