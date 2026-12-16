// Price the measured usage at caller-supplied rates. No inference or network.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { arms } from './projections.mjs'
import { grade } from './pairs.mjs'
import { sha, validatePlan } from './prepare-projections.mjs'

export function apiCost(row, rates) {
  for (const key of ['input', 'output', 'cached', 'write', 'reasoning', 'ms']) {
    assert.ok(Number.isSafeInteger(row[key]) && row[key] >= 0, 'Bad usage: ' + key)
  }
  assert.ok(row.input >= row.cached + row.write && row.output >= row.reasoning)
  for (const key of ['input', 'output', 'cached', ...(row.write ? ['write'] : [])]) {
    assert.ok(Number.isFinite(rates[key]) && rates[key] >= 0, 'Missing rate for ' + key)
  }
  // Both totals are inclusive. Reasoning is already part of output.
  return ((row.input - row.cached - row.write) * rates.input
    + row.cached * rates.cached + row.write * (rates.write ?? 0)
    + row.output * rates.output) / 1e6
}

export async function audit(plan, header, log, rates) {
  const { rows, meta } = plan
  const tasks = await validatePlan(rows)
  assert.equal(meta.hash, sha(JSON.stringify(rows)))
  assert.equal(header.plan, meta.hash)
  assert.equal(header.revision, meta.revision)
  assert.equal(header.type, 'run')
  assert.equal(header.id, rates.model)
  assert.ok(Number.isInteger(header.budget) && header.budget > 0)
  let cursor = 0
  const trials = new Map()
  for (const pass of [0, 1]) {
    for (const attempt of [0, 1]) {
      for (const [index, job] of rows.entries()) {
        if (job.pass !== pass || (attempt && trials.get(index).correct)) continue
        const row = log[cursor++]
        assert.ok(row, 'Missing observation for ' + job.id + ' ' + job.arm)
        assert.deepEqual([row.index, row.pass, row.arm, row.id, row.attempt],
          [index, pass, job.arm, job.id, attempt])
        assert.equal(row.promptHash, sha(job.prompts[attempt]))
        const task = tasks.find(t => t.id === job.id)
        const result = grade(task, job.arm.split('-')[1], row.raw)
        assert.deepEqual(result, { correct: row.correct, valid: row.valid })
        if (!attempt) trials.set(index, {
          id: job.id, group: job.group, arm: job.arm, pass, projectionMs: job.projectionMs,
          initial: row.correct, validFirst: row.valid, firstInput: row.input, calls: 0,
          input: 0, output: 0, reasoning: 0, cached: 0, write: 0, ms: 0, apiUSD: 0, reportedUSD: 0,
        })
        const trial = trials.get(index)
        trial.calls++
        trial.correct = row.correct
        trial.apiUSD += apiCost(row, rates)
        trial.reportedUSD = row.reportedUSD == null || trial.reportedUSD == null
          ? null : trial.reportedUSD + row.reportedUSD
        for (const field of ['input', 'output', 'reasoning', 'cached', 'write', 'ms']) trial[field] += row[field]
      }
    }
  }
  assert.equal(log.length, cursor, 'Unexpected extra observations')
  return [...trials.values()]
}

const sum = (trials, field) => trials.reduce((n, t) => n + Number(t[field]), 0)
const per = (n, count) => count ? n / count : null

export function aggregate(trials) {
  const correct = sum(trials, 'correct')
  const cost = sum(trials, 'apiUSD')
  const times = trials.map(t => t.ms + t.projectionMs).sort((a, b) => a - b)
  const fields = ['initial', 'validFirst', 'calls', 'input', 'firstInput', 'cached', 'write', 'output', 'reasoning', 'projectionMs']
  return {
    tasks: trials.length, correct,
    ...Object.fromEntries(fields.map(field => [field, sum(trials, field)])),
    apiUSD: cost, apiPerCorrect: per(cost, correct),
    reportedUSD: trials.every(t => t.reportedUSD != null) ? sum(trials, 'reportedUSD') : null,
    p95Ms: times[Math.ceil(0.95 * times.length) - 1],
  }
}

