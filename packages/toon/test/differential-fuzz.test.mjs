import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

import { decode as decodeLocal, encode as encodeLocal } from '../dist/index.js'
import {
  decode as decodeUpstream,
  encode as encodeUpstream,
} from '../../../vendor/toon/packages/toon/src/index.ts'
import { exerciseFixture, runDifferentialFuzz } from './support/differential-fuzz.mjs'

const implementations = {
  local: { decode: decodeLocal, encode: encodeLocal },
  upstream: { decode: decodeUpstream, encode: encodeUpstream },
}

// Drop the two pin-specific expectations once the vendored release contains
// toon-format/toon#372. The local positive-integer checks remain required.
test('4.4.0 accepts zero indentation before the upstream validation fix', () => {
  const options = { indentSize: 0 }
  const value = { a: { b: 1 } }
  assert.equal(encodeUpstream(value, options), 'a:\nb: 1')
  assert.deepEqual(decodeUpstream('', options), {})
  assert.throws(() => encodeLocal(value, options), RangeError)
  assert.throws(() => decodeLocal('', options), RangeError)
})

test('literal tokens match the 4.4 decoder in both modes', () => {
  const corpus = new URL('../../../tests/corpus/toon/decode/literal-tokens.json', import.meta.url)
  const { tests } = JSON.parse(readFileSync(corpus, 'utf8'))
  for (const { name, input, shouldError, expected } of tests) {
    for (const strict of [true, false]) {
      for (const decode of [decodeLocal, decodeUpstream]) {
        if (shouldError) assert.throws(() => decode(input, { strict }), name)
        else assert.deepEqual(decode(input, { strict }), expected, name)
      }
    }
  }
})

test('committed differential counterexamples stay fixed', () => {
  const fixtureDirectory = new URL('./fixtures/differential/', import.meta.url)
  const fixtureNames = readdirSync(fixtureDirectory)
    .filter(name => name.endsWith('.json'))
    .sort()

  assert.ok(fixtureNames.length > 0, 'commit at least one minimized counterexample fixture')
  for (const name of fixtureNames) {
    const fixture = JSON.parse(readFileSync(new URL(name, fixtureDirectory), 'utf8'))
    exerciseFixture(fixture, implementations)
  }
})

test('local codec matches upstream encoding and 4.4 decoding', () => {
  const result = runDifferentialFuzz(implementations, {
    cases: Number.parseInt(process.env.TOON_DIFFERENTIAL_CASES ?? '500', 10),
    seed: Number.parseInt(process.env.TOON_DIFFERENTIAL_SEED ?? '1592594824', 10),
    timeBudgetMs: Number.parseInt(process.env.TOON_DIFFERENTIAL_MS ?? '1500', 10),
  })

  assert.ok(result.casesRun > 0)
})
