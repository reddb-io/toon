import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { identify, intents } from './intents.mjs'
import { schema, prepare, run, binary, validate } from './engine.mjs'
import { buildPlan } from './workload.mjs'
import { QueryCatalog } from './catalog.mjs'

const { rows, fixtures } = await buildPlan()
const exe = binary(process.cwd())
const file = () => join(mkdtempSync(join(tmpdir(), 'tq-catalog-')), 'snapshot.json')
const catalog = options => new QueryCatalog({ fixtures, ...options })
const name = '.employees[] | select(.id == $employee) | .name'
const lookup = '.jobs[] | select(.id == $job) | .state'
const filter = '[.jobs[] | select(.state == "open" and .minutes > $minutes) | .id]'
const changes = r => prepare(r).args

test('all registered questions route from text alone in both languages', () => {
  assert.equal(intents.length, 17)
  for (const [i, intent] of intents.entries()) {
    for (const row of [rows[i], rows[i + 17], rows[i + 34]]) {
      const t = identify(row.question)
      assert.equal(t.id, intent.id)
      assert.equal(identify('  ' + row.question.replaceAll(' ', '  ') + ' ').id, intent.id)
    }
  }
  assert.equal(identify('What is the state of J4 and J5?'), null)
  assert.equal(identify('How many active employees have salary at least 999999999999999999999?'), null)
  assert.equal(identify('What is the state of J9? | .'), null)
})

test('schema covers all rows, nested fields and types, ignoring order and values', () => {
  const a = schema([{ id: 'x', inner: { ok: true } }])
  assert.deepEqual(a, schema([{ inner: { ok: false }, id: 'y' }, { id: 'z', inner: { ok: true } }]))
  assert.notDeepEqual(a, schema([{ id: 1, inner: { ok: true } }]))
  assert.notDeepEqual(a, schema([{ id: 'x', inner: { ok: 1 } }]))
  assert.throws(() => schema([]), /empty/)
  assert.throws(() => schema([{ a: 1 }, { a: '1' }]), /heterogeneous/)
})

test('typed CLI arguments are evaluated on fresh data across JSON and TOON', async () => {
  const c = catalog()
  assert.equal((await c.execute(rows[1], () => name)).value, rows[1].expected)
  const res = await c.execute(rows[18])
  assert.equal(res.hit, true)
  assert.equal(res.value, rows[18].expected)
  assert.notEqual(res.value, rows[1].expected)
  assert.equal(typeof changes(rows[10]).minutes, 'number')
  assert.deepEqual((await c.execute(rows[10], () => filter)).value, rows[10].expected)
  assert.deepEqual((await c.execute(rows[27])).value, rows[27].expected)
  assert.deepEqual((await c.execute(rows[13], () => '.selection')).value, rows[13].expected)
  assert.equal((await c.execute(rows[30])).value.ticket, '008')
})

test('missing parameters, CLI options and multiple result streams are rejected', () => {
  const request = prepare(rows[1])
  assert.match(run(exe, request, '.employees[0].name').reason, /variable/)
  assert.equal(run(exe, request, '--help').ok, false)
  assert.equal(run(exe, request, '$employee, $employee').ok, false)
  assert.equal(run(exe, request, 'null | $employee | length').ok, false)
  assert.throws(() => validate(exe, request, name, []), /independent/)
})

test('wrong values are never admitted, correct repair can be reused', async () => {
  const c = catalog()
  const failed = await c.execute(rows[1], () => '$employee')
  assert.equal(failed.ok, false)
  assert.equal(failed.attempts.length, 2)
  assert.equal(c.size, 0)
  const repaired = await c.execute(rows[1], (prompt, attempt) => {
    assert.equal(prompt.includes('Donald Knuth'), false)
    return attempt ? name : '$employee'
  })
  assert.equal(repaired.ok, true)
  assert.equal(repaired.attempts.length, 2)
  assert.equal((await c.execute(rows[18])).hit, true)
})

test('field-order check rejects a valid but sorted result', async () => {
  const c = catalog()
  const res = await c.execute(rows[8], (_, n) => '.employees[0] | ' + (n ? 'keys_unsorted' : 'keys'))
  assert.equal(res.attempts.length, 2)
  assert.deepEqual((await c.execute(rows[25])).value, rows[25].expected)
})

