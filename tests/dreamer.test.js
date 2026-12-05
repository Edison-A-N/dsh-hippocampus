import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../lib/store.js'
import { dreamerReplyText } from '../lib/index.js'
import { Dreamer, TICK_MS, CURATE_BATCH_ROWS, curateBatches, contentFingerprint, anyPathExists, pathHints, resolveHint, fileExcerpt, trackedFiles, REVERIFY_AFTER_MS } from '../lib/dreamer.js'

const gitIn = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir, stdio: 'pipe' })

const setup = (complete) => {
  const dir = mkdtempSync(join(tmpdir(), 'hippo-dream-'))
  const store = new MemoryStore(join(dir, 'm.db'))
  store.registerProject('p1', dir, 'dir')
  const dreamer = new Dreamer({ store, complete })
  // verify reads git-tracked files a memory names; give the fixtures one
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs', 'setup.md'), '# Setup\nrun npm install\n')
  gitIn(dir, 'init', '-q')
  gitIn(dir, 'add', 'docs/setup.md')
  gitIn(dir, 'commit', '-qm', 'init')
  return { store, dreamer, dir }
}

test('tick runs nothing when store is empty', async () => {
  const calls = []
  const { dreamer } = setup(async (system) => { calls.push(system); return '{"verdicts":[]}' })
  const ran = await dreamer.tick()
  assert.deepEqual(ran, [])
  assert.equal(calls.length, 0)
})

test('verify records an archive verdict as stale, never archives', async () => {
  const { store, dreamer, dir } = setup(async (system, user) => {
    assert.match(system, /verify project memories/i)
    const payload = JSON.parse(user)
    assert.equal(payload.memories.length, 1)
    assert.equal(payload.memories[0].evidence[0].file, 'docs/setup.md')
    assert.match(payload.memories[0].evidence[0].excerpt, /run npm install/, 'verify sends file evidence, not just paths')
    return JSON.stringify({ verdicts: [{ id: 1, verdict: 'archive', content: null, reason: 'file gone' }] })
  })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  const ran = await dreamer.tick()
  const rows = store.list({ projectId: 'p1' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verification_status, 'stale')
  assert.ok(ran.some(entry => entry.startsWith('verify:')))
})

test('verify updates content per the manifest', async () => {
  const { store, dreamer } = setup(async () => JSON.stringify({
    verdicts: [{ id: 1, verdict: 'update', content: 'setup steps live in docs/install.md now', reason: 'renamed' }],
  }))
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  await dreamer.tick()
  const rows = store.list({ projectId: 'p1' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].content, 'setup steps live in docs/install.md now')
  assert.equal(rows[0].verification_status, 'unverified', 'the model does not certify its own rewrite')
})

test('verify never sends process rules', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => { calls += 1; return '{"verdicts":[]}' })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'always read docs/setup.md before installing' })
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 0)
})

test('verify re-checks a verified row when its file changes after the verified commit', async () => {
  let calls = 0
  let lastPayload
  const { store, dreamer, dir } = setup(async (_system, user) => {
    calls += 1
    lastPayload = JSON.parse(user)
    return JSON.stringify({ verdicts: lastPayload.memories.map(entry => ({ id: entry.id, verdict: 'verified', content: null, reason: '' })) })
  })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  await dreamer.runNow('p1', 'verify')
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 1, 'no diff, fresh check: not re-sent')
  writeFileSync(join(dir, 'docs', 'setup.md'), '# Setup\nrun pnpm install\n')
  gitIn(dir, 'commit', '-qam', 'pnpm')
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 2)
  assert.match(lastPayload.memories[0].diffSinceVerified, /\+run pnpm install/)
  // a verified commit rewritten away: the diff fails and the row is re-checked
  store.db.prepare("UPDATE memories SET verified_commit = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' WHERE id = 1").run()
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 3)
})

