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
| `GET` | `/v1/invoices` | list (`?status`, `?limit&offset`) |
| `GET` | `/v1/invoices/:ref` | one invoice (lines, totals, balance) |
| `POST` | `/v1/invoices` | create draft (resolves the customer) |
| `PATCH` | `/v1/invoices/:ref` | edit draft |
| `POST` | `/v1/invoices/:ref/finalize` | assign number + freeze |
| `POST` | `/v1/invoices/:ref/payments` | record a payment |
| `POST` | `/v1/invoices/:ref/void` | void |
| `GET` | `/v1/invoices/:ref/payments` | this invoice's transactions |
| `GET` | `/v1/transactions` | the org's whole payment ledger |

## Env

`FOLDBASE_SERVICE_URL`, `ORG_SERVICE_URL`, `CUSTOMERS_SERVICE_URL`, `JWT_SECRET`,
`PORT` (default 3000).

## Run

Runs inside the local plane ([`infra/local`](../../infra/local)). Image via justfile:
`just build-docker <tag>` → `ghcr.io/dotlabshq/invoice-service:<tag>`.