test('rename evicts all same-source queries, not other groups or scopes, including on rollback', async () => {
  const c = catalog()
  await c.execute(rows[9], () => lookup)
  await c.execute(rows[10], () => filter)
  await c.execute({ ...rows[9], scope: 'other' }, () => lookup)
  await c.execute(rows[1], () => name)
  assert.equal(c.size, 4)
  const drift = await c.execute(rows[51])
  assert.equal(drift.invalidated, 2)
  assert.equal(drift.ok, false)
  assert.equal((await c.execute(rows[52])).hit, false)
  assert.equal((await c.execute({ ...rows[9], scope: 'other' })).hit, true)
  assert.equal((await c.execute(rows[1])).hit, true)
  assert.equal((await c.execute(rows[52], () => filter.replace('.minutes', '.durationMinutes'))).ok, true)
  assert.equal((await c.execute(rows[56])).hit, true)
  assert.equal((await c.execute(rows[10])).invalidated, 1)
  assert.equal((await c.execute(rows[9])).ok, false)
})

test('unknown inputs and unknown schemas cannot trigger blind generation', async () => {
  const c = catalog()
  const never = () => assert.fail('No inference expected')
  assert.equal((await c.execute({ question: 'Unknown' }, never)).ok, false)
  await c.execute(rows[1], () => name)
  const res = await c.execute({ ...rows[1], wire: '{"employees":[]}', format: 'json' }, never)
  assert.equal(res.invalidated, 1)
  assert.equal(c.size, 0)
  assert.equal((await c.execute({ ...rows[1], wire: '{"employees":[{"id":1}]}', format: 'json' }, never)).ok, false)
})

test('catalog survives a restart, storing no live documents, arguments or results', async () => {
  const path = file()
  await catalog({ file: path }).execute(rows[1], () => name)
  const raw = readFileSync(path, 'utf8')
  assert.equal(raw.includes('emp-008'), false)
  assert.equal(raw.includes(rows[1].expected), false)
  assert.equal((await catalog({ file: path }).execute(rows[18])).hit, true)
  assert.equal(catalog({ file: path, revision: 'next' }).size, 0)
  writeFileSync(path, raw.replace('.employees', '.broken'))
  assert.throws(() => catalog({ file: path }), /Corrupt/)
})

test('changed checks and runtime failures evict entries', async () => {
  const path = file()
  await catalog({ file: path }).execute(rows[1], () => name)
  const copy = structuredClone(fixtures)
  copy[rows[1].key][0].expected = 'changed'
  assert.equal((await catalog({ file: path, fixtures: copy }).execute(rows[1])).invalidated, 1)
  const c = catalog()
  await c.execute(rows[1], () => name)
  const bad = await c.execute({ ...rows[1], question: 'What is the name of employee emp-099?' })
  assert.equal(bad.ok, false)
  assert.equal(bad.invalidated, 1)
  assert.equal(c.size, 0)
})

test('overlapping requests share one admission and provider failure does not poison the queue', async () => {
  const c = catalog()
  await assert.rejects(c.execute(rows[1], () => { throw new Error('offline') }), /offline/)
  const res = await Promise.all([c.execute(rows[1], async () => name), c.execute(rows[18])])
  assert.deepEqual(res.map(r => [r.ok, r.hit]), [[true, false], [true, true]])
})

test('changed bindings, numeric boundaries and reversion share only compatible plans', async () => {
  const c = catalog()
  const seen = []
  const res = await c.execute(rows[2], prompt => {
    seen.push(prompt)
    return '.employees[] | select(.id == $employee) | .salary'
  })
  assert.ok(res.ok)
  assert.match(seen[0], /employee by ID/)
  assert.ok(!seen[0].includes('emp-016'))
  assert.equal(identify('How many active employees have salary at least 0?').args.minimum, 0)
  assert.deepEqual(changes(rows[7]), { department: 'Sales', years: 10 })
  const request = { ...rows[19], question: 'Qual é o salário do funcionário emp-002?' }
  const response = await c.execute(request)
  assert.ok(response.hit)
  assert.equal(response.value, rows[19].expected)
})

test('cost per successful task includes rejected attempts and failed requests', async () => {
  const { compare, summarize } = await import('./metrics.mjs')
  const entry = (apiUSD, correct, retries = 0) => ({
    apiUSD, correct, retries, calls: 1 + retries, modelMs: 30, localMs: 5, ok: correct, hit: false,
    input: 1, output: 1, cached: 0, write: 0, reasoning: 0, retryUSD: retries, rejectedUSD: retries,
    checks: 2, invalidated: 0,
  })
  const bad = entry(3, false, 1)
  assert.equal(summarize([bad]).apiPerCorrect, null)
  const result = compare([
    { generated: bad, catalog: { ...entry(0, true), hit: true, calls: 0 } },
    { generated: entry(2, true), catalog: entry(2, true) },
  ])
  assert.equal(result.generated.apiPerCorrect, 5)
  assert.equal(result.catalog.apiPerCorrect, 1)
  assert.equal(result.savings, .8)
  assert.equal(result.onlyCatalog, 1)
})
