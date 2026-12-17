import assert from 'node:assert/strict'
import test from 'node:test'
import { grade, pairedTasks, promptFor } from './pairs.mjs'
import { arms, schedule, workloads } from './projections.mjs'
import { sha, validatePlan } from './prepare-projections.mjs'
import { aggregate, apiCost, audit, pairedComparison } from './score-projections.mjs'

const rates = { model: 'fake', input: 5, output: 30, cached: 0.5 }
const tasks = await workloads()

test('projection pilot balances the four arms, reverses the order and excludes controls', async () => {
  assert.equal(tasks.length, 17)
  assert.equal((await pairedTasks()).length, 23)
  const ids = items => items.map(r => [r.task.id, r.arm])
  const first = schedule(tasks, 0)
  assert.equal(first.length, 68)
  assert.deepEqual(ids(first).reverse(), ids(schedule(tasks, 1)))
  for (const arm of arms) assert.equal(first.filter(row => row.arm === arm).length, 17)
  assert.ok(tasks.every(t => !['generation', 'control', 'corrupted'].includes(t.group)))
})

test('charge inclusive usage only once and require valid cache prices', () => {
  const usage = { input: 100, output: 16, reasoning: 12, cached: 20, write: 0, ms: 1 }
  assert.equal(apiCost(usage, rates), (80 * 5 + 20 * 0.5 + 16 * 30) / 1e6)
  assert.throws(() => apiCost({ ...usage, reasoning: 17 }, rates))
  assert.throws(() => apiCost({ ...usage, cached: 101 }, rates))
  assert.throws(() => apiCost({ ...usage, write: 10 }, rates))
  assert.throws(() => apiCost({ ...usage, output: NaN }, rates))
  assert.throws(() => apiCost(usage, { ...rates, output: -1 }))
})

test('replay checks order, correctness and retries and charges tq only once', async () => {
  const rows = [0, 1].flatMap(pass => schedule(tasks, pass)).map(({ task, arm, pass }) => {
    const [mode, format] = arm.split('-')
    const prompts = [false, true].map(retry => promptFor(task, format, retry))
    return {
      arm, pass, id: task.id, group: task.group, prompts, projectionMs: mode === 'tq' ? 2 : 0,
      bytes: Buffer.byteLength(task.documents[format]),
    }
  })
  const meta = { revision: 'test', hash: sha(JSON.stringify(rows)) }
  const header = { type: 'run', id: 'fake', budget: 128, plan: meta.hash, revision: 'test' }
  const log = []
  for (const pass of [0, 1]) {
    for (const attempt of [0, 1]) {
      for (const [index, { arm, id, pass: p, prompts }] of rows.entries()) {
        if (pass !== p || (attempt && index !== 2)) continue
        const task = tasks.find(t => t.id === id)
        const raw = !attempt && index === 2 ? 'wrong'
          : typeof task.expected === 'string' ? task.expected : JSON.stringify(task.expected)
        log.push({
          pass, index, attempt, arm, id, raw, input: 10, output: 2, reasoning: 1, cached: 0, write: 0,
          reportedUSD: null, ms: 6, promptHash: sha(prompts[attempt]), ...grade(task, arm.split('-')[1], raw),
        })
      }
    }
  }
  const replay = data => audit({ meta, rows }, header, data, rates)
  const result = await replay(log)
  const stats = aggregate(result.filter(row => row.arm === 'tq-json'))
  assert.equal(stats.tasks, 34)
  assert.equal(stats.calls, 35)
  assert.equal(stats.initial, 33)
  assert.equal(stats.correct, 34)
  assert.equal(stats.projectionMs, 68)
  assert.equal(stats.reportedUSD, null)
  assert.ok(Math.abs(stats.apiPerCorrect - 35 * 110 / 1e6 / 34) < 1e-12)
  const comparison = pairedComparison(result, 'raw-json', 'tq-json')
  assert.equal(comparison.distinctTasks, 17)
  assert.ok(comparison.perCorrectSaving < 0)
  assert.equal(aggregate([{ ...result[0], correct: false }]).apiPerCorrect, null)
  await assert.rejects(replay(log.slice(1)))
  await assert.rejects(replay([...log, log[0]]))
  await assert.rejects(replay([{ ...log[0], correct: false }, ...log.slice(1)]))
  await assert.rejects(replay([{ ...log[0], promptHash: 'edited' }, ...log.slice(1)]))
  await assert.rejects(validatePlan(rows.slice(1)))
})
