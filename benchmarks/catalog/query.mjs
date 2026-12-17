// Offline tool. The seed file must be a locally reviewed registry.
// Usage: node benchmarks/catalog/query.mjs seed.json cache.json json "question" < data.json
import { readFileSync } from 'node:fs'
import { QueryCatalog } from './catalog.mjs'
import { hash, prepare } from './engine.mjs'

const [registry, file, format, question, scope = 'default'] = process.argv.slice(2)
if (!question) throw new Error('Expected registry, snapshot path, format, question and optional source scope')
const { fixtures, filters } = JSON.parse(readFileSync(registry, 'utf8'))
const catalog = new QueryCatalog({ file, fixtures, revision: hash(filters) })
const input = { format, question, scope, wire: readFileSync(0, 'utf8') }
const response = await catalog.execute(input, () => {
  const key = hash(prepare(input).prompt)
  if (!Object.hasOwn(filters, key)) throw new Error('No approved filter for this request')
  return filters[key]
})
console.log(JSON.stringify(response))
if (!response.ok) process.exitCode = 1
