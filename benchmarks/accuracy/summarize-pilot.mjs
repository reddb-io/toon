// Re-evaluate the log against the questions before reporting any scores.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { grade, pairedTasks, pairSchedule, promptFor } from './pairs.mjs'

function score(rows, rates) {
  const final = [...new Map(rows.map(row => [row.id, row])).values()]
  const first = rows.filter(row => !row.round)
  const input = rows.reduce((n, row) => n + row.input, 0)
  const output = rows.reduce((n, row) => n + row.output, 0)
  const correct = final.filter(row => row.correct).length
  const times = first.map(r => rows.filter(a => a.id === r.id).reduce((n, a) => n + a.ms, 0)).sort((a, b) => a - b)
  const cost = rates ? (rates.input * input + rates.output * output) / 1e6 : null
  return {
    tasks: first.length, calls: rows.length, validFirst: first.filter(row => row.valid).length,
    correctFirst: first.filter(row => row.correct).length, correct,
    initialInput: first.reduce((n, row) => n + row.input, 0),
    initialOutput: first.reduce((n, row) => n + row.output, 0),
    input, output, p95Ms: times[Math.ceil(times.length * 0.95) - 1],
    tokensPerCorrect: correct ? (input + output) / correct : null,
    cost, costPerCorrect: correct && rates ? cost / correct : null,
  }
}

// Exact two-sided paired sign test over discordant outcomes.
function paired(rows) {
  const byId = format => new Map(rows.filter(r => r.format === format).map(r => [r.id, r.correct]))
  const json = byId('json')
  const toon = byId('toon')
  let jsonOnly = 0
  let toonOnly = 0
  for (const [id, ok] of json) {
    if (ok && !toon.get(id)) jsonOnly++
    if (!ok && toon.get(id)) toonOnly++
  }
  const n = jsonOnly + toonOnly
  let term = 1
  let sum = 1
  for (let i = 1; i <= Math.min(jsonOnly, toonOnly); i++) {
    term *= (n + 1 - i) / i
    sum += term
  }
  return { jsonOnly, toonOnly, p: Math.min(1, 2 * sum / 2 ** n) }
}

export async function summarize(meta, rows, rates = null) {
  assert.equal(meta.type, 'run')
  if (rates) assert.ok([rates.input, rates.output].every(v => Number.isFinite(v) && v >= 0))
  const tasks = await pairedTasks(meta.options.seed)
  assert.equal(meta.tasks, tasks.length)
  const plan = pairSchedule(tasks)
  const count = plan.length
  assert.equal(meta.attempts, 2)
  for (let i = 0; i < plan.length; i++) {
    const { task, format } = plan[i]
    const row = rows[i]
    assert.ok(row, 'Incomplete run at ' + task.id)
    assert.deepEqual([row.id, row.group, row.round, row.format], [task.id, task.group, Number(i >= count), format])
    assert.equal(row.budget, task.promptBudget ?? 96)
    const hash = createHash('sha256').update(promptFor(task, format, i >= count)).digest('hex')
    assert.equal(row.promptHash, hash)
    assert.ok([row.input, row.output, row.ms].every(v => Number.isInteger(v) && v >= 0))
    const result = grade(task, format, row.raw)
    assert.deepEqual({ correct: row.correct, valid: row.valid }, result)
    if (!result.correct && i < count) plan.push({ task, format })
  }
  assert.equal(rows.length, plan.length)
  function report(subset) {
    return {
      json: score(subset.filter(r => r.format === 'json'), rates),
      toon: score(subset.filter(r => r.format === 'toon'), rates),
      first: paired(subset.filter(r => !r.round)), final: paired(subset),
    }
  }
  const groups = [...new Set(rows.map(row => row.group))]
  return {
    run: meta, ratesPerMillion: rates,
    reading: report(rows.filter(r => !['corrupted', 'generation'].includes(r.group))),
    groups: Object.fromEntries(groups.map(group => [group, report(rows.filter(r => r.group === group))])),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [file, input, output] = process.argv.slice(2)
  const [meta, ...rows] = readFileSync(file, 'utf8').trim().split(/\r?\n/).map(line => JSON.parse(line))
  const rates = input === undefined ? null : { input: Number(input), output: Number(output) }
  console.log(JSON.stringify(await summarize(meta, rows, rates), null, 2))
}
