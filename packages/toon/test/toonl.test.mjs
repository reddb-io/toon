import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  JsonlToToonl,
  ToonlDecodeStream,
  ToonlEncodeStream,
  ToonlToJsonl,
  ToonlCursorInvalidationError,
  ToonlEncoder,
  ToonlError,
  ToonlReader,
  closeTransform,
  closeTransformInterleaved,
  decodeLines,
  encodeToonlLines,
  encodeRecords,
  jsonToToon,
  parseRecords,
  parseStream,
  recordTransform,
  toonToJson,
} from '../dist/index.js'
import { readToonlFile, writeToonlFile } from '../dist/node.js'

async function collect(source) {
  const records = []
  for await (const record of decodeLines(source)) {
    records.push(record)
  }
  return records
}

async function readableText(readable) {
  let output = ''
  for await (const chunk of readable) {
    output += chunk
  }
  return output
}

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
}

test('decodeLines yields one record per row, following schema rotation', async () => {
  const stream = '[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n'

  assert.deepEqual(await collect(stream), [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Linus', role: 'dev' },
  ])
})

test('decodeLines yields tagged rows in wire order', async () => {
  const stream =
    '[]{event}:\n[]<req>{method,path,status}:\nstarted\nreq:GET,/health,200\nfinished\nreq:POST,/login,401\n'

  assert.deepEqual(await collect(stream), [
    { event: 'started' },
    { method: 'GET', path: '/health', status: 200 },
    { event: 'finished' },
    { method: 'POST', path: '/login', status: 401 },
  ])
})

test('decodeLines rejects unknown tags and tagged lane overflow', async () => {
  await assert.rejects(
    () => collect('[]<req>{method,path}:\nmetric:cpu,0.42\n'),
    /unknown tag/,
  )

  await assert.rejects(
    () =>
      collect(
        '[]<a>{v}:\n[]<b>{v}:\n[]<c>{v}:\n[]<d>{v}:\n[]<e>{v}:\n[]<f>{v}:\n[]<g>{v}:\n[]<h>{v}:\n[]<i>{v}:\n',
      ),
    /too many tagged lanes/,
  )
})

test('decodeLines tolerates blank lines and a segment left open at EOF', async () => {
  assert.deepEqual(await collect('\n[|]{id|name}:\n1|Ada\n\n2|Linus\n'), [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Linus' },
  ])
})

test('decodeLines reads an async iterable whose chunks split mid-line', async () => {
  async function* chunks() {
    yield '[]{id,na'
    yield 'me}:\n1,Ada\n2,Li'
    yield 'nus\n[=2]\n'
  }

  assert.deepEqual(await collect(chunks()), [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Linus' },
  ])
})

test('TOONL cursors preserve split UTF-8, CRLF, long anchors and a final unterminated row', async () => {
  const header = '[]{id,note}:\r\n'
  const note = '💾'.repeat(48)
  const prefix = `${header}1,${note}\r\n`
  const bytes = Buffer.from(prefix + '2,終')
  const chunks = Array.from(bytes.keys(), i => bytes.subarray(i, i + 1))
  for (const source of [bytes, chunks, bytes.toString()]) {
    const reader = new ToonlReader(source)
    const iter = reader[Symbol.asyncIterator]()
    assert.deepEqual((await iter.next()).value, { id: 1, note })
    const cursor = reader.cursor
    assert.equal(cursor.activeHeaderLine, header)
    assert.equal(cursor.byteOffset, Buffer.byteLength(prefix))
    assert.ok(Buffer.byteLength(cursor.anchor.bytes) <= 64)
    const resumed = new ToonlReader(bytes, { cursor })[Symbol.asyncIterator]()
    assert.deepEqual((await resumed.next()).value, { id: 2, note: '終' })
    assert.equal((await resumed.next()).done, true)
    assert.deepEqual((await iter.next()).value, { id: 2, note: '終' })
    assert.equal(reader.cursor.byteOffset, bytes.length)
    assert.equal((await iter.next()).done, true)
  }
})

test('TOONL streams preserve eight interleaved lanes through 16,384 rows and reject bad tails', async () => {
  const writer = encodeToonlLines()
  const rows = 16_384
  async function* batches() {
    for (let start = 0; start < rows; start += 256) {
      let chunk = ''
      for (let id = start; id < start + 256; id++) {
        const lane = id % 8
        const row = id % 17 ? { id, lane, label: 'x,y' } : { lane, label: 'x,y', id }
        chunk += writer.pushTagged(String(lane), row)
      }
      yield Buffer.from(chunk)
    }
    yield '0:broken\n'
  }
  const reader = decodeLines(batches())
  for (let id = 0; id < rows; id++) {
    assert.deepEqual((await reader.next()).value, { id, lane: id % 8, label: 'x,y' })
  }
  await assert.rejects(reader.next(), { line: rows + 9, reason: 'row arity mismatch' })
})

