# invoice-service

The per-org **accounts-receivable ledger** capability service (ADR-010).
Foldbase-backed, org-scoped (tenant = org id). Membership via org-service; invoices
reference a customer, resolved + validated against customers-service.

- **Client / CLI**: [`@baseworks/invoice`](./clients/ts) (npm).
- **Runtime**: Hono + `@baseworks/sdk` over the shared foldbase.

## Model

`draft → finalized → paid | void`. Money is **integer cents**. Finalize assigns a
per-org number, freezes lines + totals (immutable after). Payments apply to the
balance (overpayment rejected) and, in addition to updating the invoice, write a
row to the **transaction ledger** (`read_transactions`, one row per money movement).

## REST surface

`Authorization: Bearer <identity-jwt>` + `X-Org-Id: <org>`.

| Method | Path | |
|---|---|---|
| `GET` | `/invoices` | list (`?status`, `?limit&offset`) |
| `GET` | `/invoices/:ref` | one invoice (lines, totals, balance) |
| `POST` | `/invoices` | create draft (resolves the customer) |
| `PATCH` | `/invoices/:ref` | edit draft |
| `POST` | `/invoices/:ref/finalize` | assign number + freeze |
| `POST` | `/invoices/:ref/payments` | record a payment |
| `POST` | `/invoices/:ref/void` | void |
| `GET` | `/invoices/:ref/payments` | this invoice's transactions |
| `GET` | `/transactions` | the org's whole payment ledger |

## The org is resolved, not taken at its word

`X-Org-Id` may name an organization by id, slug or short id (ADR-042 §3) — a
console sends the id it has, a CLI that ran `use acme` sends the slug. The org
id is also the storage tenant, and invoice numbers are consecutive *per tenant*,
so taking the header verbatim would give one organization two number sequences.

The PDP answers with the scope it resolved, and that canonical id is what this
service stores against.

## Env

`FOLDBASE_SERVICE_URL`, `ORG_SERVICE_URL`, `CUSTOMERS_SERVICE_URL`, `JWT_SECRET`,
`PORT` (default 3000).

## Run

Runs inside the local plane ([`infra/local`](../../infra/local)). Image via justfile:
`just build-docker <tag>` → `ghcr.io/dotlabshq/invoice-service:<tag>`.
