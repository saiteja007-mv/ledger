// How fast a household item gets used, learned from how often it is rebought.
// Pure functions, no database: db.cjs feeds purchases in and shapes the rows that come out.
// The rules are written up in docs/superpowers/specs/2026-10-29-inventory-shopping-list-design.md.
const RUNNING_LOW_USED = 0.8   // this much of the last pack gone ...
const RUNNING_LOW_DAYS = 2     // ... or this few days left -> running low
const LIST_DAYS = 3            // shopping list suggests an item this close to running out
const LAPSE_FACTOR = 3         // no rebuy for 3x the expected life ...
const LAPSE_MIN_DAYS = 30      // ... and at least this long -> probably stopped buying it
const CYCLES = 6               // typical life = median of the last 6 completed cycles

// Lines that are not products. Everything else on a receipt may be a consumable. "bag" and "tip"
// alone are too common in real product names ("Rice 5 lb bag", "Q-tip swabs"), so only the
// carrier-bag charge and a tip/gratuity line at the start count.
const NOT_A_PRODUCT = /\b((tax|fee|deposit)(e?s)?|service charge|coupon|discount|bag fee|carry-?out bag|shopping bag|plastic bag|paper bag)\b|^tips?\b|gratuity/i
const isProductLine = (name, total_cents) => total_cents > 0 && !NOT_A_PRODUCT.test(name || '')

// Whole days since 1970 for a local 'YYYY-MM-DD…' string. Date.UTC (never new Date(s)) so
// neither the time of day nor a DST change can shift the day.
const dayNum = (s) => { const [y, m, d] = String(s).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / 864e5 }

const round2 = (x) => Math.round(x * 100) / 100
const median = (a) => { const s = [...a].sort((x, y) => x - y), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2 }

// purchases: { date, qty }[]  usedUp: date[]  used: { date, qty }[] logged amounts, in the item unit
// tracked: null (auto) | 0 | 1  today: 'YYYY-MM-DD'
// Every field is always present; the ones that do not apply to the status are null.
function estimateItem({ purchases, usedUp = [], used = [], tracked = null, today }) {
  // same-day purchases merge into one; a missing or zero qty counts as one pack
  const byDay = new Map()
  for (const p of purchases) { const d = String(p.date).slice(0, 10); byDay.set(d, (byDay.get(d) || 0) + (p.qty > 0 ? p.qty : 1)) }
  const buys = [...byDay].sort(([a], [b]) => (a < b ? -1 : 1)).map(([date, qty]) => ({ date, qty, n: dayNum(date) }))
  const ups = usedUp.map((u) => dayNum(u)).sort((a, b) => a - b)

  // Days per unit for each completed cycle. Cycle i owns the first Used up in (t_i, t_i+1]
  // (a same-day Used up closes the earlier cycle); with none, a rebuy ends it. The latest
  // cycle only completes once it has a Used up.
  const gaps = buys.flatMap((b, i) => {
    const next = buys[i + 1]?.n ?? Infinity
    const end = ups.find((u) => u > b.n && u <= next) ?? (next === Infinity ? null : next)
    return end == null ? [] : [(end - b.n) / b.qty]
  })
  const last = buys.at(-1), now = dayNum(today)
  // Amounts logged since the last purchase day: what is gone from the current pack, at least.
  const logs = used.map((u) => ({ n: dayNum(u.date), qty: Number(u.qty) || 0 })).filter((u) => u.n >= last.n && u.qty > 0)
  const logged = logs.reduce((s, u) => s + u.qty, 0)
  // ponytail: with no finished cycle the logged amounts set the rate, which assumes every use was logged
  const L = gaps.length ? median(gaps.slice(-CYCLES)) : logged ? Math.max(1, now - last.n) / logged : null
  const out = (status, x = {}) => ({
    status, last_bought: last.date, last_qty: last.qty, qty_left: null, used_pct: null, days_left: null,
    lasts_days: null, days_per_unit: null, cycles: gaps.length, ...x,
  })

  if (tracked === 0) return out('off')
  // rebuying is what makes it a consumable, and so is logging what was used
  if (tracked !== 1 && buys.length < 2 && !logged) return out('once')
  if (L == null) return out('learning')

  const E = L * last.qty
  const life = { days_per_unit: round2(L), lasts_days: Math.round(E) }
  const gone = { ...life, qty_left: 0, used_pct: 100, days_left: 0 }
  // quiet since the latest of the last purchase, the last Used up and the last logged use
  const quiet = now - Math.max(last.n, ups.at(-1) ?? -Infinity, ...logs.map((u) => u.n))
  if (quiet > LAPSE_FACTOR * E && quiet >= LAPSE_MIN_DAYS) return out('lapsed', gone)
  if (ups.some((u) => u > last.n)) return out('used_up', gone)

  const age = Math.max(0, now - last.n), usedPart = Math.min(1, Math.max(age / E, logged / last.qty)), left = E * (1 - usedPart)
  return out(usedPart >= RUNNING_LOW_USED || left <= RUNNING_LOW_DAYS ? 'running_low' : 'in_stock', {
    ...life, qty_left: round2(last.qty * (1 - usedPart)), used_pct: Math.round(usedPart * 100), days_left: Math.round(left),
  })
}

module.exports = { isProductLine, estimateItem, dayNum,
  RUNNING_LOW_USED, RUNNING_LOW_DAYS, LIST_DAYS, LAPSE_FACTOR, LAPSE_MIN_DAYS, CYCLES }