test('decodeLines validates each segment trailer against the rows it saw', async () => {
  // `assert.rejects` resolves to nothing, so capture the error to inspect its line.
  let error
  try {
    await collect('[]{id,name}:\n1,Ada\n[=2]\n')
  } catch (rejection) {
    error = rejection
  }

  assert.ok(error instanceof ToonlError)
  assert.equal(error.line, 3)
  assert.equal(error.reason, 'trailer count mismatch')
})

test('decodeLines accepts matching continuation headers and rejects mismatches', async () => {
  assert.deepEqual(await collect('[]{id,name}:\n1,Ada\n[~]{id,name}:\n2,Linus\n[=2]\n'), [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Linus' },
  ])

  await assert.rejects(
    () => collect('[]{id,name}:\n1,Ada\n[~]{id,role}:\n2,dev\n'),
    /continuation header mismatch/,
  )
})

test('ToonlReader resumes from a serialized cursor', async () => {
  const stream = '[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n'
  const reader = new ToonlReader(stream)
  const iterator = reader[Symbol.asyncIterator]()

  assert.deepEqual((await iterator.next()).value, { id: 1, name: 'Ada' })
  const persisted = JSON.stringify(reader.cursor)
  const restored = JSON.parse(persisted)

  const resumed = []
  for await (const record of new ToonlReader(stream, { cursor: restored })) {
    resumed.push(record)
  }

  assert.deepEqual(resumed, (await collect(stream)).slice(1))
})

test('ToonlReader counts the UTF-8 BOM in byte offsets even across chunk boundaries', async () => {
  const bytes = Buffer.from('\uFEFF[]{id}:\n1\n2\n')
  const chunks = Array.from(bytes.keys(), i => bytes.subarray(i, i + 1))
  for (const source of [bytes, chunks, bytes.toString()]) {
    const reader = new ToonlReader(source)
    const iter = reader[Symbol.asyncIterator]()
    assert.deepEqual((await iter.next()).value, { id: 1 })
    assert.equal(reader.cursor.byteOffset, 13)
    assert.equal(reader.cursor.activeHeaderLine, '[]{id}:\n')
    assert.deepEqual(reader.cursor.anchor, { byteOffset: 11, bytes: '1\n' })
    const resumed = new ToonlReader(bytes, { cursor: reader.cursor })[Symbol.asyncIterator]()
    assert.deepEqual((await resumed.next()).value, { id: 2 })
    assert.equal((await resumed.next()).done, true)
  }
})

test('ToonlReader can resume a header ending in a bare CR at EOF', async () => {
  const header = '[]{x}:\r'
  const reader = new ToonlReader(header)
  assert.equal((await reader[Symbol.asyncIterator]().next()).done, true)
  assert.equal(reader.cursor.activeHeaderLine, header)
  const resumed = new ToonlReader(header + '\n1\n', { cursor: reader.cursor })[Symbol.asyncIterator]()
  assert.deepEqual((await resumed.next()).value, { x: 1 })
})

test('ToonlReader restores mixed lanes and the latest tagged schema from legacy cursors', async () => {
  const input = '\uFEFF[]<b>{z}:\r\n[]{x}:\n[]<a>{old}:\na:0\n[]<a>{y}:\n1\na:2\nb:3\n4\n[=2]\n'
  const reader = new ToonlReader(input)
  const iter = reader[Symbol.asyncIterator]()
  assert.deepEqual((await iter.next()).value, { old: 0 })
  assert.deepEqual((await iter.next()).value, { x: 1 })
  const { byteOffset, activeHeaderLine, rowsSinceHeader } = reader.cursor
  for (const cursor of [JSON.parse(JSON.stringify(reader.cursor)), { byteOffset, activeHeaderLine, rowsSinceHeader }]) {
    const resumed = []
    for await (const row of new ToonlReader(Buffer.from(input), { cursor })) resumed.push(row)
    assert.deepEqual(resumed, [{ y: 2 }, { z: 3 }, { x: 4 }])
  }
})

