#!/usr/bin/env node
// Database backups by hand. The web app already makes one a day (server/backup.cjs).
//   node scripts/backup.cjs                  make today's copy now
//   node scripts/backup.cjs list             the copies there are, newest first
//   node scripts/backup.cjs restore <file>   put a copy back; stop Ledger first
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const backup = require('../server/backup.cjs')

const DATA = path.join(__dirname, '..', '.data')
const dbFile = path.resolve(process.env.FINANCE_DB || path.join(DATA, 'finance.sqlite'))
const fail = (message) => { console.error(`backup: ${message}`); process.exit(1) }

// Which Ledger processes answer: they hold the database open, and would keep writing to the replaced file.
async function running() {
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(path.join(DATA, 'install.json'), 'utf8')).ports || {} } catch {}
  const ports = [process.env.FINANCE_WEB_PORT || saved.web || 42832, process.env.LEDGER_API_PORT || saved.api || 8098,
    process.env.FINANCE_PORT || saved.mcp || 42820]
  const apps = await Promise.all(ports.map((port) => new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 2000 }, (res) => {
      let body = ''
      res.on('data', (d) => { body += d })
      res.on('end', () => { try { resolve(JSON.parse(body).app) } catch { resolve(null) } })
    })
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(null))
  })))
  return apps.filter((a) => ['finance-web', 'ledger-api', 'finance-mcp'].includes(a))
}

async function main() {
  const [command = 'run', arg] = process.argv.slice(2)
  if (command === 'run') {
    if (!fs.existsSync(dbFile)) fail('there is no database yet')
    const r = backup.runBackup({ dbFile, copyTo: backup.readConfig().copy_to || null })
    console.log(`${r.file}\n${r.transactions} transactions, ${r.accounts} accounts, checked`)
    if (r.copyError) fail(`the second copy failed: ${r.copyError}`)
    if (r.copied) console.log('second copy made and checked')
  } else if (command === 'list') {
    const all = backup.listBackups(backup.backupDir(dbFile))
    console.log(all.length ? all.map((b) => `${b.day}  ${b.file}`).join('\n') : 'no backups yet')
  } else if (command === 'restore') {
    if (!arg || !fs.existsSync(arg)) fail('name the copy to restore (node scripts/backup.cjs list)')
    const up = await running()
    if (up.length) fail(`${up.join(' and ')} still running. Stop Ledger first: node scripts/install.cjs --uninstall (keeps your data)`)
    const r = backup.restore({ from: path.resolve(arg), dbFile })
    console.log(`restored ${r.transactions} transactions and ${r.accounts} accounts`)
    if (r.kept) console.log(`the database it replaced is kept at ${r.kept}`)
    console.log('Start Ledger again: node scripts/install.cjs')
  } else fail(`unknown command "${command}"; use run, list or restore <file>`)
}
main().catch((e) => fail(e.message))