test('a skip on a verified row lapses the verified mark; omitted rows are stamped too', async () => {
  let verdict = 'verified'
  let calls = 0
  const { store, dreamer, dir } = setup(async (_system, user) => {
    calls += 1
    const payload = JSON.parse(user)
    return JSON.stringify({ verdicts: verdict === 'omit' ? [] : payload.memories.map(entry => ({ id: entry.id, verdict, content: null, reason: '' })) })
  })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  await dreamer.runNow('p1', 'verify')
  assert.equal(store.get(1).verification_status, 'verified')
  writeFileSync(join(dir, 'docs', 'setup.md'), 'changed\n')
  gitIn(dir, 'commit', '-qam', 'c')
  verdict = 'skip'
  await dreamer.runNow('p1', 'verify')
  assert.equal(store.get(1).verification_status, 'unverified')
  writeFileSync(join(dir, 'docs', 'setup.md'), 'changed again\n')
  gitIn(dir, 'commit', '-qam', 'd')
  verdict = 'omit'
  await dreamer.runNow('p1', 'verify')
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 3, 'a row the manifest omitted waits like a skip')
})

test('verify stamps a skip so the row waits instead of being re-sent daily', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => { calls += 1; return JSON.stringify({ verdicts: [{ id: 1, verdict: 'skip', content: null, reason: 'n/a' }] }) })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  await dreamer.runNow('p1', 'verify')
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 1)
  assert.equal(store.get(1).verification_status, 'unverified')
})

test('verify stores verified status and skips the row next run until the window passes', async () => {
  let calls = 0
  const { store, dreamer } = setup(async (_system, user) => {
    calls += 1
    const payload = JSON.parse(user)
    return JSON.stringify({ verdicts: payload.memories.map(entry => ({ id: entry.id, verdict: 'verified', content: null, reason: '' })) })
  })
  const row = store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'setup steps live in docs/setup.md' })
  await dreamer.runNow('p1', 'verify')
  assert.equal(store.get(row.id).verification_status, 'verified')
  const again = await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 1, 'a freshly verified row with no diff is not re-sent')
  assert.equal(again.result.checked, 0)
  store.db.prepare('UPDATE memories SET verified_at = ? WHERE id = ?').run(Date.now() - REVERIFY_AFTER_MS - 1, row.id)
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 2, 'an old verification is re-checked')
})

test('verify stale verdict records status without touching content', async () => {
  const { store, dreamer } = setup(async () => JSON.stringify({ verdicts: [{ id: 1, verdict: 'stale', content: null, reason: 'drifted' }] }))
  store.write({ projectId: 'p1', category: 'CONFIG_VALUES', content: 'install step: docs/setup.md' })
  await dreamer.runNow('p1', 'verify')
  const row = store.get(1)
  assert.equal(row.status, 'active')
  assert.equal(row.verification_status, 'stale')
})

test('verify ignores notes, untracked files and paths that do not resolve to files', async () => {
  let calls = 0
  const { store, dreamer, dir } = setup(async () => { calls += 1; return '{"verdicts":[]}' })
  writeFileSync(join(dir, 'docs', 'untracked.md'), 'x')
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'note about docs/setup.md', sourceType: 'note' })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'untracked docs/untracked.md' })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'lives in src/missing.js' })
  await dreamer.runNow('p1', 'verify')
  assert.equal(calls, 0)
})

test('curate archives only into a surviving same-category memory', async () => {
  const { store, dreamer } = setup(async () => JSON.stringify({
    actions: [
      { id: 1, op: 'archive', content: null, merged_into: null, reason: 'redundant' },
      { id: 2, op: 'archive', content: null, merged_into: 3, reason: 'dup of 3' },
      { id: 4, op: 'archive', content: null, merged_into: 6, reason: 'other category' },
    ],
  }))
  for (const content of ['rule one', 'rule two', 'rule three', 'rule four', 'rule five']) {
    store.write({ projectId: 'p1', category: 'PROJECT_RULES', content })
  }
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'arch fact' })
  const run = await dreamer.runNow('p1', 'curate')
  const active = store.list({ projectId: 'p1', category: 'PROJECT_RULES' }).map(row => row.id).sort()
  assert.deepEqual(active, [1, 3, 4, 5])
  assert.equal(store.get(2).superseded_by, 3)
  assert.equal(run.result.refused, 2)
})

