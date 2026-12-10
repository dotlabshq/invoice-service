/** The invoice tools: names, access, permissions, inputs, what they call, what a model is told. */
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { describe, expect, it } from 'vitest'
import { composeTools, runStdio } from '@baseworks/mcp'
import { InvoiceError } from '../client.js'
import { invoiceTools } from '../mcp.js'

const calls: Array<[string, ...unknown[]]> = []
const fake = {
  listPage: async (o: unknown) => { calls.push(['listPage', o]); return { invoices: [{ id: 'i1' }], next_offset: null } },
  get: async (ref: string) => { calls.push(['get', ref]); if (ref === 'gone') throw new InvoiceError(404, 'not_found', 'Invoice not found'); return { id: 'i2', short_id: ref } },
  create: async (a: unknown) => { calls.push(['create', a]); return { id: 'new', ...(a as object) } },
  update: async (ref: string, a: unknown) => { calls.push(['update', ref, a]); return { id: ref } },
  finalize: async (ref: string, a: unknown) => { calls.push(['finalize', ref, a]); return { id: ref, status: 'finalized' } },
  recordPayment: async (ref: string, a: unknown) => { calls.push(['recordPayment', ref, a]); return { id: ref, status: 'paid' } },
  void: async (ref: string, reason?: string) => { calls.push(['void', ref, reason]); return { id: ref, status: 'void' } },
  getNumbering: async () => { calls.push(['getNumbering']); return { prefix: 'BSF', digits: 9, yearly: true, next: 149, next_text: 'BSF2026000000149', updated_at: 1 } },
  setExternalNumber: async (ref: string, external_number: string) => { calls.push(['setExternalNumber', ref, external_number]); return { id: ref, external_number } },
  setNumbering: async (a: unknown) => { calls.push(['setNumbering', a]); return { ...(a as object), next: 1, next_text: 'x', updated_at: 2 } },
  transactionsPage: async (o: unknown) => { calls.push(['transactionsPage', o]); return { transactions: [{ id: 't1' }], next_offset: null } },
  invoiceTransactionsPage: async (ref: string, o: unknown) => { calls.push(['invoiceTransactionsPage', ref, o]); return { transactions: [{ id: 't2' }], next_offset: null } },
}

async function session(over: Partial<Parameters<typeof runStdio>[0]> = {}) {
  const [a, b] = InMemoryTransport.createLinkedPair()
  await runStdio({ tools: composeTools(invoiceTools()), token: 'x.y.z', transport: a, clients: () => ({ invoice: fake }), ...over } as never)
  const client = new Client({ name: 'c', version: '1' })
  await client.connect(b)
  calls.length = 0
  return client
}
const out = (r: { content?: unknown }) => JSON.parse(((r.content as Array<{ text: string }>)[0]!).text)
const refused = async (c: Client, name: string, args: Record<string, unknown>) => {
  const r = await c.callTool({ name, arguments: args }).catch((e) => e)
  return r instanceof Error || (r as { isError?: boolean }).isError
}

