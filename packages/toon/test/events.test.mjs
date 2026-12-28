import assert from 'node:assert/strict'
import test from 'node:test'

import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { decodeStream, decodeStreamSync } from '../dist/index.js'

const here = dirname(fileURLToPath(import.meta.url))
const fixturesDir = join(here, '..', '..', '..', 'tests', 'corpus', 'events')

for (const file of readdirSync(fixturesDir).filter((name) => name.endsWith('.json'))) {
  const cases = JSON.parse(readFileSync(join(fixturesDir, file), 'utf8'))
  for (const fixture of cases) {
    test(`events/${file}: ${fixture.name}`, () => {
      const lines = fixture.input.split('\n')
      const options = { strict: fixture.strict ?? true }
      const emitted = []
      let failure
      try {
        for (const event of decodeStreamSync(lines, options)) emitted.push(event)
      } catch (error) {
        failure = error
      }

      assert.deepEqual(emitted, fixture.events)
      if (fixture.error) {
        assert.ok(failure, 'expected the decoder to fail, but it completed')
        assert.equal(failure.line, fixture.error.line)
      } else if (failure) {
        throw failure
      }
    })
  }
}

test('decodeStream emits before an async source produces its final line', async () => {
  let releaseFinalLine
  const finalLineReady = new Promise((resolve) => {
    releaseFinalLine = resolve
  })
  let finalLineProduced = false
  async function* lines() {
    yield 'name: Ada'
    yield 'active: true'
    await finalLineReady
    finalLineProduced = true
    yield 'role: admin'
  }

  const events = decodeStream(lines())
  const first = await events.next()

  assert.deepEqual(first, { done: false, value: { type: 'startObject', line: 1 } })
  assert.equal(finalLineProduced, false)
  releaseFinalLine()
  await events.return()
})

test('decodeStreamSync does not complete a synchronous source before its first event', () => {
  function* lines() {
    yield 'name: Ada'
    yield 'active: true'
    throw new Error('final line was requested')
  }

  const events = decodeStreamSync(lines())

  assert.deepEqual(events.next(), {
    done: false,
    value: { type: 'startObject', line: 1 },
  })
  events.return()
})

test('sync and async events agree on list heads, nested scopes and escaped quoted keys', async () => {
  const lines = [
    'items[2]:',
    '  - "key\\":x": first',
    '    details:',
    '      "key\\\\": second',
    '  - data[1]{name}:',
    '      Ada',
    '    active: true',
    'done: true',
  ]
  const expected = [...decodeStreamSync(lines)]
  const actual = []
  for await (const event of decodeStream(lines)) actual.push(event)
  assert.deepEqual(actual, expected)
  assert.deepEqual(actual.filter(event => event.type === 'key').map(event => event.key),
    ['items', 'key":x', 'details', 'key\\', 'data', 'name', 'active', 'done'])
})

test('closing a synchronous decoder mid-object closes the source without another pull', () => {
  let closed = false
  function* source() {
    try {
      yield 'result:'
      yield '  data: first'
      throw new Error('unrequested third line')
    } finally {
      closed = true
    }
  }
  const events = decodeStreamSync(source())
  assert.equal(events.next().value.type, 'startObject')
  assert.equal(events.next().value.type, 'key')
  assert.equal(events.next().value.type, 'startObject')
  events.return()
  assert.equal(closed, true)
})
