import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { decode as reference } from '../../../vendor/toon/packages/toon/src/index.ts'

import {
  buildValueFromEvents, closeTransformInterleaved, decode, decodeFromLines, decodeLines,
  decodeStream, decodeStreamSync, detectTruncation, encode, encodeLines, jsonToToon,
  parseRecords, ToonlReader, toonToJson,
} from '../dist/index.js'

function corpus(name) {
  return JSON.parse(readFileSync(new URL(`../../../tests/corpus/${name}.json`, import.meta.url), 'utf8'))
}

const examples = corpus('profiles')
const canonical = { profile: 'canonical' }

for (const strict of [true, false]) {
  test(`TOON field profiles, strict=${strict}`, async () => {
    for (const fixture of examples) {
      const { input } = fixture
      const lines = input.split('\n')
      if (fixture.canonical === null) assert.throws(() => reference(input, { strict }))
      else assert.deepEqual(reference(input, { strict }), fixture.canonical)
      for (const profile of ['canonical', 'reddb', undefined]) {
        const options = { profile, strict }
        const expected = fixture[profile ?? 'reddb']
        const check = [
          () => decode(input, options),
          () => decodeFromLines(lines, options),
          () => JSON.parse(toonToJson(input, options)),
          () => buildValueFromEvents(decodeStreamSync(lines, options)),
        ]
        const asyncRead = async () => {
          const events = []
          async function* source() { yield* lines }
          for await (const event of decodeStream(source(), options)) events.push(event)
          return buildValueFromEvents(events)
        }
        assert.equal(detectTruncation(input, options).complete, expected !== null, input)
        if (expected === null) {
          for (const read of check) assert.throws(read, input)
          await assert.rejects(asyncRead, input)
        } else {
          for (const read of check) assert.deepEqual(read(), expected, input)
          assert.deepEqual(await asyncRead(), expected, input)
        }
      }
    }
  })
}

test('canonical suppresses RedDB flags and preserves literal names on re-encoding', () => {
  const flags = { primitiveArrayColumns: true, objectArrayColumns: true, cyclicDiscriminatedArrays: true }
  const options = { ...canonical, ...flags }
  const literal = examples[0].canonical
  assert.deepEqual(decode(examples[0].input, options), literal)
  assert.deepEqual(decode(encode(literal, options)), literal)
  const mixed = examples.find(f => f.input.includes('tags[;],kids{x}'))
  assert.equal(encode(mixed.reddb, { ...flags, profile: 'reddb' }), mixed.input)
  assert.deepEqual(reference(encode(mixed.reddb, options)), mixed.reddb)
  for (const name of ['primitive-array-columns', 'object-array-columns', 'cyclic-discriminated-arrays']) {
    for (const { input, expected, canonicalLiteral } of corpus('wire-efficiency/' + name).cases) {
      const reddb = { ...flags, profile: 'reddb' }
      assert.deepEqual(decode(input, reddb), expected)
      const wire = encode(expected, options)
      assert.equal(wire, encode(expected))
      assert.equal(wire, jsonToToon(JSON.stringify(expected), options))
      assert.equal(wire, [...encodeLines(expected, options)].join('\n'))
      assert.deepEqual(reference(wire), expected)
      assert.deepEqual(decode(wire, options), expected)
      if (canonicalLiteral) {
        assert.deepEqual(decode(input, options), canonicalLiteral)
        assert.deepEqual(decodeFromLines(input.split('\n'), reddb), expected)
      }
    }
  }
})

test('an unknown TOON profile never selects a fallback', () => {
  for (const profile of [null, '', 'red', 'CANONICAL']) {
    assert.throws(() => decode('', { profile }), /Invalid profile/)
    assert.throws(() => encode({}, { profile }), /Invalid profile/)
  }
})

test('migration check flags ambiguity, rejections and unreadable bytes without printing records', () => {
  const script = fileURLToPath(new URL('../../../scripts/compare-toon-profiles.mjs', import.meta.url))
  for (const [input, status] of [
    [examples[0].input, 1], [examples[1].input, 0], [examples[2].input, 1],
    ['[2]: 1', 1], [Buffer.from([255]), 2],
  ]) {
    const result = spawnSync(process.execPath, [script], { input, encoding: 'utf8' })
    assert.equal(result.status, status, result.stderr)
    assert.equal(JSON.parse(result.stdout).status, ['equal', 'review', 'error'][status])
    assert.doesNotMatch(result.stdout, /tags|point/)
  }
})

async function collect(iterable) {
  const records = []
  for await (const row of iterable) records.push(row)
  return records
}

test('TOONL preserves 120 alternating rows and resumes at confirmed boundaries', async () => {
  const rows = Array.from({ length: 120 }, (_, seq) => ({ seq, kind: seq % 2 ? 'b' : 'a' }))
  const tagged = '[]<a>{seq,kind}:\n[]<b>{seq,kind}:\n' +
    rows.map(({ seq, kind }) => `${kind}:${seq},${kind}\n`).join('')
  const ordered = await collect(decodeLines(tagged))
  assert.deepEqual(ordered, rows)
  assert.deepEqual(parseRecords(tagged), ['a', 'b'].flatMap(k => rows.filter(r => r.kind === k)))
  const documents = closeTransformInterleaved(tagged)
  assert.equal(documents.length, rows.length)
  assert.deepEqual(documents.flatMap(doc => reference(doc)), rows)
  assert.deepEqual(documents.flatMap(doc => decode(doc, canonical)), rows)

  // A tagged stream has multiple active schemas. Replay the unchanged prefix
  // after a restart and publish only rows past the last acknowledged sequence.
  const confirmed = []
  await assert.rejects(async () => {
    for await (const row of decodeLines(tagged + 'a:120')) confirmed.push(row)
  }, /row arity mismatch/)
  assert.deepEqual(confirmed, rows)
  for await (const row of decodeLines(tagged + 'a:120,a\n')) {
    if (row.seq > confirmed.at(-1).seq) confirmed.push(row)
  }
  assert.deepEqual(confirmed, [...rows, { seq: 120, kind: 'a' }])

  // The single-header form supports a byte cursor, including a persisted restart.
  const stream = '[]{seq,kind}:\n' + rows.map(r => r.seq + ',' + r.kind + '\n').join('') + '[=120]\n'
  const reader = new ToonlReader(stream)
  const prefix = []
  for await (const row of reader) {
    prefix.push(row)
    if (prefix.length === 57) break
  }
  const cursor = JSON.parse(JSON.stringify(reader.cursor))
  const suffix = await collect(new ToonlReader(stream, { cursor }))
  assert.deepEqual([...prefix, ...suffix], rows)
})