test('curate refuses a shrinking rewrite without a survivor and gates demotion to notes', async () => {
  const long = 'this rule carries a lot of important detail that must not silently vanish from memory'
  const { store, dreamer } = setup(async () => JSON.stringify({
    actions: [
      { id: 1, op: 'update', content: 'short', merged_into: null, reason: 'tighten' },
      { id: 2, op: 'note', content: null, merged_into: null, reason: 'backlog item' },
      { id: 3, op: 'note', content: null, merged_into: null, reason: 'looks dated' },
      { id: 4, op: 'note', content: null, merged_into: null, reason: 'timeless' },
      { id: 5, op: 'archive', content: null, merged_into: 2, reason: 'into a demoted row' },
      { id: 6, op: 'note', content: null, merged_into: null, reason: 'dated rule' },
    ],
  }))
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: long })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'backlog: do x later' })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'Since 2026-01-05: run the full test suite before a release', importance: 80 })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'rule four' })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'rule five' })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'Design rule (since 2026-01-05): keep the public API stable', importance: 75 })
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(store.get(1).content, long)
  assert.equal(store.get(2).source_type, 'note', 'a pending item may become a note')
  assert.equal(store.get(3).source_type, 'agent', 'importance >= 80 is never demoted')
  assert.equal(store.get(4).source_type, 'agent', 'timeless text is never demoted')
  assert.equal(store.get(5).status, 'active', 'a demoted row is no survivor')
  assert.equal(store.get(6).source_type, 'agent', 'a date alone does not make a rule demotable')
  assert.equal(run.result.refused, 5)
})

test('curate rotates categories and applies noop/update/archive', async () => {
  const seen = []
  const { store, dreamer } = setup(async (system, user) => {
    seen.push(JSON.parse(user))
    return JSON.stringify({
      actions: seen.length === 1
        ? [{ id: 1, op: 'update', content: 'tightened rule', reason: 'wording' }, { id: 2, op: 'noop', content: null, reason: '' }]
        : [{ id: 3, op: 'archive', content: null, merged_into: 4, reason: 'superseded' }],
    })
  })
  for (const content of ['rule one', 'rule two', 'rule three', 'rule four', 'rule five']) {
    store.write({ projectId: 'p1', category: 'PROJECT_RULES', content })
  }
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'arch fact one' })
  await dreamer.tick()
  // first due task order: verify (no path hints → gate skips), curate runs PROJECT_RULES
  assert.equal(seen.length, 1)
  assert.equal(seen[0].category, 'PROJECT_RULES')
  const contents = store.list({ projectId: 'p1', category: 'PROJECT_RULES' }).map(row => row.content).sort()
  assert.deepEqual(contents, ['rule five', 'rule four', 'rule three', 'rule two', 'tightened rule'])
})

test('manifest parse failure is recorded and retried, not thrown out of tick', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => { calls += 1; return 'not json at all' })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'rule in docs/setup.md' })
  const ran = await dreamer.tick()
  assert.equal(calls, 1)
  assert.deepEqual(ran, [])
})

test('daily schedule: second immediate tick is a no-op after success', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => { calls += 1; return '{"verdicts":[]}' })
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'rule in docs/setup.md' })
  await dreamer.tick()
  await dreamer.tick()
  assert.equal(calls, 1)
})

const seedEveryCategory = (store) => {
  for (const category of ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING']) {
    for (const n of [1, 2]) store.write({ projectId: 'p1', category, content: `${category} fact ${n}` })
  }
}

