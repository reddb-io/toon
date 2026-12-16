// All filters are fixed before inference. Project row/column subsets, never
// generate a filter from the answer or add a computed answer to the prompt.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { decode } from '../../packages/toon/dist/index.js'
import { pairedTasks } from './pairs.mjs'

const binary = resolve('target/release/tq' + (process.platform === 'win32' ? '.exe' : ''))
export const arms = ['raw-json', 'raw-toon', 'tq-json', 'tq-toon']

// The second query is only an offline check that each projection retains
// enough information. It is never in the model request or timed as part of it.
export const queries = {
  'employees-count': ['{employees: [.employees[] | {id:.id}]}', '.employees | length'],
  'employees-name-008': [
    '{employees: [.employees[] | select(.id == "emp-008") | {id:.id, name:.name}]}',
    '.employees[] | select(.id == "emp-008") | .name',
  ],
  'employees-salary-016': [
    '{employees: [.employees[] | select(.id == "emp-016") | {id:.id, salary:.salary}]}',
    '.employees[] | select(.id == "emp-016") | .salary',
  ],
  'employees-engineering-count': [
    '{employees: [.employees[] | {department:.department}]}',
    '[.employees[] | select(.department == "Engineering")] | length',
  ],
  'employees-active-count': [
    '{employees: [.employees[] | {active:.active}]}',
    '[.employees[] | select(.active)] | length',
  ],
  'employees-average-salary': [
    '{employees: [.employees[] | {salary:.salary}]}',
    '[.employees[].salary] | (((add / length) * 100 | round) / 100)',
  ],
  'employees-active-high-earners': [
    '{employees: [.employees[] | {active:.active, salary:.salary}]}',
    '[.employees[] | select(.active and .salary >= 90000)] | length',
  ],
  'employees-sales-experienced': [
    '{employees: [.employees[] | {department:.department, yearsExperience:.yearsExperience}]}',
    '[.employees[] | select(.department == "Sales" and .yearsExperience > 10)] | length',
  ],
  'employees-fields': ['{employees:[.employees[0]]}', '.employees[0] | keys_unsorted'],
  lookup: [
    '{jobs:[.jobs[] | select(.id == "J7") | {id:.id, state:.state}]}',
    '.jobs[] | select(.id == "J7") | .state',
  ],
  filter: [
    '{jobs:[.jobs[] | {id:.id, state:.state, minutes:.minutes}]}',
    '[.jobs[] | select(.state == "open" and .minutes > 15) | .id]',
  ],
  join: [
    '{teams:.teams, jobs:[.jobs[] | select(.id == "J2") | {id:.id, team:.team}]}',
    '(.jobs[] | select(.id == "J2") | .team) as $team | .teams[] | select(.id == $team) | .name',
  ],
  'join-sum': [
    '{teams:.teams, jobs:[.jobs[] | {team:.team, state:.state, minutes:.minutes}]}',
    '(.teams[] | select(.name == "Plum") | .id) as $team | [.jobs[] | select(.team == $team and .state == "open") | .minutes] | add',
  ],
  arguments: ['{selection:.selection}', '.selection'],
  projection: [
    '{selection:{ticket:.selection.ticket, options:{dryRun:.selection.options.dryRun}}}',
    '.selection | {ticket:.ticket, dryRun:.options.dryRun}',
  ],
  resume: [
    '{events:[.events[] | select(.seq > 5) | {seq:.seq, event:.event}]}',
    '[.events[] | select(.seq > 5) | .event]',
  ],
  'last-event': [
    '{events:[.events[] | select(.id == "J4")]}',
    '[.events[] | select(.id == "J4") | .event] | .[-1]',
  ],
}

export function tq(input, filter, from, to) {
  const args = ['--profile', 'canonical', '-p', from, '-o', to, ...(to === 'json' ? ['-c'] : []), filter]
  const start = performance.now()
  const output = execFileSync(binary, args, { input, encoding: 'utf8', windowsHide: true, timeout: 30000 })
  const ms = performance.now() - start
  return { wire: output.replaceAll('\r\n', '\n').replace(/\n$/, ''), ms }
}

export async function workloads() {
  const tasks = (await pairedTasks()).filter(t => Object.hasOwn(queries, t.id))
  assert.deepEqual(tasks.map(t => t.id).sort(), Object.keys(queries).sort())
  return tasks
}

export function project(task, arm) {
  assert.ok(arms.includes(arm))
  const [mode, format] = arm.split('-')
  const raw = task.documents[format]
  const { wire, ms } = mode === 'raw' ? { wire: raw, ms: 0 } : tq(raw, queries[task.id][0], format, format)
  return { format, task: { ...task, documents: { [format]: wire } }, wire, ms }
}

export async function verifyProjections() {
  const rows = []
  for (const task of await workloads()) {
    const seen = {}
    for (const arm of arms) {
      const { wire, format, ms } = project(task, arm)
      const value = format === 'json' ? JSON.parse(wire) : decode(wire, { profile: 'canonical', strict: true })
      const mode = arm.split('-')[0]
      if (format === 'json') seen[mode] = value
      else assert.deepEqual(value, seen[mode], task.id + ' ' + mode)
      const result = tq(wire, queries[task.id][1], format, 'json')
      assert.deepEqual(JSON.parse(result.wire), task.expected, task.id + ' ' + arm)
      rows.push({ id: task.id, arm, bytes: Buffer.byteLength(wire), projectionMs: ms, queryMs: result.ms })
    }
  }
  return rows
}

// Counterbalance all four arms. Repeat the same questions in the opposite
// order to expose sequence effects without treating repeats as new tasks.
export function schedule(tasks, pass) {
  const order = pass % 2 ? [...tasks].reverse() : tasks
  return order.flatMap(task => {
    const n = tasks.indexOf(task) % arms.length
    const rotation = arms.slice(n).concat(arms.slice(0, n))
    return (pass % 2 ? rotation.reverse() : rotation).map(arm => ({ task, arm, pass }))
  })
}