describe('the tool set', () => {
  it('is invoice_<verb>, composes with itself once, and says read or write with the permission the service registered', () => {
    const tools = invoiceTools()
    expect(tools.map((t) => [t.name, t.access, t.permission])).toEqual([
      ['invoice_list', 'read', 'invoice.read'], ['invoice_get', 'read', 'invoice.read'], ['invoice_numbering', 'read', 'invoice.read'], ['invoice_transactions', 'read', 'invoice.read'],
      ['invoice_create', 'write', 'invoice.write'], ['invoice_update', 'write', 'invoice.write'],
      ['invoice_finalize', 'write', 'invoice.finalize'], ['invoice_set_external_number', 'write', 'invoice.fiscal_update'], ['invoice_clear_external_number', 'write', 'invoice.fiscal_update'], ['invoice_record_payment', 'write', 'invoice.record_payment'],
      ['invoice_configure_numbering', 'write', 'invoice.configure'], ['invoice_void', 'write', 'invoice.void'],
    ])
    expect(composeTools(tools)).toHaveLength(12)
    expect(() => composeTools(tools, invoiceTools())).toThrow(/duplicate/)
  })
  it('permission names are the ones invoice-service registers', async () => {
    const { INVOICE_ACTIONS } = await import('../../../../src/lib/org.js')
    for (const t of invoiceTools()) expect(Object.keys(INVOICE_ACTIONS)).toContain(t.permission)
    // and the access each tool declares is the one the manifest declares for it
    for (const t of invoiceTools()) expect(INVOICE_ACTIONS[t.permission as keyof typeof INVOICE_ACTIONS].access, t.name).toBe(t.access)
  })
  it('descriptions are written for a model: what it returns, what it writes, what needs a confirmation', () => {
    const d = Object.fromEntries(invoiceTools().map((t) => [t.name, t.description]))
    expect(d['invoice_list']).toMatch(/balance_cents/)
    expect(d['invoice_create']).toMatch(/WRITES/)
    expect(d['invoice_create']).toMatch(/customer_not_found/)
    expect(d['invoice_create']).toMatch(/integer cents/)
    expect(d['invoice_finalize']).toMatch(/cannot be undone/)
    expect(d['invoice_finalize']).toMatch(/confirm/i)
    expect(d['invoice_record_payment']).toMatch(/reference/)
    expect(d['invoice_void']).toMatch(/cannot be undone/)
    for (const t of invoiceTools()) expect(t.description.length, t.name).toBeGreaterThan(120)
  })
})

