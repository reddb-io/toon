import assert from 'node:assert/strict'
import test from 'node:test'

import { decode, encode, encodeLines } from '../dist/index.js'

test('flat rows follow header order and keep their own cells in adjacent tables', () => {
  const rows = [
    { id: 1, label: 'left|right', ok: true },
    { ok: false, label: '', id: 2 },
    { label: null, id: 3, ok: null },
  ]
  const data = { rows, next: [{ note: 'a' }, { note: 'b' }] }
  const keyed = { a: rows[0], 'b:c': rows[1], c: rows[2] }
  const lines = [
    'rows[3|]{id|label|ok}:',
    '  1|"left|right"|true',
    '  2|""|false',
    '  3|null|null',
    'next[2|]{note}:',
    '  a',
    '  b',
  ]
  for (const profile of ['canonical', 'reddb']) {
    const options = { profile, delimiter: '|' }
    const saved = encodeLines(data, options)
    const wire = encode(keyed, options)
    assert.equal(wire, [
      '[3:|]{id|label|ok}:',
      '  a: 1|"left|right"|true',
      '  "b:c": 2|""|false',
      '  c: 3|null|null',
    ].join('\n'))
    assert.deepEqual(decode(wire, options), keyed)
    assert.deepEqual([...saved], lines)
    assert.equal(encode(data, options), lines.join('\n'))
  }
})

test('an inherited name cannot fill a missing table column', () => {
  const rows = [{ id: 1, toString: 'own' }, { id: 2, other: 'value' }]
  const wire = encode(rows)
  assert.equal(wire, '[2]:\n  - id: 1\n    toString: own\n  - id: 2\n    other: value')
  assert.deepEqual(decode(wire), rows)
})

test('Map keys must be valid Unicode after string conversion', () => {
  for (const key of ['a\ud800', '\udfff', { toString: () => 'key\ud800' }]) {
    assert.throws(() => encode({ values: new Map([[key, 1]]) }), {
      name: 'TypeError',
      message: /object key containing an unpaired surrogate/,
    })
  }

  const key = 'face\ud83d\ude03'
  const wire = encode(new Map([[key, 1], [2, true]]))
  assert.deepEqual(decode(Buffer.from(wire).toString()), { [key]: 1, 2: true })
})

test('first fields in mixed lists keep table, keyed, matrix and child row indentation', () => {
  const input = [
    { people: [{ id: 1, name: 'A' }, { id: 2, name: 'B' }], done: true },
    { users: { ada: { id: 3 }, bob: { id: 4 } }, count: 2 },
    { matrix: [[1, 2], [3, 4]], tag: 'x' },
    { groups: [{ k: 1, items: [{ a: 1 }, { a: 2 }] }, { k: 2, items: [] }] },
    null,
  ]
  const wire = encode(input, { objectArrayColumns: true, delimiter: '|' })
  assert.equal(wire, [
    '[5|]:',
    '  - people[2|]{id|name}:',
    '      1|A',
    '      2|B',
    '    done: true',
    '  - users[2:|]{id}:',
    '      ada: 3',
    '      bob: 4',
    '    count: 2',
    '  - matrix[2|]:',
    '      - [2|]: 1|2',
    '      - [2|]: 3|4',
    '    tag: x',
    '  - groups[2|]{k|items{a}}:',
    '      1|2',
    '        1',
    '        2',
    '      2|0',
    '  - null',
  ].join('\n'))
  assert.deepEqual(decode(wire), input)
})

test('decode canonicalizes every negative-zero spelling to positive zero', () => {
  const decoded = decode('values[3]: -0,-0.0,-0e2')

  assert.deepEqual(decoded, { values: [0, 0, 0] })
  assert.ok(decoded.values.every((value) => !Object.is(value, -0)))
})

