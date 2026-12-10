/**
 * Workspace ADR 0010 D6: business code decides a period, a number or a balance from `document_date`, never from
 * `created_at` or the clock. This scans the service's source for `created_at`, `Date.now()` and `new Date(`, and every
 * hit must be on the allow-list below with its reason. A rule that matches nothing any more is an error too, so the list
 * cannot go stale.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = join(import.meta.dirname, '..')
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n)
    return statSync(p).isDirectory() ? (n === '__tests__' ? [] : files(p)) : p.endsWith('.ts') ? [p] : []
  })

const WATCHED = /created_at|Date\.now\(\)|new Date\(/

const ALLOWED: Array<{ line: RegExp; reason: string }> = [
  { line: /const now = Date\.now\(\)/, reason: 'audit: the `at` of an event, and the row\'s creation instant' },
  { line: /\bat: Date\.now\(\)/, reason: 'audit: the `at` of an event' },
  { line: /Date\.now\(\) [+-] |Date\.now\(\) < until|CLAIM_LEASE_MS/, reason: 'claim leases: how long a number or an external number is held (not a business date)' },
  { line: /created_at: existing\?\.created_at \?\? Date\.now\(\)/, reason: 'audit: a mirror keeps the instant it was first created' },
  { line: /^created_at: [rt]\.created_at,$/, reason: 'audit field answered as it is, for the list order inside one day' },
  { line: /const key = \(r: T\) => \(\{ id: r\.id, created_at: r\.created_at/, reason: 'D3: the tie-break inside one document date, through core\'s compareDocumentOrder' },
  { line: /function newestFirst<T extends \{ id: string; created_at: number \}>/, reason: 'D3: the tie-break inside one document date' },
  { line: /documentDateFromMs\(t\.created_at\)/, reason: 'legacy rows only: a payment recorded before 2.0 has no day, and the instant its event was recorded is the only date it has' },
  { line: /msBounds\('created_at', range\)/, reason: 'legacy rows only: the window of a list, over payments recorded before 2.0 (the same instant as above, as a range of days)' },
  { line: /unpaidDay/, reason: 'legacy rows only: the payment that settled an invoice paid before 2.0 (it has no paid date) is the last one recorded, by created_at; rows from 2.0 carry paid_date' },
  { line: /take<TransactionRow>\(orgId, 'transactions', both\(\{ invoice_id: \{ eq: row\.id \} \}, \{ kind: \{ eq: 'payment' \} \}\), \['-created_at', '-id'\]/, reason: 'healPayment sums amounts: the order is irrelevant, the sort only pages' },
  { line: /created_at: current\?\.created_at \?\? now, updated_at: now/, reason: 'audit (2.1): a refund entry keeps the instant it was first recorded and the last it changed; its day is document_date' },
  { line: /^at: entry\.created_at,/, reason: 'audit (2.1): a refund\'s ledger row keeps the instant the refund was first recorded (its created_at), whatever status moved since' },
  { line: /'-created_at', '-id'\]/, reason: 'D3: created_at only breaks ties inside one document date, or orders rows that have no document date (drafts, legacy rows of one day)' },
  { line: /document_date: '-document_date'|\['-document_date', '-created_at', '-id'\]/, reason: 'D3: the list order (document_date, created_at, id)' },
]

describe('D6: no business rule reads created_at or the clock', () => {
  const hits: Array<{ file: string; n: number; text: string }> = []
  for (const file of files(root)) {
    readFileSync(file, 'utf8').split('\n').forEach((raw, i) => {
      const text = raw.trim()
      if (/^(\/\/|\*|\/\*)/.test(text)) return // comments say things; code does them
      if (WATCHED.test(text)) hits.push({ file: relative(root, file), n: i + 1, text })
    })
  }

  it('every use is on the allow-list, with a reason', () => {
    const unexplained = hits.filter((h) => !ALLOWED.some((a) => a.line.test(h.text)))
    expect(unexplained.map((h) => `${h.file}:${h.n}  ${h.text}`)).toEqual([])
  })

  it('the allow-list has no rule that matches nothing', () => {
    const stale = ALLOWED.filter((a) => !hits.some((h) => a.line.test(h.text)))
    expect(stale.map((a) => a.reason)).toEqual([])
  })

  it('the scan sees the files it should', () => {
    expect(hits.some((h) => h.file === 'store.ts')).toBe(true)
  })
})
