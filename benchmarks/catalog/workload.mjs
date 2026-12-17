import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { encode } from '../../packages/toon/dist/index.js'
import { workloads } from '../accuracy/projections.mjs'
import { hash, prepare } from './engine.mjs'
import { intents } from './intents.mjs'

// Answer keys are computed in JS independently of the generated filters.
function example(intent, original, n, format, renamed) {
  const { group, id } = intent
  const data = structuredClone(original)
  const params = {
    employee: 'emp-' + String(n ? n + 1 : id === 'name' ? 8 : 16).padStart(3, '0'),
    department: n ? ['Engineering', 'Sales', 'Operations'][n % 3] : id === 'experience' ? 'Sales' : 'Engineering',
    minimum: 90000 + 1500 * n, years: n ? 2 + n : 10,
    job: ['J7', 'J2', 'J4', 'J9', 'J3'][n % 5], minutes: 15 + n,
    team: n % 2 ? 'Mint' : 'Plum', sequence: n ? 1 + n % 7 : 5,
  }
  let answers
  if (group === 'employees') {
    const list = data.employees.slice(0, 24 - n)
    if (n % 2) list.reverse()
    for (const row of list) row.salary += n * 735
    data.employees = n % 2 ? list.map(({ salary, ...row }) => ({ salary, ...row })) : list
    const who = list.find(e => e.id === params.employee)
    answers = {
      count: list.length, name: who.name, salary: who.salary,
      department: list.filter(e => e.department === params.department).length,
      active: list.filter(e => e.active).length,
      average: Math.round(list.reduce((s, e) => s + e.salary, 0) * 100 / list.length) / 100,
      earners: list.filter(e => e.active && e.salary >= params.minimum).length,
      experience: list.filter(e => e.department === params.department && e.yearsExperience > params.years).length,
      fields: Object.keys(data.employees[0]),
    }
  }
  if (group === 'tools') {
    if (!n && id === 'join') params.job = 'J2'
    if (n % 2) data.jobs.reverse()
    const unit = renamed ? 'durationMinutes' : 'minutes'
    for (const j of data.jobs) {
      const duration = j.minutes + n
      delete j.minutes
      j[unit] = duration
    }
    const who = data.jobs.find(j => j.id === params.job)
    const team = j => data.teams.find(t => t.id === j.team).name
    const open = data.jobs.filter(j => j.state === 'open')
    answers = {
      lookup: who.state, join: team(who),
      filter: open.filter(j => j[unit] > params.minutes).map(j => j.id),
      sum: open.filter(j => team(j) === params.team).reduce((s, j) => s + j[unit], 0),
    }
  }
  if (group === 'arguments') {
    const s = data.selection
    s.ticket = String(7 + n).padStart(3, '0')
    s.options.dryRun = n % 2 === 0
    s.options.limit += n
    answers = { selection: s, projection: { ticket: s.ticket, dryRun: s.options.dryRun } }
  }
  if (group === 'history') {
    params.job = ['J4', 'J9', 'J2'][n % 3]
    const ev = data.events
    if (n) ev.push({ seq: 9, event: n % 2 ? 'paused' : 'finished', id: params.job })
    answers = {
      resume: ev.filter(e => e.seq > params.sequence).map(e => e.event),
      last: ev.filter(e => e.id === params.job).at(-1).event,
    }
  }
  const question = (n % 2 ? intent.pt : intent.template).replace(/\$(\w+)/g, (_, k) => params[k])
  const wire = format === 'json' ? JSON.stringify(data) : encode(data, { profile: 'canonical' })
  return { format, wire, question, expected: answers[id] }
}

export async function buildPlan() {
  const source = await workloads()
  const rows = [], fixtures = {}
  for (let round = 0; round < 5; round++) {
    for (const [i, intent] of intents.entries()) {
      const { group, id } = intent
      const renamed = round >= 3
      if (renamed && group !== 'tools') continue
      const original = JSON.parse(source.find(t => t.group === group).documents.json)
      const input = example(intent, original, round, (round + i) % 2 ? 'toon' : 'json', renamed)
      const request = prepare(input)
      assert.equal(request.id, id)
      const key = hash(request.prompt)
      fixtures[key] ??= [example(intent, original, 6, 'json', renamed), example(intent, original, 7, 'toon', renamed)]
      for (const test of fixtures[key]) assert.equal(prepare(test).prompt, request.prompt)
      rows.push({ round, key, ...input })
    }
  }
  assert.equal(rows.length, 59)
  assert.equal(Object.keys(fixtures).length, 21)
  return { digest: hash({ rows, fixtures }), rows, fixtures }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const plan = await buildPlan()
  writeFileSync(process.argv[2], JSON.stringify(plan, null, 2) + '\n', { flag: 'wx' })
  console.log('requests=%d contracts=%d', plan.rows.length, Object.keys(plan.fixtures).length)
}
