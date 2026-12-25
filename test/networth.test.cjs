// Net worth in USD when the exchange-rate service is down, and budgets over their own period. Throwaway database.
const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const db = require('../server/db.cjs')
const networth = require('../server/networth.cjs')
const { budgetWindow, currentBudgets } = require('../server/budgets.cjs')

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-networth-test-'))
db.initDb(path.join(dir, 'finance.sqlite'))
const real = { fetch: global.fetch, error: console.error }
console.error = () => {}
after(() => { Object.assign(global, { fetch: real.fetch }); console.error = real.error; try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} })

db.upsertAccount({ name: 'Checking', kind: 'checking', currency: 'USD' })
db.upsertAccount({ name: 'India Savings', kind: 'checking', currency: 'INR' })
db.recordBalance({ account: 'Checking', as_of_date: '2026-06-01', balance_cents: 100000 })
db.recordBalance({ account: 'India Savings', as_of_date: '2026-06-01', balance_cents: 1000000, currency: 'INR' })
const down = async () => { throw new Error('offline') }

test('with no rate ever known, a foreign account is left out and named, not counted 1:1', async () => {
  global.fetch = down
  const nw = await networth.netWorth()
  assert.equal(nw.net_cents, 100000)
  assert.deepEqual(nw.unconverted, ['India Savings'])
  const inr = nw.groups[0].accounts.find((a) => a.currency === 'INR')
  assert.equal(inr.usd_rate, null)
  assert.equal(inr.signed_cents, 0)
  assert.equal(inr.current_cents, 1000000, 'its own balance still shows')
})

test('a failed lookup falls back to the last saved rate and says which day it is from', async () => {
  db.saveFxRate({ currency: 'INR', usd_rate: 0.01, as_of: '2026-05-30' })
  const nw = await networth.netWorth()
  assert.equal(nw.net_cents, 110000)
  assert.deepEqual(nw.unconverted, [])
  assert.equal(nw.groups[0].accounts.find((a) => a.currency === 'INR').usd_rate_as_of, '2026-05-30')
})

test('a lookup that works is used and saved for next time', async () => {
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ rates: { INR: 80 } }) })
  assert.equal((await networth.netWorth()).net_cents, 112500)
  assert.equal(db.lastFxRate('INR').usd_rate, 1 / 80)
})

test('budget windows: Monday to Sunday, and the calendar month', () => {
  assert.deepEqual(budgetWindow('weekly', '2026-07-01'), { from: '2026-06-29', to: '2026-07-06' })   // a Wednesday
  assert.deepEqual(budgetWindow('weekly', '2026-07-05'), { from: '2026-06-29', to: '2026-07-06' })   // the Sunday
  assert.deepEqual(budgetWindow('weekly', '2026-07-06'), { from: '2026-07-06', to: '2026-07-13' })   // the next Monday
  assert.deepEqual(budgetWindow('monthly', '2026-12-31'), { from: '2026-12-01', to: '2027-01-01' })
  assert.deepEqual(budgetWindow('monthly', '2026-02-10'), { from: '2026-02-01', to: '2026-03-01' })
})

test('a weekly budget counts its week, across a month boundary, and a monthly one its month', () => {
  const spend = (day, amount_cents, category) => ({ account: 'Checking', posted_at: `${day}T12:00:00`, direction: 'expense', amount_cents, category, merchant: `${day}${category}` })
  db.upsertTransactions([spend('2026-06-28', 9900, 'Food'), spend('2026-06-30', 1000, 'Food'), spend('2026-07-01', 2000, 'Food'),
    spend('2026-07-20', 4000, 'Food'), spend('2026-07-01', 500, 'Fuel')], { source: 'test' })
  for (const period of ['weekly', 'monthly']) db.setBudget({ category: 'Food', period, limit_cents: 10000 })
  db.setBudget({ category: 'Total', period: 'weekly', limit_cents: 10000 })
  const rows = currentBudgets(db, '2026-07-01')
  const spent = (category, period) => rows.find((r) => r.category === category && r.period === period).spent_cents
  assert.equal(spent('Food', 'weekly'), 3000)
  assert.equal(spent('Food', 'monthly'), 6000)
  assert.equal(spent('Total', 'weekly'), 3500)
  assert.equal(rows[0].period, 'monthly', 'worst first across both periods')
  assert.equal(rows.find((r) => r.period === 'weekly').period_label, '2026-07', 'installed iPhone apps need a month here')
})
