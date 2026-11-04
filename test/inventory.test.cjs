const { test } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const db = require('../server/db.cjs')
const inv = require('../server/inventory.cjs')

// Fresh throwaway DB per run — never touch .data/finance.sqlite from tests.
const tmp = path.join(os.tmpdir(), `inv-test-${process.pid}.sqlite`)
try { fs.unlinkSync(tmp) } catch {}
const raw = db.initDb(tmp)
process.on('exit', () => { try { fs.unlinkSync(tmp) } catch {} })

const P = (date, qty = 1) => ({ date, qty })
test('rebuy gaps give days per unit and the current state', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07'), P('2026-10-13')], usedUp: [], tracked: null, today: '2026-10-16' })
  assert.deepEqual([r.status, r.days_per_unit, r.days_left, r.used_pct, r.lasts_days, r.cycles], ['in_stock', 6, 3, 50, 6, 2])
})
test('lifespan is per unit', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01', 2), P('2026-10-13', 1)], usedUp: [], tracked: null, today: '2026-10-16' })
  assert.equal(r.days_per_unit, 6); assert.equal(r.days_left, 3)
})
test('a Used up tap closes a cycle early and can make it running low', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-11')], usedUp: ['2026-10-05'], tracked: null, today: '2026-10-14' })
  assert.deepEqual([r.days_per_unit, r.days_left, r.status], [4, 1, 'running_low'])
})
test('used up after the last purchase', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: ['2026-10-10'], tracked: null, today: '2026-10-12' })
  assert.deepEqual([r.status, r.qty_left], ['used_up', 0])
})
test('lapsed only past 3x life and 30 days', () => {
  const base = { purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: [], tracked: null }
  assert.equal(inv.estimateItem({ ...base, today: '2026-11-20' }).status, 'lapsed')
  assert.equal(inv.estimateItem({ ...base, today: '2026-10-30' }).status, 'running_low')
})
test('tracking rule and overrides', () => {
  assert.equal(inv.estimateItem({ purchases: [P('2026-10-01')], usedUp: [], tracked: null, today: '2026-10-02' }).status, 'once')
  assert.equal(inv.estimateItem({ purchases: [P('2026-10-01')], usedUp: [], tracked: 1, today: '2026-10-02' }).status, 'learning')
  assert.equal(inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: [], tracked: 0, today: '2026-10-08' }).status, 'off')
})
test('same-day purchases merge; zero qty counts as one; times are local days', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01T09:00:00', 0), P('2026-10-01T18:30:00', 1), P('2026-10-05T23:59:00', 1)], usedUp: [], tracked: null, today: '2026-10-06' })
  assert.deepEqual([r.cycles, r.days_per_unit], [1, 2])
})
test('non-product lines never count', () => {
  assert.equal(inv.isProductLine('Sales tax', 120), false)
  assert.equal(inv.isProductLine('Coupon', -100), false)
  assert.equal(inv.isProductLine('Bag fee', 10), false)
  assert.equal(inv.isProductLine('Milk 1 gal', 349), true)
  assert.equal(inv.isProductLine('Tip', 300), false)
  assert.equal(inv.isProductLine('Rice 5 lb bag', 899), true)
  assert.equal(inv.isProductLine('Q-tip cotton swabs', 299), true)
  for (const n of ['Taxes', 'State taxes', 'Fees', 'Bottle deposits', 'Deposit']) assert.equal(inv.isProductLine(n, 50), false, n)
  assert.equal(inv.isProductLine('Fish feed', 499), true)
})
test('inventory from receipts, mark_used_up and tracking', () => {
  for (const d of ['2026-10-01', '2026-10-07']) db.addReceipt({ merchant: 'Corner Market', purchased_at: `${d}T10:00:00`, total_cents: 349, line_items: [{ name: 'Test oat milk 1 gal', price: 3.49 }, { name: 'Sales tax', price: 0.2 }] })
  const [it] = db.inventory({ q: 'test oat milk', today: '2026-10-10' })
  assert.equal(it.status, 'in_stock'); assert.equal(it.cheapest_merchant, 'Corner Market')
  assert.deepEqual([it.last_merchant, it.last_paid_cents], ['Corner Market', 349])
  assert.equal(db.inventory({ q: 'sales tax', include_untracked: true, today: '2026-10-10' }).length, 0)
  db.markUsedUp({ item_key: it.item_key, at: '2026-10-11' }); db.markUsedUp({ item_key: it.item_key, at: '2026-10-11' })
  assert.equal(db.inventory({ q: 'test oat milk', today: '2026-10-12' })[0].status, 'used_up')
  assert.throws(() => db.markUsedUp({ item_key: 'never bought', at: '2026-10-11' }), /no purchases of never bought/)
  db.setItemTracking({ item_key: it.item_key, unit: it.unit, tracked: 0 })
  assert.equal(db.inventory({ q: 'test oat milk', today: '2026-10-12' }).length, 0)
  assert.equal(db.inventory({ q: 'test oat milk', include_untracked: true, today: '2026-10-12' })[0].status, 'off')
})

