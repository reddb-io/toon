import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

// Until both submodules move to 4.4, run the 4.4 assertion for inputs whose
// 4.1.1 result was explicitly superseded. A changed pin must fail loudly.
const transitions = JSON.parse(
  readFileSync(new URL('../corpus/spec-transitions.json', import.meta.url), 'utf8'),
)

export function applySpecTransitions(path, fixture) {
  if (process.env.TOON_SPEC_BASELINE === '4.1.1') return
  for (const { file, index, pinned, candidate } of transitions) {
    if (file !== path) continue
    assert.deepEqual(fixture.tests[index], pinned, `Stale spec transition: ${file}[${index}]`)
    assert.equal(candidate.input, pinned.input)
    assert.deepEqual(candidate.options, pinned.options)
    assert.equal(candidate.shouldError, true)
    fixture.tests[index] = candidate
  }
}
