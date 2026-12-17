import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { schedule, workloads, project, verifyProjections } from './projections.mjs'
import { promptFor } from './pairs.mjs'

export const sha = text => createHash('sha256').update(text).digest('hex')

export async function prepare() {
  const tasks = await workloads()
  const rows = []
  for (const pass of [0, 1]) {
    for (const { task, arm } of schedule(tasks, pass)) {
      const { task: projected, format, wire, ms } = project(task, arm)
      const prompts = [false, true].map(retry => promptFor(projected, format, retry))
      rows.push({
        id: task.id, arm, pass, group: task.group, prompts,
        bytes: Buffer.byteLength(wire), projectionMs: ms,
      })
    }
  }
  return rows
}

export async function validatePlan(rows) {
  const tasks = await workloads()
  const plan = [0, 1].flatMap(pass => schedule(tasks, pass))
  assert.equal(rows.length, plan.length)
  const wires = new Map()
  for (const [index, { task, arm, pass }] of plan.entries()) {
    const row = rows[index]
    assert.deepEqual([row.id, row.arm, row.pass, row.group], [task.id, arm, pass, task.group])
    assert.ok(Number.isFinite(row.projectionMs) && row.projectionMs >= 0)
    if (arm.startsWith('raw-')) {
      assert.equal(row.projectionMs, 0)
      assert.equal(row.prompts[0], promptFor(task, arm.slice(4)))
    }
    assert.equal(row.prompts.length, 2)
    const marker = '\nData:\n'
    const wire = row.prompts[0].slice(row.prompts[0].indexOf(marker) + marker.length)
    const input = { ...task, documents: { json: wire } }
    assert.equal(Buffer.byteLength(wire), row.bytes)
    assert.deepEqual(row.prompts, [promptFor(input, 'json'), promptFor(input, 'json', true)])
    const key = task.id + '/' + arm
    if (pass === 0) wires.set(key, row.prompts[0])
    else assert.equal(row.prompts[0], wires.get(key))
  }
  return tasks
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2]
  if (!file) throw Error('Pass a new JSON file path to hold the paired projection plan.')
  const checks = await verifyProjections()
  const rows = await prepare()
  await validatePlan(rows)
  const sources = ['suite.mjs', 'pairs.mjs', 'projections.mjs', 'prepare-projections.mjs']
  const meta = {
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
    node: process.version,
    sources: Object.fromEntries(sources.map(name => [name, sha(readFileSync(new URL(name, import.meta.url)))])),
    hash: sha(JSON.stringify(rows)),
  }
  writeFileSync(file, JSON.stringify({ meta, checks, rows }, null, 2) + '\n', { flag: 'wx' })
  console.log('verified=%d prepared=%d', checks.length, rows.length)
}