test('replacer filters object properties and compacts array elements', () => {
  const input = {
    users: [
      { name: 'Ada', password: 'one', enabled: true },
      { name: 'Bob', password: 'two', enabled: false },
    ],
  }
  const replacer = (key, value) => {
    if (key === 'password') return undefined
    if (value?.enabled === false) return undefined
    return value
  }

  assert.deepEqual(decode(encode(input, { replacer })), {
    users: [{ name: 'Ada', enabled: true }],
  })
})

test('replacer transforms primitives and replacement containers recursively', () => {
  const replacer = (key, value, path) => {
    if (path.length === 1 && key === 'user') return { ...value, role: 'admin' }
    if (typeof value === 'string') return value.toUpperCase()
    return value
  }

  assert.deepEqual(decode(encode({ user: { name: 'Ada' } }, { replacer })), {
    user: { name: 'ADA', role: 'ADMIN' },
  })
})

test('replacer receives root, object, and array paths with JSON-style keys', () => {
  const calls = []
  encode({ rows: [{ value: 1 }] }, {
    replacer(key, value, path) {
      calls.push({ key, path: [...path] })
      return value
    },
  })

  assert.deepEqual(calls, [
    { key: '', path: [] },
    { key: 'rows', path: ['rows'] },
    { key: '0', path: ['rows', 0] },
    { key: 'value', path: ['rows', 0, 'value'] },
  ])
})

test('undefined from the root replacer preserves the root value', () => {
  const wire = encode({ name: 'Ada' }, {
    replacer(key, value, path) {
      return path.length === 0 ? undefined : value
    },
  })

  assert.deepEqual(decode(wire), { name: 'Ada' })
})

test('toJSON normalization runs before the replacer', () => {
  const seen = []
  const wire = encode({ created: new Date('2025-01-02T03:04:05.000Z') }, {
    replacer(key, value) {
      if (key === 'created') seen.push(value)
      return value
    },
  })

  assert.deepEqual(seen, ['2025-01-02T03:04:05.000Z'])
  assert.deepEqual(decode(wire), { created: '2025-01-02T03:04:05.000Z' })
})

test('replacer-created __proto__ properties remain ordinary own properties', () => {
  const replacement = {}
  Object.defineProperty(replacement, '__proto__', { value: 7, enumerable: true })
  const decoded = decode(encode({ payload: null }, {
    replacer(key, value) {
      return key === 'payload' ? replacement : value
    },
  }))

  assert.equal(Object.prototype.hasOwnProperty.call(decoded.payload, '__proto__'), true)
  assert.equal(decoded.payload.__proto__, 7)
})

test('long quoted values preserve TOON escapes and Unicode at the string length boundary', () => {
  for (const length of [61, 62, 63, 64, 65, 4096]) {
    const prefix = 'x'.repeat(length)
    for (const [value, wire] of [
      ['\n', '\\n'],
      ['\b\f', '\\u0008\\u000c'],
      ['\t\r\n\\"', '\\t\\r\\n\\\\\\"'],
      ['\u{1f980}\u2028\u0000', '\u{1f980}\u2028\\u0000'],
    ]) {
      const doc = { result: { text: prefix + value } }
      const expected = 'result:\n  text: "' + prefix + wire + '"'
      assert.equal(encode(doc), expected)
      assert.deepEqual(decode(expected), doc)
    }
    assert.throws(() => encode(prefix + '\ud800'), /unpaired surrogate/)
  }
})

test('long tokens reject JSON-only escapes and retain positioned TOON errors', () => {
  const prefix = 'z'.repeat(1024)
  for (const tail of ['\\b', '\\f', '\\/', '\\uD800', '\\ud800\\udc00', '\\q', '"junk']) {
    const source = '  text: "' + prefix + tail + '"'
    assert.throws(() => decode('result:\n' + source), {
      reason: 'invalid quoted string', line: 2, source,
    })
  }
  assert.equal(decode('"' + prefix + '\\u0041"'), prefix + 'A')
  assert.equal(decode('"' + prefix + '\t"'), prefix + '\t')
})