test('curate rotation advances across daily ticks and manual runs', async (t) => {
  let now = Date.UTC(2026, 0, 1)
  t.mock.method(Date, 'now', () => now)
  const categories = []
  const { store, dreamer } = setup(async (_system, user) => {
    categories.push(JSON.parse(user).category)
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  for (let day = 0; day < 5; day += 1) {
    await dreamer.tick()
    now += 24 * 60 * 60_000
  }
  assert.deepEqual(categories, ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING'])
  await dreamer.runNow('p1', 'curate')
  await dreamer.runNow('p1', 'curate')
  assert.deepEqual(categories.slice(5), ['PROJECT_RULES', 'ARCHITECTURE'])
  // a restart (a new Dreamer on the same store) continues the rotation
  const restarted = new Dreamer({ store, complete: async (_system, user) => {
    categories.push(JSON.parse(user).category)
    return '{"actions":[]}'
  } })
  await restarted.tick()
  assert.equal(categories.at(-1), 'CONSTRAINTS')
})

test('a task that keeps failing stops hot-retrying and waits a day', async (t) => {
  let now = Date.UTC(2026, 0, 1)
  t.mock.method(Date, 'now', () => now)
  let calls = 0
  let failing = false
  const { store, dreamer } = setup(async () => {
    calls += 1
    if (failing) throw new Error('model returned nothing')
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  const ticksFor = async (hours) => {
    for (let tick = 0; tick < hours * 4; tick += 1) {
      await dreamer.tick()
      now += TICK_MS
    }
  }
  // never succeeded in this process
  failing = true
  await ticksFor(24)
  assert.equal(calls, 3, 'first attempt plus hot retries, then nothing for the rest of the day')
  calls = 0
  await ticksFor(24)
  assert.equal(calls, 3, 'the next day gets one fresh attempt and its hot retries')
  // failing again a day after a success
  failing = false
  calls = 0
  await ticksFor(24)
  assert.equal(calls, 1)
  failing = true
  calls = 0
  await ticksFor(24)
  assert.equal(calls, 3)
})

test('gate: curate needs at least 5 memories', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => { calls += 1; return '{"actions":[]}' })
  store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: 'only one' })
  await dreamer.tick()
  assert.equal(calls, 0)
})

test('path helpers: hints, git-tracked allowlist, excerpts', () => {
  assert.deepEqual(pathHints('see lib/store.js and ~/.dsh/AGENTS.md and /etc/hosts.conf'), ['lib/store.js', '~/.dsh/AGENTS.md', '/etc/hosts.conf'])
  const root = mkdtempSync(join(tmpdir(), 'hippo-root-'))
  const outside = mkdtempSync(join(tmpdir(), 'hippo-out-'))
  writeFileSync(join(outside, 'id_secret'), 'KEY')
  writeFileSync(join(root, 'a.js'), 'x')
  writeFileSync(join(root, 'untracked.js'), 'x')
  writeFileSync(join(root, '.env.local'), 'SECRET=1')
  writeFileSync(join(root, 'img.png'), Buffer.from([0x89, 0x50, 0, 0, 1]))
  symlinkSync(join(outside, 'id_secret'), join(root, 'link.txt'))
  gitIn(root, 'init', '-q')
  gitIn(root, 'add', 'a.js', '.env.local', 'img.png', 'link.txt')
  gitIn(root, 'commit', '-qm', 'x')
  const tracked = trackedFiles(root)
  assert.equal(resolveHint(root, 'a.js', tracked)?.rel, 'a.js')
  assert.equal(resolveHint(root, 'untracked.js', tracked), null, 'only git-tracked files are evidence')
  assert.equal(resolveHint(root, '.env.local', tracked), null, 'secret-looking files are refused even when tracked')
  assert.equal(resolveHint(root, 'link.txt', tracked), null, 'a symlink out of the repo is refused')
  assert.equal(resolveHint(root, '~/.npmrc', tracked), null, 'home files are never evidence')
  assert.equal(resolveHint(root, '/etc/hosts.conf', tracked), null)
  assert.equal(fileExcerpt(join(root, 'img.png'), 'x'), null, 'binary files are not evidence')
  assert.equal(trackedFiles(outside), null, 'a non-git root has no evidence')
  const big = join(root, 'big.js')
  writeFileSync(big, Array.from({ length: 2000 }, (_, i) => i === 1500 ? 'const SPECIAL_MARKER = 1 // 压缩引擎' : `line ${i}`).join('\n'))
  const excerpt = fileExcerpt(big, 'uses SPECIAL_MARKER', 500)
  assert.match(excerpt.text, /1501: const SPECIAL_MARKER = 1/)
  assert.equal(excerpt.complete, false)
  assert.ok(excerpt.text.length <= 500)
  assert.match(fileExcerpt(big, '默认的压缩引擎', 500).text, /1501:/, 'CJK words select lines too')
  assert.equal(fileExcerpt(join(root, 'a.js'), 'x').complete, true)
})

test('path helpers', () => {
  assert.equal(contentFingerprint('a'), contentFingerprint('a'))
  const dir = mkdtempSync(join(tmpdir(), 'hippo-paths-'))
  mkdirSync(join(dir, 'docs'))
  writeFileSync(join(dir, 'docs', 'x.md'), 'x')
  assert.equal(anyPathExists(dir, ['docs/x.md', 'nope.md']), true)
  assert.equal(anyPathExists(dir, ['nope.md']), false)
})

test('curateBatches caps each batch and keeps similar memories together', () => {
  const rows = []
  let id = 0
  rows.push({ id: ++id, content: 'the gateway rejects tool calls combined with reasoning effort' })
  for (let n = 0; n < 70; n += 1) {
    rows.push({ id: ++id, content: `deploy script ${n} restarts the web service after a build` })
    rows.push({ id: ++id, content: `unit test fixture ${n} uses a throwaway sqlite directory` })
  }
  rows.push({ id: ++id, content: 'gateway rejects reasoning effort combined with tool calls' })
  const batches = curateBatches(rows)
  assert.equal(batches.flat().length, rows.length, 'every row lands in exactly one batch')
  assert.equal(new Set(batches.flat().map(row => row.id)).size, rows.length)
  assert.ok(batches.every(batch => batch.length <= CURATE_BATCH_ROWS))
  const home = rowId => batches.findIndex(batch => batch.some(row => row.id === rowId))
  assert.equal(home(1), home(id), 'near-duplicates at opposite ends of the input share a batch')
  const mixed = batches.filter(batch => batch.some(row => row.content.startsWith('deploy')) && batch.some(row => row.content.startsWith('unit test')))
  assert.ok(mixed.length <= 1, 'the two interleaved topics are not spread across batches')
  assert.deepEqual(curateBatches([{ id: 1, content: 'x'.repeat(30) }, { id: 2, content: 'y'.repeat(30) }], { maxChars: 40 }).map(b => b.length), [1, 1])
})

const seedRules = (store, count) => {
  for (let n = 0; n < count; n += 1) store.write({ projectId: 'p1', category: 'PROJECT_RULES', content: `rule number ${n} about topic ${n % 7}` })
}

test('curate sends a large category in batches and skips a batch that fails after one succeeded', async () => {
  const sizes = []
  const { store, dreamer } = setup(async (_system, user) => {
    const { memories } = JSON.parse(user)
    sizes.push(memories.length)
    if (sizes.length === 2) throw new Error('gateway 502')
    return JSON.stringify({ actions: [{ id: memories[0].id, op: 'update', content: `${memories[0].content} (checked)`, reason: 'wording' }] })
  })
  seedRules(store, 150)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'ok')
  assert.ok(sizes.length >= 3 && sizes.every(size => size <= CURATE_BATCH_ROWS))
  assert.equal(run.result.batches, sizes.length)
  assert.equal(run.result.failedBatches, 1)
  assert.equal(run.result.considered, 150 - sizes[1])
  assert.equal(run.result.applied, sizes.length - 1)
  assert.deepEqual(run.result.batchErrors, ['gateway 502'])
})