const byArm = trials => Object.fromEntries(arms.map(arm => [arm, aggregate(trials.filter(t => t.arm === arm))]))
const difference = (a, b) => a && b !== null ? 1 - b / a : null

// Sample task IDs, preserving both passes and all conditions together.
// The interval describes this task mix, not an independent production sample.
export function pairedComparison(trials, baseline, alternative) {
  const left = trials.filter(t => t.arm === baseline)
  const right = trials.filter(t => t.arm === alternative)
  assert.deepEqual(left.map(t => [t.id, t.pass]), right.map(t => [t.id, t.pass]))
  const a = aggregate(left)
  const b = aggregate(right)
  const paired = [...new Set(left.map(t => t.id))].map(id => {
    const pick = arr => arr.filter(t => t.id === id)
    const l = pick(left)
    const r = pick(right)
    return [sum(l, 'apiUSD'), sum(l, 'correct'), sum(r, 'apiUSD'), sum(r, 'correct')]
  })
  let seed = 218
  const samples = []
  for (let i = 0; i < 5000; i++) {
    let la = 0, lc = 0, ra = 0, rc = 0
    for (let j = 0; j < paired.length; j++) {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      const pair = paired[Math.floor(seed / 2 ** 32 * paired.length)]
      la += pair[0]
      lc += pair[1]
      ra += pair[2]
      rc += pair[3]
    }
    if (lc && rc && la) samples.push(1 - (ra / rc) / (la / lc))
  }
  samples.sort((x, y) => x - y)
  const saving = a.apiPerCorrect != null && b.apiPerCorrect != null ? a.apiPerCorrect - b.apiPerCorrect : null
  const extraHours = b.correct && a.correct ? (b.projectionMs / b.correct - a.projectionMs / a.correct) / 3600000 : 0
  return {
    baseline, alternative, distinctTasks: paired.length,
    leftOnly: left.filter((t, i) => t.correct && !right[i].correct).length,
    rightOnly: right.filter((t, i) => t.correct && !left[i].correct).length,
    inputSaving: difference(a.input, b.input),
    perCorrectSaving: difference(a.apiPerCorrect, b.apiPerCorrect),
    interval95: samples.length ? [samples[Math.floor(samples.length * 0.025)], samples[Math.floor(samples.length * 0.975)]] : null,
    breakEvenUSDPerHour: extraHours > 0 && saving > 0 ? saving / extraHours : null,
  }
}

export async function summarize(plan, [header, ...log], rates) {
  const trials = await audit(plan, header, log, rates)
  return {
    header, rates, totals: aggregate(trials), arms: byArm(trials),
    passes: [0, 1].map(pass => byArm(trials.filter(t => t.pass === pass))),
    groups: Object.fromEntries([...new Set(trials.map(t => t.group))]
      .map(group => [group, byArm(trials.filter(t => t.group === group))])),
    comparisons: [['raw-json', 'tq-json'], ['raw-toon', 'tq-toon'],
      ['raw-json', 'raw-toon'], ['tq-json', 'tq-toon'], ['raw-json', 'tq-toon']]
      .map(([a, b]) => pairedComparison(trials, a, b)),
    trials,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [planFile, rateFile, ...logs] = process.argv.slice(2)
  assert.ok(logs.length, 'Pass a plan, a rate table and one or more JSONL logs')
  const read = file => readFileSync(file, 'utf8')
  const plan = JSON.parse(read(planFile))
  const rates = JSON.parse(read(rateFile))
  const results = []
  for (const file of logs) {
    const log = read(file).trim().split(/\r?\n/).map(line => JSON.parse(line))
    const price = rates.find(r => r.model === log[0].id)
    assert.ok(price, 'No rates for ' + log[0].id)
    results.push(await summarize(plan, log, price))
  }
  console.log(JSON.stringify(results, null, 2))
}
