// budgets.cjs — every budget against the spending of its own period: a monthly limit over the calendar month,
// a weekly one over the week from Monday to Sunday. The web app and the budget_status tool both read this.
const reconcile = require('./reconcile.cjs')

const plusDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10)

// `today` is a local "YYYY-MM-DD". `from` is the first day and `to` the day after the last, as in listTransactions.
function budgetWindow(period, today) {
  if (period === 'weekly') {
    const from = plusDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7))
    return { from, to: plusDays(from, 7) }
  }
  const from = `${today.slice(0, 7)}-01`
  return { from, to: `${plusDays(from, 31).slice(0, 7)}-01` }
}

function currentBudgets(db, today) {
  const budgets = db.listBudgets()
  return ['monthly', 'weekly'].flatMap((period) => {
    const mine = budgets.filter((b) => (b.period === 'weekly' ? 'weekly' : 'monthly') === period)
    if (!mine.length) return []
    const { from, to } = budgetWindow(period, today)
    // No row limit that could bite: "Total" adds up every category in the list.
    const spendByCategory = db.categoryBreakdown({ from, to, direction: 'expense', limit: 100000 })
    // period_label stays the month for both: installed iPhone apps read it as "YYYY-MM".
    return reconcile.budgetStatus({ budgets: mine, spendByCategory, period_label: today.slice(0, 7) })
      .map((b) => ({ ...b, from, to }))
  }).sort((a, b) => (b.pct_used ?? -1) - (a.pct_used ?? -1))
}

module.exports = { budgetWindow, currentBudgets }