test('a first batch that keeps failing on its own content does not hold the rotation', async () => {
  const calls = []
  let firstIds
  const { store, dreamer } = setup(async (_system, user) => {
    const { category, memories } = JSON.parse(user)
    calls.push(category)
    firstIds ??= memories.map(m => m.id)
    if (memories.some(m => firstIds.includes(m.id))) return 'I cannot help with that.'
    return '{"actions":[]}'
  })
  seedRules(store, 90)
  store.write({ projectId: 'p1', category: 'ARCHITECTURE', content: 'arch fact' })
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'ok')
  assert.equal(run.result.failedBatches, 1)
  assert.match(run.result.batchErrors[0], /manifest parse failed/)
  await dreamer.runNow('p1', 'curate')
  assert.equal(calls.at(-1), 'ARCHITECTURE', 'the rotation moves on')
})

test('a failed curate run moves the rotation on and records its category', async () => {
  let fail = true
  const categories = []
  const { store, dreamer } = setup(async (_system, user) => {
    categories.push(JSON.parse(user).category)
    if (fail) throw new Error('gateway 502')
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  const failed = await dreamer.runNow('p1', 'curate')
  assert.equal(failed.status, 'error')
  assert.equal(failed.result.category, 'PROJECT_RULES')
  assert.match(failed.result.error, /curate PROJECT_RULES: no batch succeeded \(1 failed\): gateway 502/)
  fail = false
  await dreamer.runNow('p1', 'curate')
  assert.deepEqual(categories, ['PROJECT_RULES', 'ARCHITECTURE'])
})

test('curate stops after two failed batches in a row', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => {
    calls += 1
    throw new Error('stream error')
  })
  seedRules(store, 150)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'error')
  assert.equal(calls, 2, 'no call per remaining batch on a route that does not answer')
})