test('an anonymous tail can be followed by a tagged append on the next resume', async () => {
  const prefix = '[]<a>{y}:\n[]{x}:\n1\n'
  const first = new ToonlReader(prefix)
  await first[Symbol.asyncIterator]().next()
  const tail = new ToonlReader(Buffer.from(prefix + '2\n'), { cursor: first.cursor })
  assert.deepEqual((await tail[Symbol.asyncIterator]().next()).value, { x: 2 })
  const append = new ToonlReader(Buffer.from(prefix + '2\na:3\n'), { cursor: tail.cursor })
  assert.deepEqual((await append[Symbol.asyncIterator]().next()).value, { y: 3 })
})

test('ToonlReader resumes across continuation headers', async () => {
  const stream = '[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n'
  const reader = new ToonlReader(stream)
  const iterator = reader[Symbol.asyncIterator]()

  await iterator.next()
  await iterator.next()

  const resumed = []
  for await (const record of new ToonlReader(stream, { cursor: reader.cursor })) {
    resumed.push(record)
  }
  assert.deepEqual(resumed, [{ id: 3, name: 'Grace' }])
})

test('ToonlReader reports cursor invalidation distinctly', async () => {
  const stream = '[]{id,name}:\n1,Ada\n2,Linus\n'
  const reader = new ToonlReader(stream)
  const iterator = reader[Symbol.asyncIterator]()
  await iterator.next()

  await assert.rejects(
    () => collect(new ToonlReader(stream, { cursor: { byteOffset: 999, activeHeaderLine: '[]{id,name}:\n', rowsSinceHeader: 0 } })),
    (error) => error instanceof ToonlCursorInvalidationError && error.condition === 'truncated',
  )

  const rewritten = stream.replace('1,Ada', '9,Ada')
  await assert.rejects(
    () => collect(new ToonlReader(rewritten, { cursor: reader.cursor })),
    (error) => error instanceof ToonlCursorInvalidationError && error.condition === 'anchor-mismatch',
  )
})

test('decodeLines rejects rows before a header and reserved list prefixes', async () => {
  await assert.rejects(() => collect('1,Ada\n'), /row before header/)
  await assert.rejects(() => collect('[]{id,name}:\n- 1,Ada\n'), /reserved line prefix/)
  await assert.rejects(() => collect('[]{id,name}:\n1,Ada,extra\n'), /row arity mismatch/)
})

test('encodeToonlLines writes the header lazily and rotates on a schema change', () => {
  const emitter = encodeToonlLines()

  assert.equal(emitter.push({ id: 1, name: 'Ada' }), '[]{id,name}:\n1,Ada\n')
  assert.equal(emitter.push({ id: 2, name: 'Linus' }), '2,Linus\n')
  // A new field list closes the open segment and opens the next one.
  assert.equal(
    emitter.push({ id: 3, name: 'Grace', role: 'ops' }),
    '[=2]\n[]{id,name,role}:\n3,Grace,ops\n',
  )
  assert.equal(emitter.end(), '[=1]\n')
  assert.equal(emitter.end(), '')
})

test('encodeToonlLines canonicalizes shuffled field order per record shape', () => {
  assert.equal(
    encodeRecords([
      { id: 1, name: 'Ada' },
      { name: 'Linus', id: 2 },
    ]),
    '[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n',
  )
})

test('encodeToonlLines can leave the stream trailer-free', () => {
  assert.equal(
    encodeRecords([{ id: 1 }, { id: 2 }], { trailer: false }),
    '[]{id}:\n1\n2\n',
  )
  assert.equal(
    encodeRecords([{ id: 1 }, { id: 2 }], { delimiter: '|' }),
    '[|]{id}:\n1\n2\n[=2]\n',
  )
})

test('encodeToonlLines emits continuation headers only when configured', () => {
  const records = [
    { id: 1, name: 'Ada' },
    { id: 2, name: 'Linus' },
    { id: 3, name: 'Grace' },
  ]

  assert.equal(encodeRecords(records), '[]{id,name}:\n1,Ada\n2,Linus\n3,Grace\n[=3]\n')
  assert.equal(
    encodeRecords(records, { continuationEveryRows: 2 }),
    '[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n',
  )

  const encoder = new ToonlEncoder(',', ['id', 'name'])
  encoder.setContinuationEveryRows(2)
  encoder.pushRow({ id: 1, name: 'Ada' })
  encoder.pushRow({ id: 2, name: 'Linus' })
  encoder.pushRow({ id: 3, name: 'Grace' })
  assert.equal(encoder.finish(), '[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n')
})

