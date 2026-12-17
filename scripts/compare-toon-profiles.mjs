// Read-only migration check. Never chooses a production profile or prints records.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { decode } from '../packages/toon/dist/index.js'

function compare(bytes) {
  const input = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const values = {}
  const rejected = []
  for (const profile of ['canonical', 'reddb']) {
    try {
      values[profile] = decode(input, { profile, strict: true })
    } catch {
      rejected.push(profile)
    }
  }
  const matches = !rejected.length && isDeepStrictEqual(values.canonical, values.reddb)
  return { status: matches ? 'equal' : 'review', rejected }
}

const paths = process.argv.slice(2)
for (const path of paths.length ? paths : ['-']) {
  try {
    const result = compare(readFileSync(path === '-' ? 0 : path))
    console.log(JSON.stringify({ path, ...result }))
    if (result.status === 'review' && !process.exitCode) process.exitCode = 1
  } catch (error) {
    console.log(JSON.stringify({ path, status: 'error', code: error.code }))
    process.exitCode = 2
  }
}
