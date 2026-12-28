import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { decodeLines, encodeRecords, encodeToonlLines, parseRecords } from '../../packages/toon/dist/index.js'

const count = 50_000
const rows = Array.from({ length: 1000 }, (_, id) => ({
  id, key: 'memory.k' + id, active: true, score: 0.125, note: 'alpha, beta',
}))
const reversed = rows.map(row => Object.fromEntries(Object.entries(row).reverse()))

async function measure(name, run) {
  const times = []
  const expected = await run()
  for (let pass = 0; pass < 7; pass++) {
    global.gc?.()
    const start = performance.now()
    const actual = await run()
    times.push(performance.now() - start)
    assert.equal(actual, expected)
  }
  const ms = times.sort((a, b) => a - b)[3]
  console.log('JS', name, ms.toFixed(2), 'ms', Math.round(count * 1000 / ms), 'rows/s')
}

async function javascript() {
  const records = Array.from({ length: count }, (_, i) => rows[i % rows.length])
  const wire = encodeRecords(records)
  const bytes = Buffer.from(wire)
  const chunks = []
  for (let i = 0; i < bytes.length; i += 16384) chunks.push(bytes.subarray(i, i + 16384))
  for (const mode of ['write', 'tagged', 'shuffled']) {
    await measure(mode, () => {
      const writer = encodeToonlLines()
      let length = 0
      for (let i = 0; i < count; i++) {
        const record = mode === 'shuffled' && i % 2 ? reversed[i % rows.length] : records[i]
        const out = mode === 'tagged' ? writer.pushTagged(i % 2 ? 'a' : 'b', record) : writer.push(record)
        length += out.length
      }
      length += writer.end().length
      if (mode !== 'tagged') assert.equal(length, wire.length)
      return length
    })
  }
  await measure('buffered', () => parseRecords(wire).length)
  await measure('stream', async () => {
    let seen = 0
    for await (const row of decodeLines(chunks)) assert.equal(row.id, seen++ % rows.length)
    assert.equal(seen, count)
    return seen
  })
}

function rust() {
  const build = execFileSync('cargo', [
    'build', '--locked', '--release', '-p', 'reddb-io-toon', '--lib', '--message-format=json',
  ], { encoding: 'utf8' })
  const artifacts = build.trim().split(/\r?\n/).map(line => JSON.parse(line))
    .filter(event => event.reason === 'compiler-artifact')
  const libs = artifacts.flatMap(event => event.filenames).filter(file => file.endsWith('.rlib'))
  const codec = libs.find(file => /libreddb_io_toon(-[0-9a-f]+)?\.rlib$/.test(file))
  assert.ok(codec, 'Missing release library')
  const deps = [...new Set(libs.map(file => '-Ldependency=' + dirname(file)))]
  const out = mkdtempSync(join(tmpdir(), 'toonl-bench-'))
  const bin = join(out, process.platform === 'win32' ? 'bench.exe' : 'bench')
  try {
    execFileSync('rustc', [
      '--edition=2021', '-O', ...deps, '--extern', 'reddb_io_toon=' + codec,
      'benchmarks/toonl/run.rs', '-o', bin,
    ], { stdio: 'inherit' })
    execFileSync(bin, [], { stdio: 'inherit' })
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}

if (process.argv.includes('--rust')) rust()
else await javascript()
