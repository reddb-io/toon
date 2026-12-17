// Paired replay, one inference trace per request. A hit never calls the provider.
// The fresh arm pays all calls, including failed admissions and second attempts.
import assert from 'node:assert/strict'
import { isDeepStrictEqual as equal } from 'node:util'
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { apiCost } from '../accuracy/score-projections.mjs'
import { binary, hash, prepare, retry, run, validate } from './engine.mjs'
import { describeBindings } from './bindings.mjs'
import { QueryCatalog } from './catalog.mjs'
import { buildPlan } from './workload.mjs'
import { summarize, compare, pairedRange } from './metrics.mjs'

const [dir, output, flag] = process.argv.slice(2)
if (!dir || !output) throw new Error('Pass the input directory and a new output path')
const read = name => JSON.parse(readFileSync(join(dir, name), 'utf8'))
const plan = read('plano.json')
assert.deepEqual(plan, await buildPlan())
const rates = read('tarifas.json')
const exe = binary(process.cwd())
const engineSource = readFileSync(new URL('engine.mjs', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const tmp = mkdtempSync(join(tmpdir(), 'tq-replay-'))
const deadline = Date.now() + 1200000

async function records(rate, variant, suffix, indices) {
  const path = join(dir, rate.model + suffix + '.jsonl')
  for (;;) {
    const file = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (file.endsWith('\n')) {
      const [header, ...all] = file.trim().split(/\r?\n/).map(s => JSON.parse(s))
      // The initial study snapshot contained one additional trailing newline.
      assert.ok([hash(engineSource), hash(engineSource + '\n')].includes(header.engine))
      assert.deepEqual(header, { type: 'run', id: rate.model, variant, plan: plan.digest, engine: header.engine, budget: 2048, limit: 1 })
      const last = all.at(-1)
      if (last?.index === indices.at(-1) && (last.check.ok || last.attempt === 1)) {
        let cursor = 0
        const logs = new Map()
        for (const index of indices) {
          const request = prepare(plan.rows[index])
          const initial = suffix ? describeBindings(request) : request.prompt
          const attempts = []
          let text = initial
          for (const attempt of [0, 1]) {
            const r = all[cursor++]
            assert.ok(r)
            assert.deepEqual([r.index, r.id, r.attempt, r.promptHash], [index, request.id, attempt, hash(text)])
            assert.ok(Number.isFinite(r.check.ms) && r.check.ms >= 0)
            assert.ok([1, 2].includes(r.check.checks) && (!r.check.ok || r.check.checks === 2))
            attempts.push({ ...r, usd: apiCost(r, rate) })
            if (r.check.ok) break
            text = retry(initial, r.filter, r.check.reason)
          }
          logs.set(index, attempts)
        }
        assert.equal(cursor, all.length)
        return logs
      }
    }
    if (flag !== '--follow' || Date.now() > deadline) throw new Error('Incomplete trace: ' + path)
    await sleep(3000)
  }
}

function measured(result, calls, expected, localMs) {
  const total = k => calls.reduce((n, c) => n + c[k], 0)
  return {
    ok: result.ok, value: result.value, reason: result.reason,
    correct: result.ok && equal(result.value, expected), hit: result.hit ?? false,
    invalidated: result.invalidated ?? 0, calls: calls.length, retries: Math.max(0, calls.length - 1),
    checks: calls.reduce((n, c) => n + c.check.checks, 0), input: total('input'), output: total('output'),
    reasoning: total('reasoning'), cached: total('cached'), write: total('write'),
    apiUSD: total('usd'), retryUSD: calls[1]?.usd ?? 0,
    rejectedUSD: calls.reduce((n, c) => n + (c.check.ok ? 0 : c.usd), 0),
    modelMs: total('ms'), localMs,
  }
}

// Time admissions again in the same local runtime for both strategies.
// On a miss, both arms share the checks and the live execution.
function fresh(row, calls) {
  const start = performance.now()
  const t = prepare(row)
  for (const { filter, check } of calls) {
    const verified = validate(exe, t, filter, plan.fixtures[row.key])
    assert.deepEqual([verified.ok, verified.checks, verified.reason], [check.ok, check.checks, check.reason])
  }
  const final = calls.at(-1)
  const result = final.check.ok ? run(exe, t, final.filter) : { ok: false, reason: 'Contract checks failed' }
  const elapsed = performance.now() - start
  return measured(result, calls, row.expected, elapsed)
}

async function score(rate) {
  const variant = rate.model === 'gpt-5.6-sol' ? 'high' : 'xhigh'
  const indices = plan.rows.map((_, i) => i)
  const changed = indices.filter(i => {
    const t = prepare(plan.rows[i])
    return t.prompt !== describeBindings(t)
  })
  const [original, improved] = await Promise.all([
    records(rate, variant, '', indices), records(rate, variant, '-bindings', changed),
  ])
  const file = join(tmp, rate.model + '.json')
  const open = () => new QueryCatalog({ file, fixtures: plan.fixtures, exe })
  let catalog = open()
  const pairs = []
  for (const [index, row] of plan.rows.entries()) {
    if (index === 34) catalog = open() // Restore between the second and third pass.
    const t = prepare(row)
    const calls = improved.get(index) ?? original.get(index)
    const start = performance.now()
    const result = await catalog.execute(row, (prompt, attempt) => {
      const r = calls[attempt]
      assert.equal(hash(prompt), r.promptHash)
      return r.filter
    })
    const elapsed = performance.now() - start
    const used = result.hit ? [] : calls
    assert.equal(result.attempts.length, used.length)
    result.attempts.forEach(({ check }, i) => {
      const logged = used[i].check
      assert.deepEqual([check.ok, check.checks, check.reason], [logged.ok, logged.checks, logged.reason])
    })
    const cached = measured(result, used, row.expected, elapsed)
    const generated = result.hit ? fresh(row, calls) : { ...cached, invalidated: 0 }
    const previous = improved.has(index) ? fresh(row, original.get(index)) : generated
    pairs.push({
      index, group: t.group, id: t.id, round: row.round, key: row.key, format: t.format, args: t.args,
      revised: improved.has(index), size: catalog.size, generated, catalog: cached, previous,
    })
    if ((index + 1) % 10 === 0) console.log(rate.model, index + 1)
  }
  const breakdown = key => Object.fromEntries([...new Set(pairs.map(p => p[key]))]
    .map(value => [value, compare(pairs.filter(p => p[key] === value))]))
  const paid = pairs.map(p => p.previous).concat(pairs.filter(p => p.revised).map(p => p.generated))
  return {
    model: rate.model, variant, rate, totals: compare(pairs), range95: pairedRange(pairs),
    previous: summarize(pairs.map(p => p.previous)), paid: summarize(paid),
    rounds: breakdown('round'), groups: breakdown('group'), pairs,
  }
}
// A synchronous tq process for a second model must not inflate the first
// model's elapsed time while its generator yields to the event loop.
const results = []
for (const rate of rates) results.push(await score(rate))
writeFileSync(output, JSON.stringify({ plan: plan.digest, results }, null, 2) + '\n', { flag: 'wx' })