describe('through a real MCP client', () => {
  it('lists the twelve tools; reads are hinted read-only, writes are not', async () => {
    const t = (await (await session()).listTools()).tools
    expect(t).toHaveLength(12)
    expect(t.find((x) => x.name === 'invoice_get')!.annotations).toMatchObject({ readOnlyHint: true })
    for (const n of ['invoice_create', 'invoice_finalize', 'invoice_set_external_number', 'invoice_record_payment', 'invoice_void']) expect(t.find((x) => x.name === n)!.annotations, n).toMatchObject({ readOnlyHint: false })
    expect((t.find((x) => x.name === 'invoice_create')!.inputSchema as { required?: string[] }).required).toEqual(['customer_id', 'currency', 'lines'])
  })

  it('list: the filters reach the client; payment_status is a list', async () => {
    const c = await session()
    await c.callTool({ name: 'invoice_list', arguments: { payment_status: ['unpaid', 'partially_paid'], overdue: true, source: 'stripe', fiscal_status: 'queued', customer_id: 'c1' } })
    expect(calls).toEqual([['listPage', { limit: 100, payment_status: ['unpaid', 'partially_paid'], overdue: true, source: 'stripe', fiscal_status: 'queued', customer_id: 'c1' }]])
    for (const bad of [{ payment_status: [] }, { payment_status: ['late'] }, { source: 'paypal' }]) expect(await refused(c, 'invoice_list', bad), JSON.stringify(bad)).toBeTruthy()
  })

  it('2.1: list takes the refund states; get and list tell of refunds; no tool records one', async () => {
    const c = await session()
    calls.length = 0
    await c.callTool({ name: 'invoice_list', arguments: { refund_status: ['refunded', 'partially_refunded'] } })
    expect(calls).toEqual([['listPage', { limit: 100, refund_status: ['refunded', 'partially_refunded'] }]])
    expect(await refused(c, 'invoice_list', { payment_status: ['refunded'] })).toBeTruthy()
    expect(await refused(c, 'invoice_list', { refund_status: ['late'] })).toBeTruthy()
    const tools = invoiceTools()
    for (const name of ['invoice_list', 'invoice_get']) expect(tools.find((t) => t.name === name)!.description).toMatch(/refund_status/)
    expect(tools.map((t) => t.name).filter((n) => /refund/.test(n))).toEqual([])
  })

  it('numbering: read with invoice.read, set only with invoice.configure; the shape is checked before the call', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'invoice_numbering', arguments: {} }))).toEqual({ numbering: { prefix: 'BSF', digits: 9, yearly: true, next: 149, next_text: 'BSF2026000000149', updated_at: 1 } })
    await c.callTool({ name: 'invoice_configure_numbering', arguments: { prefix: 'BSF', digits: 9, yearly: true, next: 148, time_zone: 'Europe/Istanbul' } })
    expect(calls).toEqual([['getNumbering'], ['setNumbering', { prefix: 'BSF', digits: 9, yearly: true, next: 148, time_zone: 'Europe/Istanbul' }]])
    calls.length = 0
    for (const bad of [{ prefix: 'bsf', digits: 9, yearly: true }, { prefix: 'BS', digits: 9, yearly: true }, { prefix: 'BSF', digits: 13, yearly: true }, { prefix: 'BSF', digits: 9 }, { prefix: 'BSF', digits: 9, yearly: true, next: 0 }]) {
      expect(await refused(c, 'invoice_configure_numbering', bad), JSON.stringify(bad)).toBeTruthy()
    }
    expect(calls).toEqual([])
    const reader = await session({ permissions: async () => ['invoice.read', 'invoice.write'] })
    const names = (await reader.listTools()).tools.map((x) => x.name)
    expect(names).toContain('invoice_numbering')
    expect(names).not.toContain('invoice_configure_numbering')
  })

  it('external_number: on create, on finalize and as a list filter; descriptions say when to use which', async () => {
    const c = await session()
    const args = { customer_id: 'c1', currency: 'TRY', lines: [{ description: 'x', quantity: 1, unit_price_cents: 100 }], external_number: 'BSF2026000000148' }
    await c.callTool({ name: 'invoice_create', arguments: args })
    await c.callTool({ name: 'invoice_finalize', arguments: { ref: 'i1', external_number: 'PORTAL-1' } })
    await c.callTool({ name: 'invoice_list', arguments: { external_number: 'PORTAL-1' } })
    expect(calls).toEqual([['create', args], ['finalize', 'i1', { external_number: 'PORTAL-1' }], ['listPage', { limit: 100, external_number: 'PORTAL-1' }]])
    expect(await refused(c, 'invoice_create', { ...args, external_number: 'x'.repeat(65) })).toBeTruthy()
    const d = Object.fromEntries(invoiceTools().map((t) => [t.name, t.description]))
    expect(d['invoice_create']).toMatch(/beside the internal number/)
    expect(d['invoice_finalize']).toMatch(/kept beside the internal number/)
    expect(d['invoice_numbering']).toMatch(/next_text/)
    expect(d['invoice_configure_numbering']).toMatch(/administrator/)
    expect(d['invoice_configure_numbering']).toMatch(/never renumbers/)
    expect(d['invoice_configure_numbering']).toMatch(/invoice_numbering/)
  })

  it('set_external_number: a write behind the fiscal permission, described as changeable', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'invoice_set_external_number', arguments: { ref: 'i1', external_number: 'GIB-1' } }))).toEqual({ invoice: { id: 'i1', external_number: 'GIB-1' } })
    expect(calls).toEqual([['setExternalNumber', 'i1', 'GIB-1']])
    calls.length = 0
    for (const bad of [{ ref: 'i1' }, { ref: 'i1', external_number: '' }, { ref: 'i1', external_number: 'x'.repeat(65) }]) expect(await refused(c, 'invoice_set_external_number', bad), JSON.stringify(bad)).toBeTruthy()
    expect(calls).toEqual([])
    const d = invoiceTools().find((t) => t.name === 'invoice_set_external_number')!.description
    expect(d).toMatch(/CHANGES/)
    expect(d).toMatch(/fiscal permission/)
    expect(d).toMatch(/WRITES/)
    const writer = await session({ permissions: async () => ['invoice.read', 'invoice.write', 'invoice.finalize'] })
    expect((await writer.listTools()).tools.map((x) => x.name)).not.toContain('invoice_set_external_number')
  })

  it('2.0: dates are checked days, the deprecated ms names still go through, and clear takes only a ref', async () => {
    const seen: unknown[][] = []
    const record = (name: string) => async (...a: unknown[]) => { seen.push([name, ...a]); return { lines: [] } }
    const c = await session({ clients: () => ({ invoice: { finalize: record('finalize'), void: record('void'), recordPayment: record('pay'), clearExternalNumber: record('clear'), listPage: async (o: unknown) => { seen.push(['list', o]); return { invoices: [] } } } }) } as never)
    await c.callTool({ name: 'invoice_finalize', arguments: { ref: 'i1', document_date: '2026-01-05', due_date: '2030-01-01' } })
    await c.callTool({ name: 'invoice_finalize', arguments: { ref: 'i1', issued_at: 5, due_at: 9 } })
    await c.callTool({ name: 'invoice_record_payment', arguments: { ref: 'i1', amount_cents: 1, document_date: '2026-01-06' } })
    await c.callTool({ name: 'invoice_void', arguments: { ref: 'i1', void_date: '2026-01-07' } })
    await c.callTool({ name: 'invoice_list', arguments: { from: '2026-01-01', to: '2026-01-31' } })
    await c.callTool({ name: 'invoice_clear_external_number', arguments: { ref: 'i1' } })
    expect(seen).toEqual([
      ['finalize', 'i1', { document_date: '2026-01-05', due_date: '2030-01-01' }],
      ['finalize', 'i1', { issued_at: 5, due_at: 9 }],
      ['pay', 'i1', { amount_cents: 1, document_date: '2026-01-06' }],
      ['void', 'i1', undefined, { void_date: '2026-01-07' }],
      ['list', { limit: 100, from: '2026-01-01', to: '2026-01-31' }],
      ['clear', 'i1'],
    ])
    seen.length = 0
    for (const [name, bad] of [['invoice_finalize', { ref: 'i1', document_date: '2999-01-01' }], ['invoice_finalize', { ref: 'i1', due_date: 'soon' }], ['invoice_record_payment', { ref: 'i1', amount_cents: 1, document_date: '2026-02-30' }], ['invoice_clear_external_number', { ref: 'i1', external_number: 'x' }]] as const) {
      expect(await refused(c, name, bad), JSON.stringify(bad)).toBeTruthy()
    }
    expect(seen).toEqual([])
  })

  it('2.0 review: move and year are passed on; the date tools say what an omitted day means', async () => {
    const seen: unknown[][] = []
    const c = await session({ clients: () => ({ invoice: {
      setExternalNumber: async (...a: unknown[]) => { seen.push(['set', ...a]); return { lines: [] } },
      setNumbering: async (...a: unknown[]) => { seen.push(['numbering', ...a]); return {} },
    } }) } as never)
    await c.callTool({ name: 'invoice_set_external_number', arguments: { ref: 'i2', external_number: 'N-1', from_invoice_id: 'i1' } })
    await c.callTool({ name: 'invoice_set_external_number', arguments: { ref: 'i2', external_number: 'N-2' } })
    await c.callTool({ name: 'invoice_configure_numbering', arguments: { prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 } })
    expect(seen).toEqual([['set', 'i2', 'N-1', { from_invoice_id: 'i1' }], ['set', 'i2', 'N-2', {}], ['numbering', { prefix: 'BSF', digits: 9, yearly: true, next: 500, year: 2025 }]])
    expect(await refused(c, 'invoice_configure_numbering', { prefix: 'BSF', digits: 9, yearly: true, year: 0 })).toBeTruthy()
    const d = Object.fromEntries(invoiceTools().map((t) => [t.name, t.description]))
    for (const n of ['invoice_finalize', 'invoice_record_payment', 'invoice_void']) {
      expect(d[n], n).toMatch(/send the day the user means: omitted, it is today in UTC, which is yesterday in Türkiye between 00:00 and 03:00/)
    }
    expect(d['invoice_set_external_number']).toMatch(/from_invoice_id/)
  })

  it('record_payment: payment_id is passed on', async () => {
    const c = await session()
    await c.callTool({ name: 'invoice_record_payment', arguments: { ref: 'i1', amount_cents: 5, payment_id: 'pay_1' } })
    expect(calls).toEqual([['recordPayment', 'i1', { amount_cents: 5, payment_id: 'pay_1' }]])
  })

  it('list: a status and a page; defaults to 100', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'invoice_list', arguments: { status: 'finalized', limit: 5, offset: 10 } }))).toEqual({ invoices: [{ id: 'i1' }], next: null })
    expect(calls).toEqual([['listPage', { limit: 5, offset: 10, status: 'finalized' }]])
    calls.length = 0
    await c.callTool({ name: 'invoice_list', arguments: {} })
    expect(calls).toEqual([['listPage', { limit: 100 }]])
    calls.length = 0
    for (const args of [{ limit: 0 }, { limit: 501 }, { status: 'open' }]) expect(await refused(c, 'invoice_list', args), JSON.stringify(args)).toBeTruthy()
    expect(calls).toEqual([])
  })

  it('get: a miss is a tool error carrying the service\'s code', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'invoice_get', arguments: { ref: 'abc' } }))).toEqual({ invoice: { id: 'i2', short_id: 'abc' } })
    const r = await c.callTool({ name: 'invoice_get', arguments: { ref: 'gone' } })
    expect(r.isError).toBe(true)
    expect(out(r)).toEqual({ error: 'not_found', status: 404, message: 'Invoice not found' })
  })

  it('transactions: one invoice\'s, or the organization\'s', async () => {
    const c = await session()
    expect(out(await c.callTool({ name: 'invoice_transactions', arguments: { ref: 'i1' } }))).toEqual({ transactions: [{ id: 't2' }], next: null })
    expect(out(await c.callTool({ name: 'invoice_transactions', arguments: { limit: 3 } }))).toEqual({ transactions: [{ id: 't1' }], next: null })
    expect(calls).toEqual([['invoiceTransactionsPage', 'i1', { limit: 100 }], ['transactionsPage', { limit: 3 }]])
  })

  it('create: lines in snake_case reach the client; what the API would refuse is refused here', async () => {
    const c = await session()
    const args = { customer_id: 'cus-1', currency: 'EUR', lines: [{ description: 'Consulting', quantity: 2.5, unit_price_cents: 15000, product_id: 'p1' }] }
    expect(out(await c.callTool({ name: 'invoice_create', arguments: args })).invoice).toMatchObject({ id: 'new', customer_id: 'cus-1' })
    expect(calls).toEqual([['create', args]])
    calls.length = 0
    for (const bad of [{}, { ...args, lines: [] }, { ...args, currency: 'EURO' }, { ...args, lines: [{ description: 'x', quantity: 0, unit_price_cents: 1 }] },
      { ...args, lines: [{ description: 'x', quantity: 1, unit_price_cents: 1.5 }] }, { ...args, lines: [{ description: 'x', quantity: 1, unit_price_cents: -1 }] }, { ...args, customer_id: '' }]) {
      expect(await refused(c, 'invoice_create', bad), JSON.stringify(bad)).toBeTruthy()
    }
    expect(calls).toEqual([])
  })
  it('create: an unknown customer is the service\'s error', async () => {
    const c = await session({ clients: () => ({ invoice: { ...fake, create: async () => { throw new InvoiceError(404, 'customer_not_found', 'Customer not found: x') } } }) } as never)
    const r = await c.callTool({ name: 'invoice_create', arguments: { customer_id: 'x', currency: 'EUR', lines: [{ description: 'a', quantity: 1, unit_price_cents: 1 }] } })
    expect(r.isError).toBe(true)
    expect(out(r)).toMatchObject({ error: 'customer_not_found', status: 404 })
  })

  it('update: the ref is split from the patch; nothing to change is refused', async () => {
    const c = await session()
    await c.callTool({ name: 'invoice_update', arguments: { ref: 'i1', customer_id: 'cus-2' } })
    expect(calls).toEqual([['update', 'i1', { customer_id: 'cus-2' }]])
    calls.length = 0
    const none = await c.callTool({ name: 'invoice_update', arguments: { ref: 'i1' } })
    expect(none.isError).toBe(true)
    expect(out(none).error).toBe('nothing_to_update')
    expect(calls).toEqual([])
  })

  it('finalize, record_payment, void: each calls the one client method with the rest of the arguments', async () => {
    const c = await session()
    await c.callTool({ name: 'invoice_finalize', arguments: { ref: 'i1', due_at: 5 } })
    await c.callTool({ name: 'invoice_record_payment', arguments: { ref: 'i1', amount_cents: 100, method: 'bank', reference: 'R1' } })
    await c.callTool({ name: 'invoice_void', arguments: { ref: 'i1', reason: 'oops' } })
    expect(calls).toEqual([['finalize', 'i1', { due_at: 5 }], ['recordPayment', 'i1', { amount_cents: 100, method: 'bank', reference: 'R1' }], ['void', 'i1', 'oops']])
    calls.length = 0
    for (const bad of [{ ref: 'i1' }, { ref: 'i1', amount_cents: 0 }, { ref: 'i1', amount_cents: 1.5 }, { ref: 'i1', amount_cents: -5 }]) {
      expect(await refused(c, 'invoice_record_payment', bad), JSON.stringify(bad)).toBeTruthy()
    }
    expect(calls).toEqual([])
  })

  it('a permission reader hides what the person may not do', async () => {
    const c = await session({ permissions: async () => ['invoice.read', 'invoice.write'] })
    expect((await c.listTools()).tools.map((x) => x.name)).toEqual(['invoice_list', 'invoice_get', 'invoice_numbering', 'invoice_transactions', 'invoice_create', 'invoice_update'])
  })
})