test('a run that succeeds once and then keeps failing stops early but counts as done', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => {
    calls += 1
    if (calls > 1) throw new Error('stream error')
    return '{"actions":[]}'
  })
  seedRules(store, 150)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'ok')
  assert.equal(calls, 3)
  assert.equal(run.result.failedBatches, 2)
  assert.equal(run.result.stoppedAfterFailures, true)
})

test('each turn of a category starts at a different batch, so failing batches cannot starve the rest', async () => {
  const firstOfRun = []
  let lastRun = -1
  let run = 0
  let poison
  const { store, dreamer } = setup(async (_system, user) => {
    const { category, memories } = JSON.parse(user)
    if (category !== 'PROJECT_RULES') return '{"actions":[]}'
    if (lastRun !== run) { firstOfRun.push(memories[0].id); lastRun = run }
    poison ??= new Set(memories.map(m => m.id))
    if (memories.some(m => poison.has(m.id))) throw new Error('refused')
    return '{"actions":[]}'
  })
  seedRules(store, 150)
  for (const category of ['ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING']) store.write({ projectId: 'p1', category, content: `${category} fact` })
  for (run = 0; run < 10; run += 1) await dreamer.runNow('p1', 'curate')
  assert.equal(firstOfRun.length, 2, 'PROJECT_RULES came round twice in ten runs')
  assert.notEqual(firstOfRun[0], firstOfRun[1], 'the second turn started at another batch')
  const runs = store.db.prepare("SELECT json_extract(result_json, '$.category') AS c FROM dream_runs ORDER BY id").all().map(r => r.c)
  assert.deepEqual(runs.slice(0, 5), ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING'])
})

test('a half that fails for a reason other than the cap stops the split', async () => {
  let calls = 0
  const { store, dreamer } = setup(async (_system, user) => {
    calls += 1
    const { memories } = JSON.parse(user)
    if (memories.length > 10) throw Object.assign(new Error('cut off'), { code: 'truncated' })
    throw new Error('stream error')
  })
  seedRules(store, 20)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'error')
  assert.equal(calls, 2, 'the whole batch, then one half; not the second half')
})

test('a split batch whose second half fails keeps the first half applied and counted', async () => {
  let calls = 0
  const { store, dreamer } = setup(async (_system, user) => {
    calls += 1
    const { memories } = JSON.parse(user)
    if (memories.length > 10) throw Object.assign(new Error('cut off'), { code: 'truncated' })
    if (calls === 3) throw new Error('stream error')
    return JSON.stringify({ actions: [{ id: memories[0].id, op: 'update', content: `${memories[0].content} (checked)`, reason: 'wording' }] })
  })
  seedRules(store, 20)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'ok')
  assert.equal(run.result.considered, 10)
  assert.equal(run.result.applied, 1)
  assert.deepEqual(run.result.batchErrors, ['stream error'])
})

test('a failed attempt whose every reply is cut off costs at most 6 calls', async () => {
  let calls = 0
  const { store, dreamer } = setup(async () => {
    calls += 1
    throw Object.assign(new Error('cut off'), { code: 'truncated' })
  })
  seedRules(store, 150)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'error')
  assert.equal(calls, 6, 'two batches, each the whole batch and both halves')
})

