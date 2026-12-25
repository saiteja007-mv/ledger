// backup.cjs — one verified copy of the database per day, kept for 30 days.
//
// Copies are made with VACUUM INTO, which reads a consistent snapshot while the web app, the iPhone API and the
// MCP server keep writing. Copying finance.sqlite by hand can miss whatever is still in its -wal file.
// Only ledger-web runs the timer (web/index.cjs); scripts/backup.cjs runs, lists and restores by hand.
//
// They live in backups/ beside the database in use. That survives a bad write or a bad edit, not a dead disk, so
// .data/backup.json may name a second place, ideally on another machine: {"copy_to": "/mnt/nas/ledger"}.
// That folder must already exist (an unmounted drive must fail loudly, not fill the local disk). It gets the
// same daily copies plus the receipt photos. Tokens and keys are never copied.
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

const KEEP_DAYS = 30
const NAME = /^finance-(\d{4}-\d{2}-\d{2})\.sqlite$/
const CONFIG = path.join(__dirname, '..', '.data', 'backup.json')

const p2 = (x) => String(x).padStart(2, '0')
const localDay = (d) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
const backupDir = (dbFile) => path.join(path.dirname(dbFile), 'backups')

// A missing file means no second copy. One that can't be read or parsed is a mistake to report, not to ignore.
function readConfig(file = CONFIG) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (e) { if (e.code === 'ENOENT') return {}; throw e }
  return JSON.parse(text)
}

// Newest first.
function listBackups(dir) {
  let names
  try { names = fs.readdirSync(dir) } catch { return [] }
  return names.filter((n) => NAME.test(n)).sort().reverse()
    .map((n) => ({ day: n.match(NAME)[1], file: path.join(dir, n) }))
}

// Opens a copy the way a restore would and returns its row counts; throws if it is damaged or not a Ledger database.
function verify(file) {
  const c = new DatabaseSync(file, { readOnly: true })
  try {
    const check = c.prepare('PRAGMA integrity_check').get().integrity_check
    if (check !== 'ok') throw new Error(`integrity check: ${check}`)
    return {
      transactions: c.prepare('SELECT COUNT(*) n FROM transactions').get().n,
      accounts: c.prepare('SELECT COUNT(*) n FROM accounts').get().n,
    }
  } finally { c.close() }
}

// Copies older than KEEP_DAYS go, but never the newest one: a server that was off for months keeps its last copy.
function prune(dir, now) {
  const oldest = new Date(now)
  oldest.setDate(oldest.getDate() - KEEP_DAYS)
  for (const b of listBackups(dir).slice(1)) if (b.day < localDay(oldest)) fs.rmSync(b.file, { force: true })
}

// Never leaves a half-written file under a real backup name.
function copyWhole(from, to) {
  const tmp = `${to}.tmp`
  fs.copyFileSync(from, tmp)
  try { fs.chmodSync(tmp, 0o600) } catch {}   // some network drives have no modes
  fs.renameSync(tmp, to)
}

function copyElsewhere({ file, dbFile, copyTo, now }) {
  if (!fs.existsSync(copyTo)) throw new Error(`${copyTo} is not there (is the drive connected?)`)
  const target = path.join(copyTo, path.basename(file))
  copyWhole(file, target)
  verify(target)
  prune(copyTo, now)
  // Receipt photos are named by their content, so one already there never needs copying again.
  const from = path.join(path.dirname(dbFile), 'receipts'), to = path.join(copyTo, 'receipts')
  if (!fs.existsSync(from)) return
  fs.mkdirSync(to, { recursive: true, mode: 0o700 })
  for (const name of fs.readdirSync(from)) {
    if (!fs.existsSync(path.join(to, name)) && fs.statSync(path.join(from, name)).isFile()) {
      copyWhole(path.join(from, name), path.join(to, name))
    }
  }
}

// Makes (or remakes) today's copy. A failed second copy is returned as copyError: the local one still counts.
function runBackup({ dbFile, now = new Date(), copyTo = null }) {
  const dir = backupDir(dbFile)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, `finance-${localDay(now)}.sqlite`), tmp = `${file}.tmp`
  fs.rmSync(tmp, { force: true })
  const src = new DatabaseSync(dbFile)
  try { src.exec('PRAGMA busy_timeout = 5000'); src.prepare('VACUUM INTO ?').run(tmp) } finally { src.close() }
  let counts
  try {
    fs.chmodSync(tmp, 0o600)
    counts = verify(tmp)
    fs.renameSync(tmp, file)
  } catch (e) { fs.rmSync(tmp, { force: true }); throw e }
  prune(dir, now)
  let copyError = null
  if (copyTo) try { copyElsewhere({ file, dbFile, copyTo, now }) } catch (e) { copyError = e.message }
  return { file, ...counts, copied: Boolean(copyTo) && !copyError, copyError }
}

// Puts a copy back. Every Ledger process must be stopped first (scripts/backup.cjs checks). The database being
// replaced is kept beside it, so a restore can itself be undone.
function restore({ from, dbFile, now = new Date() }) {
  const counts = verify(from)
  const incoming = `${dbFile}.restoring`
  fs.copyFileSync(from, incoming)
  fs.chmodSync(incoming, 0o600)
  let kept = null
  if (fs.existsSync(dbFile)) {
    // Fold the write-ahead log into the file first, so the kept copy is complete on its own.
    const old = new DatabaseSync(dbFile)
    try { old.exec('PRAGMA wal_checkpoint(TRUNCATE)') } finally { old.close() }
    kept = `${dbFile}.before-restore-${localDay(now)}-${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`
    fs.renameSync(dbFile, kept)
  }
  for (const ext of ['-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true })
  fs.renameSync(incoming, dbFile)
  return { ...counts, kept }
}

// Hourly, so a computer that was asleep still gets its copy when it wakes. Does nothing once today's exists,
// unless the second copy failed: then it tries again, because a drive may only be connected for part of a day.
function backupTick({ dbFile, now = new Date(), configFile = CONFIG }) {
  let copyTo = null, configError = null
  try { copyTo = readConfig(configFile).copy_to || null } catch (e) { configError = `backup.json: ${e.message}` }
  const name = `finance-${localDay(now)}.sqlite`
  const here = fs.existsSync(path.join(backupDir(dbFile), name))
  const there = !copyTo || fs.existsSync(path.join(copyTo, name))
  const r = here && there ? null : runBackup({ dbFile, now, copyTo })
  if (configError) throw new Error(configError)
  return r
}

function startBackupTimer({ dbFile, everyMs = 3600000 }) {
  const tick = () => {
    try {
      const r = backupTick({ dbFile })
      if (r) console.log(`[backup] ${path.basename(r.file)}: ${r.transactions} transactions${r.copied ? ', second copy made' : ''}`)
      if (r?.copyError) console.error(`[backup] second copy failed: ${r.copyError}`)
    } catch (e) { console.error(`[backup] failed: ${e.message}`) }
  }
  tick()
  const id = setInterval(tick, everyMs)
  return { stop: () => clearInterval(id) }
}

module.exports = { KEEP_DAYS, CONFIG, backupDir, readConfig, listBackups, verify, runBackup, restore, backupTick, startBackupTimer }
