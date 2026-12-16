import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

import { decode as decode44 } from '@toon-format/toon'
import { decode as decodeLocal, encode as encodeLocal } from '../dist/index.js'
import {
  decode as decodeUpstream,
  encode as encodeUpstream,
} from '../../../vendor/toon/packages/toon/src/index.ts'
import { exerciseFixture, runDifferentialFuzz } from './support/differential-fuzz.mjs'

const implementations = {
  local: { decode: decodeLocal, encode: encodeLocal },
  upstream: {
    // Keep the vendored encoder paired with its own decoder for round trips.
    decode: decodeUpstream,
    encode: encodeUpstream,
    decodeMutation: process.env.TOON_SPEC_BASELINE === '4.1.1' ? decodeUpstream : decode44,
  },
}

test('literal tokens match the 4.4 decoder in both modes', () => {
  const corpus = new URL('../../../tests/corpus/toon/decode/literal-tokens.json', import.meta.url)
  const { tests } = JSON.parse(readFileSync(corpus, 'utf8'))
  for (const { name, input, shouldError, expected } of tests) {
    for (const strict of [true, false]) {
      for (const decode of [decodeLocal, decode44]) {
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

test('local codec matches upstream encoding and the selected decoding baseline', () => {
  const result = runDifferentialFuzz(implementations, {
    cases: Number.parseInt(process.env.TOON_DIFFERENTIAL_CASES ?? '500', 10),
    seed: Number.parseInt(process.env.TOON_DIFFERENTIAL_SEED ?? '1592594824', 10),
    timeBudgetMs: Number.parseInt(process.env.TOON_DIFFERENTIAL_MS ?? '1500', 10),
  })

  assert.ok(result.casesRun > 0)
})
