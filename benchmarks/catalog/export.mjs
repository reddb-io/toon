// Export an example registry only after every filter passes both schema versions
// and every live fixture in the offline trace. This is not a production approval.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { QueryCatalog } from './catalog.mjs'
import { buildPlan } from './workload.mjs'

const [dir, target, model = 'gpt-6.3-astra'] = process.argv.slice(2)
const { fixtures, rows, digest } = await buildPlan()
const filters = {}
for (const suffix of ['-bindings', '']) {
  const [header, ...records] = readFileSync(join(dir, model + suffix + '.jsonl'), 'utf8')
    .trim().split(/\r?\n/).map(s => JSON.parse(s))
  assert.equal(header.plan, digest)
  for (const r of records) if (r.check.ok) filters[rows[r.index].key] ??= r.filter
}
const catalog = new QueryCatalog({ fixtures })
let hits = 0
for (const [index, row] of rows.entries()) {
  const result = await catalog.execute(row, () => filters[row.key])
  assert.ok(result.ok, 'No approved filter for example ' + index)
  assert.deepEqual(result.value, row.expected)
  hits += Number(result.hit)
}
assert.equal(Object.keys(filters).length, 21)
writeFileSync(target, JSON.stringify({ model, filters, fixtures }, null, 2) + '\n', { flag: 'wx' })
console.log('approved=%d verified=%d hits=%d', Object.keys(filters).length, rows.length, hits)
