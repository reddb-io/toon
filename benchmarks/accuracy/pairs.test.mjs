import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { encode } from '../../packages/toon/dist/index.js'
import { grade, pairedTasks, pairSchedule, promptFor } from './pairs.mjs'
import { summarize } from './summarize-pilot.mjs'

const tasks = await pairedTasks()
const plan = pairSchedule(tasks)

test('the paired pilot alternates formats and retains the original structural controls', () => {
  assert.equal(plan.length, 46)
  assert.deepEqual(plan.slice(0, 4).map(row => row.format), ['json', 'toon', 'toon', 'json'])
  assert.equal(tasks.filter(t => t.group === 'corrupted').length, 3)
  for (const task of tasks.filter(t => t.documents)) {
    assert.equal(promptFor(task, 'json').split('\nData:')[0], promptFor(task, 'toon').split('\nData:')[0])
    assert.ok(!promptFor(task, 'toon').includes('toon-typescript'))
    assert.ok(!promptFor(task, 'toon', true).includes('Correct answer:'))
  }
})

test('typed arguments, chronology, precision and independent generation formats', () => {
  const task = id => tasks.find(t => t.id === id)
  assert.deepEqual(grade(task('projection'), 'toon', '{"ticket":7,"dryRun":true}'), { valid: false, correct: false })
  assert.deepEqual(grade(task('projection'), 'json', '{"ticket":"007","dryRun":false}'), { valid: true, correct: false })
  assert.equal(grade(task('resume'), 'json', '["done","started","read"]').correct, false)
  assert.equal(grade(task('employees-average-salary'), 'json', '97036.50').correct, true)
  assert.equal(grade(task('employees-count'), 'json', '24 or 25').correct, false)
  assert.equal(grade(task('structural-truncated-validity'), 'toon', 'NO').correct, true)
  for (const task of tasks.filter(t => t.group === 'generation')) {
    assert.equal(grade(task, 'toon', encode(task.expected, { profile: 'canonical' })).correct, true)
  }
})

test('retries count towards cost and latency, and incomplete or altered logs are rejected', async () => {
  const meta = { type: 'run', attempts: 2, tasks: tasks.length, options: { seed: 218 } }
  function entry({ task, format }, i) {
    const round = Number(i >= plan.length)
    const raw = i === 0 ? 'incorrect'
      : task.group === 'generation' && format === 'toon' ? encode(task.expected)
      : typeof task.expected === 'string' ? task.expected : JSON.stringify(task.expected)
    const promptHash = createHash('sha256').update(promptFor(task, format, !!round)).digest('hex')
    return { id: task.id, group: task.group, format, round, budget: task.promptBudget ?? 96,
      raw, input: 20, output: 5, ms: 8, promptHash, ...grade(task, format, raw) }
  }
  const rows = [...plan, plan[0]].map(entry)
  const { reading } = await summarize(meta, rows, { input: 1, output: 2 })
  assert.equal(reading.json.correctFirst, 17)
  assert.equal(reading.json.correct, 18)
  assert.equal(reading.json.input, 19 * 20)
  assert.equal(reading.json.costPerCorrect, 19 * 30 / 1e6 / 18)
  assert.equal(reading.json.p95Ms, 16)
  assert.equal(reading.first.toonOnly, 1)
  assert.equal(reading.final.toonOnly, 0)
  assert.equal((await summarize(meta, rows)).reading.json.cost, null)
  await assert.rejects(summarize(meta, rows.slice(0, -1)))
  await assert.rejects(summarize(meta, [...rows, rows[0]]))
  rows[0].correct = true
  await assert.rejects(summarize(meta, rows))
})