test('byte cadence counts encoded bytes instead of UTF-16 units', () => {
  const rows = [{ x: 'é' }, { x: 'z' }]
  const expected = '[]{x}:\né\n[~]{x}:\nz\n[=2]\n'
  const options = { continuationEveryBytes: 3 }
  assert.equal(encodeRecords(rows, options), expected)
  const encoder = new ToonlEncoder(',', ['x'], options)
  for (const row of rows) encoder.pushRow(row)
  assert.equal(encoder.finish(), expected)
})

test('explicit lane declarations do not replace the first record order for a shape', () => {
  const writer = encodeToonlLines()
  assert.equal(writer.pushTagged('log', { a: 1, b: 2 }), '[]<log>{a,b}:\nlog:1,2\n')
  assert.equal(writer.declareLane('log', ['b', 'a']), '[]<log>{b,a}:\n')
  assert.equal(writer.pushTagged('log', { b: 3, a: 4 }), '[]<log>{a,b}:\nlog:4,3\n')
  assert.throws(() => writer.pushTagged('log', { a: [], b: 5 }), /flat objects/)
  assert.equal(writer.pushTagged('log', { a: 6, b: 7 }), 'log:6,7\n')
})

test('encodeToonlLines output decodes back to the records it was given', async () => {
  const records = [
    { id: 1, name: 'Ada', active: true },
    { id: 2, name: 'Linus', active: false },
    { id: 3, name: 'Grace', active: true, role: 'ops' },
  ]

  assert.deepEqual(await collect(encodeRecords(records)), records)
})

test('encodeToonlLines interleaves tagged lanes and canonicalizes each lane shape', async () => {
  const emitter = encodeToonlLines()
  let output = ''

  output += emitter.pushTagged('req', { method: 'GET', path: '/health', status: 200 })
  output += emitter.pushTagged('metric', { name: 'cpu', value: 0.42 })
  output += emitter.pushTagged('req', { status: 401, path: '/login', method: 'POST' })
  output += emitter.pushTagged('metric', { value: 0.55, name: 'cpu' })

  assert.equal(
    output + emitter.end(),
    '[]<req>{method,path,status}:\n' +
      'req:GET,/health,200\n' +
      '[]<metric>{name,value}:\n' +
      'metric:cpu,0.42\n' +
      'req:POST,/login,401\n' +
      'metric:cpu,0.55\n',
  )
  assert.deepEqual(await collect(output), [
    { method: 'GET', path: '/health', status: 200 },
    { name: 'cpu', value: 0.42 },
    { method: 'POST', path: '/login', status: 401 },
    { name: 'cpu', value: 0.55 },
  ])
})

test('encodeToonlLines rejects the ninth tagged lane before producing bytes', () => {
  const emitter = encodeToonlLines()
  let output = ''
  for (const tag of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
    output += emitter.pushTagged(tag, { v: tag })
  }

  assert.throws(() => emitter.pushTagged('i', { v: 'i' }), /too many tagged lanes/)
  assert.equal(output.includes('[]<i>{v}:'), false)
})

test('encodeToonlLines rejects rows TOONL cannot represent', () => {
  const emitter = encodeToonlLines()

  assert.throws(() => emitter.push({ id: 1, tags: ['a'] }), /TOONL rows must be flat objects/)
  assert.throws(() => emitter.push({}), /TOONL output requires object rows/)
  assert.throws(() => emitter.push([1, 2]), /TOONL output requires object rows/)
})

test('ToonlEncoder validates its delimiter, fields and row arity', () => {
  assert.throws(() => new ToonlEncoder(';', ['id']), /invalid header delimiter/)
  assert.throws(() => new ToonlEncoder(',', []), /TOONL header requires fields/)

  const encoder = new ToonlEncoder(',', ['id', 'name'])
  assert.throws(() => encoder.pushRawRow(['1']), /row arity mismatch/)
  assert.throws(() => encoder.pushRow({ id: 1 }), /TOONL output schema changed/)

  encoder.pushRow({ id: 1, name: 'Ada' })
  assert.equal(encoder.rowCount, 1)
  assert.equal(encoder.finish(), '[]{id,name}:\n1,Ada\n[=1]\n')
})

test('parseStream keeps raw cells; parseRecords decodes them', () => {
  const stream = '[]{id,msg}:\n1,"disk full"\n[=1]\n'

  assert.deepEqual(parseStream(stream), [
    { delimiter: ',', fields: ['id', 'msg'], rows: [['1', '"disk full"']] },
  ])
  assert.deepEqual(parseRecords(stream), [{ id: 1, msg: 'disk full' }])
})