// Decisions beyond the plan's tests: same-day Used up, every field present, ticked-bought restocks.
test('a Used up on a purchase day closes the cycle before that purchase', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: ['2026-10-07'], tracked: null, today: '2026-10-08' })
  assert.deepEqual([r.status, r.days_per_unit], ['in_stock', 6])
})
test('lapsed counts from the last Used up, and every field is always present', () => {
  const base = { purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: ['2026-10-20'], tracked: null }
  assert.equal(inv.estimateItem({ ...base, today: '2026-11-10' }).status, 'used_up')
  assert.equal(inv.estimateItem({ ...base, today: '2026-11-25' }).status, 'lapsed')
  const once = inv.estimateItem({ purchases: [P('2026-10-01')], usedUp: [], tracked: null, today: '2026-10-02' })
  assert.deepEqual(Object.keys(once).sort(), ['cycles', 'days_left', 'days_per_unit', 'last_bought', 'last_qty', 'lasts_days', 'qty_left', 'status', 'used_pct'])
  assert.deepEqual([once.last_bought, once.last_qty, once.used_pct, once.cycles], ['2026-10-01', 1, null, 0])
})
test('a ticked-bought row restocks the item unless a receipt already covers that day', () => {
  for (const d of ['2026-10-01', '2026-10-07']) db.addReceipt({ merchant: 'Corner Market', purchased_at: `${d}T10:00:00`, total_cents: 499, line_items: [{ name: 'Test eggs 12 ct', price: 4.99 }] })
  const eggs = () => db.inventory({ q: 'test eggs', today: '2026-10-13' })[0]
  assert.deepEqual([eggs().status, eggs().last_bought], ['running_low', '2026-10-07'])
  const tick = raw.prepare("INSERT INTO shopping_list (item_key, name, source, status, restock_date) VALUES ('test egg', 'Test eggs', 'user', 'bought', ?)")
  tick.run('2026-10-07')   // same day as a receipt: ignored
  assert.equal(eggs().last_bought, '2026-10-07')
  tick.run('2026-10-12')
  assert.deepEqual([eggs().status, eggs().last_bought, eggs().cycles], ['in_stock', '2026-10-12', 2])
})
test('Used up and tracking writes are audited once', () => {
  const tools = db.listAudit(100).map((a) => a.tool)
  assert.equal(tools.filter((t) => t === 'mark_used_up').length, 1)   // the repeat was a no-op
  assert.equal(tools.filter((t) => t === 'set_item_tracking').length, 1)
})
test('Used up only sees product lines, never tax, fee or credit lines', () => {
  db.addReceipt({ merchant: 'Corner Market', purchased_at: '2026-10-20T10:00:00', total_cents: 120, line_items: [{ name: 'Sales tax', price: 0.2 }, { name: 'Test refund credit', price: -1 }] })
  assert.throws(() => db.markUsedUp({ item_key: 'sale tax', at: '2026-10-21' }), /no purchases of sale tax/)
  assert.throws(() => db.markUsedUp({ item_key: 'test refund credit', at: '2026-10-21' }), /no purchases of test refund credit/)
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM item_events WHERE item_key IN ('sale tax','test refund credit')").get().n, 0)
})

// ── final review fixes ────────────────────────────────────────────────────────
test('Used up refuses an impossible or future day, and takes today itself', () => {
  const k = 'test oat milk', T = '2026-10-25'
  for (const at of ['2026-02-30', '2026-13-01', '0000-01-01', 'yesterday', '', null])
    assert.throws(() => db.markUsedUp({ item_key: k, at, today: T }), /at must be a real date as YYYY-MM-DD/, String(at))
  assert.throws(() => db.markUsedUp({ item_key: k, at: '2027-10-10', today: T }), /at 2027-10-10 is after today \(2026-10-25\)/)
  assert.throws(() => db.markUsedUp({ item_key: k, at: '2026-10-26', today: T }), /after today/)
  assert.deepEqual(db.markUsedUp({ item_key: k, at: `${T}T21:00:00`, today: T }).at, T)
  assert.equal(raw.prepare("SELECT COUNT(*) n FROM item_events WHERE at > ?").get(T).n, 0)
})
test('a status filter for off, once or lapsed finds those without include_untracked', () => {
  db.addReceipt({ merchant: 'Corner Market', purchased_at: '2026-10-02', total_cents: 199, line_items: [{ name: 'Test vinegar 16 oz', price: 1.99 }] })
  assert.deepEqual(db.inventory({ q: 'test oat milk', status: 'off', today: '2026-10-12' }).map((i) => i.status), ['off'])
  assert.deepEqual(db.inventory({ q: 'test vinegar', status: 'once', today: '2026-10-12' }).map((i) => i.status), ['once'])
  assert.equal(db.inventory({ q: 'test vinegar', today: '2026-10-12' }).length, 0, 'no filter still hides them')
})

