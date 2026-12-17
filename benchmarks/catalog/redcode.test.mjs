import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { contracts, taskCatalog } from './redcode.mjs'

test('all seven session templates admit on JSON, reuse on TOON and return the current value', async () => {
  const catalog = taskCatalog()
  const cases = Object.values(contracts())
  assert.equal(cases.length, 7)
  for (const [a, b] of cases) {
    const first = await catalog.execute(a)
    assert.deepEqual(first.value, a.expected)
    assert.equal(first.hit, false)
    assert.equal(first.checks, 2)
    const next = await catalog.execute(b)
    assert.equal(next.hit, true)
    assert.equal(next.checks, 0)
    assert.deepEqual(next.value, b.expected)
  }
})

test('one location can separate phases, persist filters and reject unknown layouts', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'tq-tasks-')), 'state.json')
  const input = Object.values(contracts())[0][0]
  const first = taskCatalog({ file })
  assert.equal((await first.execute({ ...input, scope: 'plan' })).hit, false)
  const second = taskCatalog({ file })
  assert.equal((await second.execute({ ...input, scope: 'plan' })).hit, true)
  assert.equal((await second.execute({ ...input, scope: 'build' })).hit, false)
  const changed = { ...input, scope: 'build', wire: '{"tasks":[{"id":"1","state":"done","priority":"low"}]}' }
  const result = await second.execute(changed)
  assert.equal(result.invalidated, 1)
  assert.equal(result.ok, false)
  assert.equal((await second.execute({ ...input, scope: 'plan' })).hit, true)
})

test('numeric-looking task IDs retain leading zeroes and do not match other task IDs', async () => {
  const catalog = taskCatalog()
  const wire = JSON.stringify({ tasks: [
    { id: '007', status: 'cancelled', priority: 'low' },
    { id: '7', status: 'completed', priority: 'high' },
  ] })
  const ask = id => catalog.execute({ format: 'json', wire, question: 'Get session task status for ' + id })
  assert.equal((await ask('007')).value, 'cancelled')
  assert.equal((await ask('7')).value, 'completed')
  assert.equal((await ask('7 | .')).ok, false)
  const empty = await catalog.execute({ format: 'json', wire, question: 'List session task IDs with status pending' })
  assert.deepEqual(empty.value, [])
})