describe.each([
  ['invoice_list', 'listPage', 'invoices', { status: 'finalized' }],
  ['invoice_transactions', 'transactionsPage', 'transactions', {}],
  ['invoice_transactions', 'invoiceTransactionsPage', 'transactions', { ref: 'i1' }],
] as const)('%s is paged (%s)', (tool, method, key, filters) => {
  const rows = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}` }))
  /** The service's paging over `rows`; the query is the last argument. */
  const paged = { ...fake, [method]: async (...args: unknown[]) => {
    const q = args[args.length - 1] as { limit: number; offset?: number }
    calls.push([method, q])
    const from = q.offset ?? 0
    return { [key]: rows.slice(from, from + q.limit), next_offset: from + q.limit < rows.length ? from + q.limit : null }
  } }
  const open = () => session({ clients: () => ({ invoice: paged }) } as never)
  const sent = () => calls.map((x) => x[1] as { limit: number; offset?: number })

  it('asks for the first page of 100 by default', async () => {
    const c = await open()
    const page = out(await c.callTool({ name: tool, arguments: filters }))
    expect(page[key].map((r: { id: string }) => r.id)).toEqual(rows.map((r) => r.id))
    expect(page.next).toBeNull()
    expect(sent()).toHaveLength(1)
    expect(sent()[0]!.limit).toBe(100)
    expect(sent()[0]!.offset ?? 0).toBe(0)
  })
  it('walks to the end with `next` as the cursor', async () => {
    const c = await open()
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page: Record<string, unknown> = out(await c.callTool({ name: tool, arguments: { ...filters, limit: 3, ...(cursor ? { cursor } : {}) } }))
      seen.push(...(page[key] as Array<{ id: string }>).map((r) => r.id))
      cursor = page['next'] as string | null
    } while (cursor)
    expect(seen).toEqual(rows.map((r) => r.id))
    expect(sent().map((q) => q.offset ?? 0)).toEqual([0, 3, 6])
  })
  it('takes 500, refuses 501 and a cursor it did not give', async () => {
    const c = await open()
    await c.callTool({ name: tool, arguments: { ...filters, limit: 500 } })
    expect(sent()[0]!.limit).toBe(500)
    calls.length = 0
    expect(await refused(c, tool, { ...filters, limit: 501 })).toBeTruthy()
    expect(out(await c.callTool({ name: tool, arguments: { ...filters, cursor: '100' } }))).toMatchObject({ error: 'invalid_cursor', status: 400 })
    expect(calls).toEqual([])
  })
  it('still takes the deprecated `offset`, and refuses it together with `cursor`', async () => {
    const c = await open()
    const page = out(await c.callTool({ name: tool, arguments: { ...filters, offset: 2, limit: 3 } }))
    expect(page[key].map((r: { id: string }) => r.id)).toEqual(['r2', 'r3', 'r4'])
    calls.length = 0
    const both = out(await c.callTool({ name: tool, arguments: { ...filters, offset: 0, cursor: page.next } }))
    expect(both).toMatchObject({ error: 'bad_request', status: 400 })
    expect(calls).toEqual([])
  })
  it('says how to page', () => {
    const d = invoiceTools().find((t) => t.name === tool)!.description
    for (const w of ['default 100', 'max 500', 'cursor: next']) expect(d, w).toContain(w)
  })
})
