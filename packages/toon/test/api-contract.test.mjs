import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import * as rootApi from '../dist/index.js'
import {
  DEFAULT_DELIMITER,
  DELIMITERS,
  ToonDecodeError,
  decode,
  decodeFromLines,
  encode,
  encodeLines,
  encodeToonlLines,
  escapeString,
  rawString,
} from '../dist/index.js'

test('the package root exposes only the canonical v4.1 codec names', () => {
  assert.equal('parse' in rootApi, false)
  assert.equal('serialize' in rootApi, false)
  assert.deepEqual(decodeFromLines(['name: Ada', 'active: true']), {
    name: 'Ada',
    active: true,
  })
  assert.deepEqual([...encodeLines({ name: 'Ada', active: true })], [
    'name: Ada',
    'active: true',
  ])
  assert.deepEqual(DELIMITERS, { comma: ',', tab: '\t', pipe: '|' })
  assert.equal(DEFAULT_DELIMITER, ',')
})

test('raw strings and escaping compose at primitive positions', () => {
  const quoted = rawString(`"${escapeString('a"b')}"`)
  assert.equal(encode({ value: quoted }), 'value: "a\\"b"')
})

test('raw strings returned for containers leave traversal intact', () => {
  const output = encode({ name: 'Ada', age: 30 }, {
    replacer: (_key, value) => rawString(`"${escapeString(String(value))}"`),
  })
  assert.equal(output, 'name: "Ada"\nage: "30"')
})

test('indentSize and indent reject invalid levels before reading or emitting data', async () => {
  const unread = { *[Symbol.iterator]() { assert.fail('read input before validating indent') } }
  for (const size of [0, -1, 1.5, NaN, Infinity, -Infinity]) {
    for (const options of [{ indentSize: size, indent: 4 }, { indent: size }]) {
      assert.throws(() => encode({ a: { b: 1 } }, options), RangeError)
      assert.throws(() => [...encodeLines({}, options)], RangeError)
      assert.throws(() => decode('', options), RangeError)
      assert.throws(() => decode('a: 1', { ...options, strict: false }), RangeError)
      assert.throws(() => decodeFromLines(unread, options), RangeError)
      await assert.rejects(rootApi.decodeStream(unread, options).next(), RangeError)
    }
  }
  assert.equal(rootApi.detectTruncation('a: 1', { indentSize: 0 }).kind, 'invalid')
})

test('positive indentation round-trips and indentSize takes precedence', () => {
  const nested = { a: { b: 1 } }
  for (const indentSize of [1, 2, 4]) {
    const options = { indentSize, indent: 0 }
    const wire = `a:\n${' '.repeat(indentSize)}b: 1`
    assert.equal(encode(nested, options), wire)
    assert.deepEqual(decode(wire, options), nested)
    assert.equal(encode(nested, { indent: indentSize }), wire)
    assert.deepEqual(decode(wire, { indent: indentSize }), nested)
  }
})

test('decode failures expose stable positioned source and cause semantics', () => {
  assert.throws(
    () => decode('name: Ada\ngreeting: "hello'),
    (error) => {
      assert.ok(error instanceof ToonDecodeError)
      assert.ok(error instanceof SyntaxError)
      assert.equal(error.line, 2)
      assert.equal(error.source, 'greeting: "hello')
      assert.ok(error.cause instanceof Error)
      return true
    },
  )
})

test('the TOONL emitter has its own name', () => {
  const emitter = encodeToonlLines()
  assert.equal(emitter.push({ id: 1 }), '[]{id}:\n1\n')
})

test('generated declarations expose the canonical JSON, delimiter, event, and option types', () => {
  const declarations = readFileSync(new URL('../dist/index.d.ts', import.meta.url), 'utf8')
  for (const name of [
    'DecodeOptions',
    'DecodeReviver',
    'Delimiter',
    'DelimiterKey',
    'EncodeOptions',
    'JsonArray',
    'JsonObject',
    'JsonPrimitive',
    'JsonStreamEvent',
    'JsonValue',
    'ResolvedDecodeOptions',
    'ResolvedEncodeOptions',
  ]) {
    assert.match(declarations, new RegExp(`\\b${name}\\b`))
  }
  assert.doesNotMatch(declarations, /export declare const (?:parse|serialize)\b/)

  const optionDeclarations = readFileSync(new URL('../dist/types.d.ts', import.meta.url), 'utf8')
  assert.match(optionDeclarations, /reviver\?: DecodeReviver/)
})
