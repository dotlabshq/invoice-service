/** `/invoices`, `/transactions` and an invoice's payments answer `next_offset`; their default page sizes are unchanged. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bootTestFoldBase, fakeOrgService, makeTestApp, newOrgId, type TestFoldBase } from './setup.js'

type App = Awaited<ReturnType<typeof makeTestApp>>
let fb: TestFoldBase
let app: App
let restoreOrg: () => void
let first: string
const json = async <T = any>(res: Response) => (await res.json()) as T

beforeAll(async () => { fb = await bootTestFoldBase() }, 30_000)
afterAll(async () => { await fb.stop() })
beforeEach(async () => {
  const orgId = newOrgId()
  app = await makeTestApp(fb, orgId)
  restoreOrg = fakeOrgService({ [orgId]: 'owner' }, { customers: { cus_1: { id: 'cus_1', name: 'Acme GmbH' } } })
  first = ''
  for (let i = 0; i < 5; i++) {
    const { invoice } = await json(await app.post('/invoices', { customer_id: 'cus_1', currency: 'EUR', lines: [{ description: `l${i}`, quantity: 1, unit_price_cents: 1000 }] }))
    first ||= invoice.id
  }
  expect((await app.post(`/invoices/${first}/finalize`, {})).status).toBe(200)
  for (let i = 0; i < 3; i++) expect((await app.post(`/invoices/${first}/payments`, { amount_cents: 100, method: 'bank_transfer', reference: `p${i}` })).status).toBeLessThan(300)
})
afterEach(() => restoreOrg())

async function walk(path: string, key: string, limit: number): Promise<any[]> {
  const out: any[] = []
  let offset: number | null = 0
  while (offset !== null) {
    const page: any = await json(await app.get(`${path}?limit=${limit}&offset=${offset}`))
    expect(page[key].length).toBeLessThanOrEqual(limit)
    out.push(...page[key])
    offset = page.next_offset
  }
  return out
}

describe.each([['/invoices', 'invoices', 5], ['/transactions', 'transactions', 3], ['first', 'transactions', 3]] as const)('%s', (route, key, count) => {
  const path = () => (route === 'first' ? `/invoices/${first}/payments` : route)
  it('walks every row by `next_offset`, which is null on the last page, an exactly full one too', async () => {
    const whole = await json(await app.get(path()))
    expect(whole[key]).toHaveLength(count)
    expect(whole.next_offset).toBeNull()
    for (const limit of [1, 2, count]) expect(await walk(path(), key, limit), String(limit)).toEqual(whole[key])
    expect((await json(await app.get(`${path()}?limit=${count}`))).next_offset).toBeNull()
  })
})
