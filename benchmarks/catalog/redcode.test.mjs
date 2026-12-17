import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encode } from '../../packages/toon/dist/index.js'
import { QueryCatalog } from './catalog.mjs'
import { contracts, filters, taskCatalog } from './redcode.mjs'
import { transport } from './transport.mjs'
import { binary } from './engine.mjs'

test('unknown transports fail instead of quietly changing mode', () => {
  assert.throws(() => taskCatalog({ mode: 'unknown' }), /Unknown tq execution mode/)
})

for (const mode of ['async', 'persistent']) {
  test(mode + ' runs every contract with independent bindings, ordered admission and draining shutdown', async () => {
    const catalog = taskCatalog({ mode })
    const inputs = Object.values(contracts()).flat()
    const pending = inputs.map(input => catalog.execute(input))
    const closed = catalog.close()
    await assert.rejects(catalog.execute(inputs[0]), /closed/)
    const results = await Promise.all(pending)
    await closed
    await catalog.close()
    for (const [i, result] of results.entries()) {
      assert.equal(result.ok, true, result.reason)
      assert.deepEqual(result.value, inputs[i].expected)
      assert.equal(result.hit, i % 2 === 1)
      assert.equal(result.checks, i % 2 ? 0 : 2)
      assert.ok(result.queueMs >= 0 && result.totalMs >= result.queueMs + result.executionMs)
    }
  })

  test(mode + ' scopes concurrent requests and invalidates old entries on schema drift', async () => {
    const catalog = taskCatalog({ mode })
    const input = Object.values(contracts())[0][0]
    try {
      const other = { ...input, scope: 'design' }
      const changed = { ...input, wire: '{"tasks":[]}' }
      const results = await Promise.all([input, other, input, changed, input, other].map(v => catalog.execute(v)))
      assert.deepEqual(results.map(r => r.hit), [false, false, true, false, false, true])
      assert.equal(results[3].invalidated, 1)
      assert.equal(results[3].ok, false)
      assert.deepEqual(results[5].value, input.expected)
    }
    finally { await catalog.close() }
  })
}

test('the persistent pipe rejects malformed input and oversized frames without poisoning the next request', async () => {
  const send = transport(binary(process.cwd()), 'persistent')
  const input = { format: 'json', wire: '{"label":"雪"}', args: {}, filter: '.label' }
  try {
    assert.equal((await send({ ...input, wire: 'invalid' })).status, 1)
    assert.equal((await send({ ...input, wire: ' '.repeat(4 * 1024 * 1024) })).status, 1)
    assert.equal((await send({ ...input, wire: JSON.stringify({ label: 'x'.repeat(65536) }) })).status, 1)
    assert.equal(JSON.parse((await send(input)).stdout), '雪')
  }
  finally { await send.close() }
})

test('all session templates admit on JSON, reuse on TOON and return the current value', async () => {
  const catalog = taskCatalog()
  const cases = Object.values(contracts())
  assert.equal(cases.length, 11)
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

test('admission rejects frozen bindings before reusing a repaired filter on unseen data', async () => {
  const fixtures = contracts()
  const catalog = new QueryCatalog({ fixtures, mode: 'persistent' })
  const tasks = [
    { id: 'z', status: 'pending', priority: 'low' },
    { id: 'a', status: 'pending', priority: 'high' },
    { id: '007', status: 'completed', priority: 'low' },
    { id: '002', status: 'pending', priority: 'low' },
  ]
  // These filters mention every required variable, but one condition is constant.
  const cases = [
    ['count_priority', 'Count session tasks with priority low', 3,
      '[.tasks[] | select(.priority == "high" and $priority != "")] | length'],
    ['count_status', 'Count session tasks with status pending', 3,
      '[.tasks[] | select(.status == "blocked" and $state != "")] | length'],
    ['count_status_priority', 'Count session tasks with status pending and priority low', 2,
      '[.tasks[] | select(.status == "blocked" and $state != "") | select(.priority == $priority)] | length'],
    ['ids_status_priority', 'List session task IDs with status pending and priority low', ['z', '002'],
      '[.tasks[] | select(.status == "blocked" and $state != "") | select(.priority == $priority) | .id]'],
  ]
  try {
    for (const [id, question, expected, frozen] of cases) {
      const input = { question, format: 'json', wire: JSON.stringify({ tasks }) }
      const result = await catalog.execute(input, (prompt, attempt) => {
        assert.ok(!prompt.includes('007') && !prompt.includes('pending'))
        return attempt ? filters[id] : frozen
      })
      assert.deepEqual(result.attempts.map(({ check }) => [check.ok, check.checks]),
        [[false, 2], [true, 2]], id)
      assert.deepEqual(result.value, expected, id)
      const reused = await catalog.execute({
        question, format: 'toon', wire: encode({ tasks: tasks.toReversed() }, { profile: 'canonical' }),
      })
      assert.equal(reused.hit, true)
      assert.equal(reused.checks, 0)
      assert.deepEqual(reused.value, Array.isArray(expected) ? expected.toReversed() : expected, id)
    }
    const changed = await catalog.execute({
      question: 'List session task IDs with status completed and priority low',
      format: 'json', wire: JSON.stringify({ tasks }),
    })
    assert.equal(changed.hit, true)
    assert.deepEqual(changed.value, ['007'])
  }
  finally { await catalog.close() }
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

test('combined conditions select the intersection in input order across board changes', async () => {
  const catalog = taskCatalog()
  const tasks = [
    { id: 'z', status: 'pending', priority: 'high' },
    { id: '008', status: 'pending', priority: 'low' },
    { id: 'a', status: 'blocked', priority: 'high' },
    { id: '007', status: 'pending', priority: 'high' },
  ]
  const ask = question => catalog.execute({ format: 'json', wire: JSON.stringify({ tasks }), question })
  const list = 'List session task IDs with status pending and priority high'
  const count = 'Count session tasks with status pending and priority high'
  assert.deepEqual((await ask(list)).value, ['z', '007'])
  assert.equal((await ask(count)).value, 2)
  tasks[0].priority = 'low'
  const next = await ask(list)
  assert.equal(next.hit, true)
  assert.deepEqual(next.value, ['007'])
  assert.equal((await ask(count)).value, 1)
  assert.deepEqual((await ask('List all session task IDs')).value, ['z', '008', 'a', '007'])
  assert.deepEqual((await ask('List session task IDs matching 007')).value, ['007'])
  assert.deepEqual((await ask('List session task IDs matching 7')).value, [])
  assert.equal((await ask(count + ' | .')).ok, false)
})
