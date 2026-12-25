// Daily backups: a real database in a temp folder, never .data/.
const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { execFileSync, spawnSync } = require('node:child_process')
const db = require('../server/db.cjs')
const backup = require('../server/backup.cjs')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-backup-test-'))
after(() => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch {} })

const dbFile = path.join(root, 'data', 'finance.sqlite')
db.initDb(dbFile)
const add = (merchant) => db.upsertTransactions([{ account: 'Cash', posted_at: '2026-06-02T09:00:00', direction: 'expense',
  amount_cents: 1500, merchant, reviewed: 1 }], { source: 'test' })
add('First')
const count = (file) => { const c = new DatabaseSync(file, { readOnly: true }); try { return c.prepare('SELECT COUNT(*) n FROM transactions').get().n } finally { c.close() } }
const noConfig = path.join(root, 'none.json')

test('a copy holds rows still in the write-ahead log while the database stays open', () => {
  assert.ok(fs.statSync(`${dbFile}-wal`).size > 0, 'the row is still in the log')
  const r = backup.runBackup({ dbFile, now: new Date(2026, 5, 10, 9) })
  assert.equal(path.basename(r.file), 'finance-2026-06-10.sqlite')
  assert.equal(r.transactions, 1)
  assert.equal(count(r.file), 1)
  if (process.platform !== 'win32') assert.equal(fs.statSync(r.file).mode & 0o777, 0o600)
})

test('the timer makes one copy a day', () => {
  const at = (day, hour) => backup.backupTick({ dbFile, now: new Date(2026, 5, day, hour), configFile: noConfig })
  assert.ok(at(11, 0))
  assert.equal(at(11, 23), null)
  assert.ok(at(12, 0))
})

test('copies older than 30 days go, other files stay, and the newest always survives', () => {
  const dir = backup.backupDir(dbFile)
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine')
  backup.runBackup({ dbFile, now: new Date(2026, 6, 11, 9) })
  assert.deepEqual(backup.listBackups(dir).map((b) => b.day), ['2026-07-11', '2026-06-12', '2026-06-11'])
  backup.runBackup({ dbFile, now: new Date(2027, 0, 1, 9) })
  assert.deepEqual(backup.listBackups(dir).map((b) => b.day), ['2027-01-01'])
  assert.ok(fs.existsSync(path.join(dir, 'notes.txt')))
})

test('the second copy takes the photos too, and a missing drive is reported and retried', () => {
  const copyTo = path.join(root, 'nas'), configFile = path.join(root, 'backup.json')
  fs.writeFileSync(configFile, JSON.stringify({ copy_to: copyTo }))
  const receipts = path.join(path.dirname(dbFile), 'receipts')
  fs.mkdirSync(receipts, { recursive: true })
  fs.writeFileSync(path.join(receipts, 'a.jpg'), 'photo')
  const tick = (hour) => backup.backupTick({ dbFile, now: new Date(2027, 0, 2, hour), configFile })

  const missing = tick(1)
  assert.match(missing.copyError, /is not there/)
  assert.ok(fs.existsSync(missing.file), 'the local copy is still made')
  assert.ok(!fs.existsSync(copyTo), 'an absent drive is never created')

  fs.mkdirSync(copyTo)
  assert.equal(tick(2).copied, true)
  assert.equal(count(path.join(copyTo, 'finance-2027-01-02.sqlite')), 1)
  assert.equal(fs.readFileSync(path.join(copyTo, 'receipts', 'a.jpg'), 'utf8'), 'photo')
  assert.equal(tick(3), null)
})

test('a broken backup.json is an error, but the local copy is made first', () => {
  const configFile = path.join(root, 'broken.json')
  fs.writeFileSync(configFile, '{oops')
  assert.throws(() => backup.backupTick({ dbFile, now: new Date(2027, 0, 3), configFile }), /backup\.json/)
  assert.ok(fs.existsSync(path.join(backup.backupDir(dbFile), 'finance-2027-01-03.sqlite')))
})

test('a damaged file is refused and the database is left alone', () => {
  const bad = path.join(root, 'bad.sqlite')
  fs.writeFileSync(bad, 'not a database, only some text that is long enough to be read as a header')
  assert.throws(() => backup.restore({ from: bad, dbFile }))
  assert.equal(count(dbFile), 1)
})

test('the command restores a copy and keeps the database it replaced', () => {
  // Its own process and folder: restoring is only allowed once nothing has the database open.
  const file = path.join(root, 'cli', 'finance.sqlite')
  const run = (code) => execFileSync(process.execPath, ['-e', code, path.join(__dirname, '..', 'server', 'db.cjs'), file])
  const insert = (m, cents) => run(`const db = require(process.argv[1]); db.initDb(process.argv[2]); db.upsertTransactions([{ account: 'Cash',
    posted_at: '2026-06-02T09:00:00', direction: 'expense', amount_cents: ${cents}, merchant: '${m}' }], { source: 'test' })`)
  const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'backup.cjs'), ...args],
    { encoding: 'utf8', env: { ...process.env, FINANCE_DB: file, FINANCE_WEB_PORT: '1', LEDGER_API_PORT: '1', FINANCE_PORT: '1' } })
  insert('Kept', 100)
  const copy = backup.runBackup({ dbFile: file }).file
  insert('Added later', 200)
  assert.equal(count(file), 2)
  assert.match(cli('list').stdout, /finance-\d{4}-\d{2}-\d{2}\.sqlite/)
  const r = cli('restore', copy)
  assert.equal(r.status, 0, r.stderr)
  assert.equal(count(file), 1)
  const kept = fs.readdirSync(path.dirname(file)).find((n) => n.includes('.before-restore-'))
  assert.equal(count(path.join(path.dirname(file), kept)), 2)
})