// ── logged usage ("I used 329 g of rice") ─────────────────────────────────────
const U = (date, qty) => ({ date, qty })
test('logged amounts set the rate of a first bag and what is left', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01', 10)], usedUp: [], used: [U('2026-10-03', 1), U('2026-10-06', 1)], tracked: null, today: '2026-10-06' })
  assert.deepEqual([r.status, r.qty_left, r.used_pct, r.days_left, r.lasts_days, r.days_per_unit, r.cycles], ['in_stock', 8, 20, 20, 25, 2.5, 0])
})
test('with finished cycles the rate stays theirs, and a log can only show more gone', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: [], used: [U('2026-10-08', 0.9)], tracked: null, today: '2026-10-08' })
  assert.deepEqual([r.status, r.qty_left, r.days_left, r.days_per_unit], ['running_low', 0.1, 1, 6])
})
test('logs from before the last purchase belong to the old bag', () => {
  const r = inv.estimateItem({ purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: [], used: [U('2026-10-03', 1)], tracked: null, today: '2026-10-08' })
  assert.deepEqual([r.status, r.qty_left, r.days_left], ['in_stock', 0.83, 5])
})
test('a log keeps an item from lapsing, and off still wins', () => {
  const base = { purchases: [P('2026-10-01'), P('2026-10-07')], usedUp: [], tracked: null, today: '2026-11-10' }
  assert.equal(inv.estimateItem(base).status, 'lapsed')
  assert.equal(inv.estimateItem({ ...base, used: [U('2026-10-20', 0.1)] }).status, 'running_low')
  assert.equal(inv.estimateItem({ ...base, used: [U('2026-10-20', 0.1)], tracked: 0 }).status, 'off')
})
test('log_usage converts to the item unit, adds up, and refuses what cannot be right', () => {
  db.addReceipt({ merchant: 'Corner Market', purchased_at: '2026-10-29T10:00:00', total_cents: 2599, line_items: [{ name: 'Test basmati rice 20 lb', price: 25.99 }] })
  const T = '2026-11-04', rice = () => db.inventory({ q: 'test basmati', include_untracked: true, today: T })[0]
  assert.deepEqual([rice().status, rice().unit, rice().last_qty], ['once', 'lb', 20])
  assert.deepEqual(db.logUsage({ item_key: rice().item_key, qty: 329, qty_unit: 'g', at: T, today: T }), { item_key: rice().item_key, unit: 'lb', qty: 0.725, at: T })
  assert.deepEqual([rice().status, rice().qty_left, rice().days_left, rice().cycles], ['in_stock', 19.27, 159, 0])
  db.logUsage({ item_key: rice().item_key, qty: 329, qty_unit: 'grams', at: T, today: T })   // a second meal the same day counts too
  assert.equal(rice().qty_left, 18.55)
  const k = rice().item_key
  assert.throws(() => db.logUsage({ item_key: k, qty: 1, qty_unit: 'cups', at: T, today: T }), /unknown unit cups/)
  assert.throws(() => db.logUsage({ item_key: 'test oat milk', qty: 1, qty_unit: 'g', at: T, today: T }), /can't convert g to gal/)
  for (const qty of [0, -1, NaN, 'lots']) assert.throws(() => db.logUsage({ item_key: k, qty, at: T, today: T }), /qty must be a positive number/, String(qty))
  assert.throws(() => db.logUsage({ item_key: k, qty: 25, at: T, today: T }), /25 lb is more than the 20 lb last bought/)
  assert.throws(() => db.logUsage({ item_key: k, qty: 1, at: '2026-11-05', today: T }), /after today/)
  assert.throws(() => db.logUsage({ item_key: 'never bought', qty: 1, at: T, today: T }), /no purchases of never bought/)
  assert.equal(db.listAudit(100).filter((a) => a.tool === 'log_usage').length, 2)
})