test('an aborted curate run keeps its category for the next run', async () => {
  const categories = []
  const controller = new AbortController()
  const { store, dreamer } = setup(async (_system, user) => {
    categories.push(JSON.parse(user).category)
    if (categories.length === 1) {
      controller.abort()
      throw new Error('aborted')
    }
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  const aborted = await dreamer.runNow('p1', 'curate', controller.signal)
  assert.equal(aborted.status, 'error')
  assert.equal(aborted.result.category, undefined)
  await dreamer.runNow('p1', 'curate')
  assert.deepEqual(categories, ['PROJECT_RULES', 'PROJECT_RULES'])
})

test('a batch cut off at the token cap is split in half once', async () => {
  const sizes = []
  const { store, dreamer } = setup(async (_system, user) => {
    const { memories } = JSON.parse(user)
    sizes.push(memories.length)
    if (memories.length > 10) throw Object.assign(new Error('cut off'), { code: 'truncated' })
    return '{"actions":[]}'
  })
  seedRules(store, 20)
  const run = await dreamer.runNow('p1', 'curate')
  assert.equal(run.status, 'ok')
  assert.deepEqual(sizes, [20, 10, 10])
  assert.equal(run.result.considered, 20)
  assert.equal(run.result.failedBatches, undefined)
})

test('curate refuses a survivor from another batch', async () => {
  let batch = 0
  let firstBatchIds = []
  const { store, dreamer } = setup(async (_system, user) => {
    const { memories } = JSON.parse(user)
    batch += 1
    if (batch === 1) {
      firstBatchIds = memories.map(m => m.id)
      return '{"actions":[]}'
    }
    return JSON.stringify({ actions: [{ id: memories[0].id, op: 'archive', merged_into: firstBatchIds[0], reason: 'dup' }] })
  })
  seedRules(store, 90)
  const run = await dreamer.runNow('p1', 'curate')
  assert.ok(run.result.batches >= 2)
  assert.equal(run.result.applied, 0)
  assert.equal(run.result.refused, run.result.batches - 1)
  assert.equal(store.list({ projectId: 'p1', category: 'PROJECT_RULES' }).length, 90)
})

test('curate skips rows changed while earlier batches ran', async () => {
  let batch = 0
  const seen = []
  const { store, dreamer } = setup(async (_system, user) => {
    const { memories } = JSON.parse(user)
    batch += 1
    seen.push(memories.map(m => m.id))
    if (batch === 1) {
      // a session edits one row of a later batch while this call runs
      const later = store.list({ projectId: 'p1', category: 'PROJECT_RULES' }).find(row => !memories.some(m => m.id === row.id))
      store.update(later.id, { content: `${later.content} edited in a session` })
      seen.edited = later.id
    }
    return '{"actions":[]}'
  })
  seedRules(store, 90)
  await dreamer.runNow('p1', 'curate')
  assert.ok(!seen.slice(1).flat().includes(seen.edited), 'the edited row is not sent with its old text')
})

test('a slow run keeps its lease and an overlapping tick or manual run does not start a second one', async (t) => {
  let now = Date.UTC(2026, 0, 1)
  t.mock.method(Date, 'now', () => now)
  t.mock.timers.enable({ apis: ['setInterval'] })
  let release
  let calls = 0
  const { store, dreamer } = setup(async () => {
    calls += 1
    if (calls === 1) await new Promise(resolve => { release = resolve })
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  const first = dreamer.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls, 1)
  // the model call outlasts the lease and the tick interval
  for (let step = 0; step < 20; step += 1) {
    now += 60_000
    t.mock.timers.tick(60_000)
  }
  assert.deepEqual(await dreamer.tick(), [], 'an overlapping tick returns at once')
  await assert.rejects(dreamer.runNow('p1', 'curate'), /in flight/)
  assert.equal(calls, 1)
  release()
  await first
})

test('a tick that starts while the previous one runs does nothing, even on another project', async () => {
  let release
  const projects = []
  const { store, dreamer } = setup(async (_system, user) => {
    projects.push(user)
    if (projects.length === 1) await new Promise(resolve => { release = resolve })
    return '{"actions":[]}'
  })
  seedEveryCategory(store)
  store.registerProject('p2', mkdtempSync(join(tmpdir(), 'hippo-dream-p2-')), 'dir')
  for (const n of [1, 2, 3, 4, 5]) store.write({ projectId: 'p2', category: 'PROJECT_RULES', content: `p2 rule ${n}` })
  const first = dreamer.tick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(await dreamer.tick(), [])
  assert.equal(projects.length, 1, 'the second tick did not start p2 while p1 runs')
  release()
  await first
})

test('dreamerReplyText names a truncated reply instead of reporting no text', () => {
  const text = [{ type: 'text', text: '{"actions":[]}' }]
  const thinking = [{ type: 'reasoning', text: 'long thought' }]
  assert.equal(dreamerReplyText({ kind: 'stop' }, text), '{"actions":[]}')
  assert.throws(() => dreamerReplyText({ kind: 'max-tokens' }, thinking), error => error.code === 'truncated' && /before any text/.test(error.message))
  assert.throws(() => dreamerReplyText({ kind: 'max-tokens' }, text), /truncated at the token cap$/)
  assert.throws(() => dreamerReplyText({ kind: 'error', failure: { message: 'upstream 502' } }, []), /error: upstream 502/)
  assert.throws(() => dreamerReplyText({ kind: 'stop' }, thinking), /produced no text/)
})
