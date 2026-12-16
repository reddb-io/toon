import { loadFixtures as loadPinned } from '../../vendor/toon/packages/toon/test/utils.ts'
import { applySpecTransitions } from '../../tests/runners/spec-transitions.mjs'

export function loadFixtures(category, names) {
  const fixtures = loadPinned(category, names)
  for (const [i, fixture] of fixtures.entries()) {
    applySpecTransitions(`${category}/${names[i]}.json`, fixture)
  }
  return fixtures
}