test('closeTransform emits one canonical TOON document per segment', () => {
  assert.deepEqual(closeTransform('[]{id,name}:\n1,Ada\n[=1]\n[|]{id|name}:\n2|Linus\n[=1]\n'), [
    '[1]{id,name}:\n  1,Ada\n',
    '[1|]{id|name}:\n  2|Linus\n',
  ])
})

test('closeTransformInterleaved preserves tagged row runs', () => {
  const stream =
    '[]<req>{method,path,status}:\n[]<metric>{name,value}:\nreq:GET,/health,200\nmetric:cpu,0.42\nreq:POST,/login,401\n'

  assert.deepEqual(closeTransform(stream), [
    '[2]{method,path,status}:\n  GET,/health,200\n  POST,/login,401\n',
    '[1]{name,value}:\n  cpu,0.42\n',
  ])
  assert.deepEqual(closeTransformInterleaved(stream), [
    '[1]{method,path,status}:\n  GET,/health,200\n',
    '[1]{name,value}:\n  cpu,0.42\n',
    '[1]{method,path,status}:\n  POST,/login,401\n',
  ])
})

test('closeTransformInterleaved keeps anonymous streams byte-identical to closeTransform', () => {
  const stream = '[]{id,name}:\n1,Ada\n[=1]\n[|]{id|name}:\n2|Linus\n[=1]\n'

  assert.deepEqual(closeTransformInterleaved(stream), closeTransform(stream))
})

test('Web Streams decode and encode TOONL records with schema rotation', async () => {
  const chunks = new ReadableStream({
    start(controller) {
      controller.enqueue('[]{id,na')
      controller.enqueue(new TextEncoder().encode('me}:\n1,Ada\n[=1]\n[]{id,name,role}:\n'))
      controller.enqueue('2,Linus,dev\n[=1]\n')
      controller.close()
    },
  })

  const encoded = chunks
    .pipeThrough(ToonlDecodeStream())
    .pipeThrough(
      recordTransform((record) => {
        if (record.id === 1) {
          return undefined
        }
        return { id: record.id, name: record.name, role: record.role }
      }),
    )

  assert.equal(await readableText(encoded), '[]{id,name,role}:\n2,Linus,dev\n[=1]\n')
})

test('JsonlToToonl and ToonlToJsonl bridge line streams in constant memory', async () => {
  const jsonl = ['{"id":1,"name":"Ada"}\n{"id":2,"name":"Linus","role":"dev"}\n']
  const toonl = await readableText(
    streamOf(jsonl).pipeThrough(JsonlToToonl()).pipeThrough(ToonlDecodeStream()).pipeThrough(ToonlEncodeStream()),
  )

  assert.equal(toonl, '[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n')
  assert.equal(
    await readableText(streamOf([toonl]).pipeThrough(ToonlToJsonl())),
    '{"id":1,"name":"Ada"}\n{"id":2,"name":"Linus","role":"dev"}\n',
  )
})

test('document bridge helpers convert whole JSON and TOON documents', () => {
  const toon = jsonToToon('{"users":[{"id":1,"name":"Ada"}]}')

  assert.equal(toon, 'users[1]{id,name}:\n  1,Ada')
  assert.equal(toonToJson(toon), '{"users":[{"id":1,"name":"Ada"}]}')
})

test('node subpath reads and writes TOONL files as record streams', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'toon-node-'))
  const path = join(directory, 'records.toonl')

  try {
    await writeToonlFile(path, [
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Linus', role: 'dev' },
    ])

    assert.equal(
      readFileSync(path, 'utf8'),
      '[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n',
    )

    const records = []
    for await (const record of readToonlFile(path)) {
      records.push(record)
    }
    assert.deepEqual(records, [
      { id: 1, name: 'Ada' },
      { id: 2, name: 'Linus', role: 'dev' },
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('writeToonlFile writes an empty file for an empty record stream', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'toon-node-'))
  const path = join(directory, 'empty.toonl')

  try {
    await writeToonlFile(path, [])

    assert.equal(readFileSync(path, 'utf8'), '')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('writeToonlFile destroys the writer when the record stream throws', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'toon-node-'))
  const path = join(directory, 'broken.toonl')

  async function* failing() {
    yield { id: 1 }
    throw new Error('record source failed')
  }

  try {
    await assert.rejects(writeToonlFile(path, failing()), /record source failed/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
