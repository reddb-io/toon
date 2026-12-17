import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { createRequire } from 'node:module'

const pkgRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const readJson = (rel) => JSON.parse(readFileSync(path.join(pkgRoot, rel), 'utf8'))

const manifest = readJson('package.json')
const toonGrammar = readJson('syntaxes/toon.tmLanguage.json')
const toonlGrammar = readJson('syntaxes/toonl.tmLanguage.json')
const injectionGrammar = readJson('syntaxes/toon-markdown-injection.tmLanguage.json')
const grammars = { toonGrammar, toonlGrammar, injectionGrammar }

test('4.4 TextMate scopes keep quoted keys, nested fields and delimiters in context', async () => {
  const require = createRequire(import.meta.url)
  const onig = require('vscode-oniguruma')
  const { Registry } = require('vscode-textmate')
  await onig.loadWASM(readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm')))
  const registry = new Registry({
    onigLib: Promise.resolve({
      createOnigScanner: patterns => new onig.OnigScanner(patterns),
      createOnigString: s => new onig.OnigString(s),
    }),
    loadGrammar: async scope => scope === 'source.toon' ? toonGrammar : null,
  })
  const grammar = await registry.loadGrammar('source.toon')
  function check(source, token, scope) {
    let stack
    const lines = source.split('\n')
    const last = lines.at(-1)
    for (const line of lines.slice(0, -1)) stack = grammar.tokenizeLine(line, stack).ruleStack
    const actual = grammar.tokenizeLine(last, stack).tokens.map(t => [
      last.slice(t.startIndex, t.endIndex), t.scopes.at(-1),
    ])
    assert.ok(actual.some(([s, name]) => s === token && name === scope + '.toon'),
      JSON.stringify({ source, token, scope, actual }))
  }
  for (const [line, key] of [['-  key[1]: x', 'key'], ['n\u00a0[1]: y', 'n\u00a0'],
    ['a\t: 1', 'a\t'], ['foo-bar: 1', 'foo-bar'], ['a:b[2]: x', 'a']]) {
    check(line, key, 'entity.name.tag.key')
  }
  check('"a:b"[2]: 1,2', '"a:b"', 'entity.name.tag.key.quoted')
  check('a[1]{n{"x,y",z}}:', '"x,y"', 'variable.parameter.field.quoted')
  check('[2:|]{a|b}:', 'b', 'variable.parameter.field')
  check('m[1:]{v}:\n  : 4', ':', 'punctuation.separator.key-value')
  check(': 1', ':', 'punctuation.separator.key-value')
  check('a:30', '30', 'constant.numeric')
  check('a:true', 'true', 'constant.language')
  for (const n of ['1e5', '-0']) check('n[4]: 1e5,-0,.5,05', n, 'constant.numeric')
  for (const s of ['05', '.5']) check('n[4]: 1e5,-0,.5,05', s, 'string.unquoted')
  check('n: +1', '+1', 'string.unquoted')
  check('a[2:]{x}', 'a[2:]{x}', 'string.unquoted')
  check('n: a,b|c', 'a,b|c', 'string.unquoted')
  check('x[2|]: a,b|c', 'a,b', 'string.unquoted')
  check('- t[1|]{a|b}:\n    x,y|z', 'x,y', 'string.unquoted')
  check('- t[1|]{a|b}:\n    x|y\n  k: a|b', 'a|b', 'string.unquoted')
  check('tags[1]: []', '[]', 'string.unquoted')
  check('- []', '[]', 'constant.language.empty-array')
  check('name: "a # b"', 'a # b', 'string.quoted.double')
  check('note: x #tag', 'x #tag', 'string.unquoted')
  check('k: "\\u00e9"', '\\u00e9', 'constant.character.escape')
  for (const line of ['k: "\\/"', '"a\\/b": 1']) {
    check(line, '\\/', 'invalid.illegal.unrecognized-string-escape')
  }
  registry.dispose()
})

// TextMate grammars run on Oniguruma. The two language grammars stick to the
// JS-compatible subset so `new RegExp` doubles as a syntax smoke test; the
// markdown injection grammar uses two Oniguruma-only constructs that this
// strips before compiling (the \G anchor and `(?i:` modifier groups).
const jsCompilable = (source) => source.replaceAll('\\G', '').replaceAll('(?i:', '(?:')

function* walkRules(node, trail = '$') {
  if (Array.isArray(node)) {
    for (const [i, item] of node.entries()) yield* walkRules(item, `${trail}[${i}]`)
    return
  }
  if (node === null || typeof node !== 'object') return
  yield { rule: node, trail }
  for (const key of ['patterns', 'repository', 'captures', 'beginCaptures', 'endCaptures']) {
    if (key in node) yield* walkRules(node[key], `${trail}.${key}`)
  }
  if (node.repository === undefined && node.patterns === undefined) {
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') yield* walkRules(value, trail)
    }
  }
}

const rx = (grammar, key, field = 'match') => {
  // In the grammar, the line and list rules consume this prefix before \G.
  const rule = grammar.repository[key]
  assert.ok(rule, `repository entry ${key} exists`)
  assert.ok(rule[field], `repository entry ${key} has a ${field} regex`)
  return new RegExp(jsCompilable(rule[field].replace('\\G', '^[ \\t]*(?:- +)?')))
}

test('every grammar regex compiles as a JS RegExp after Oniguruma stripping', () => {
  for (const [name, grammar] of Object.entries(grammars)) {
    for (const { rule, trail } of walkRules(grammar)) {
      for (const field of ['match', 'begin', 'end', 'while']) {
        if (typeof rule[field] !== 'string') continue
        assert.doesNotThrow(
          () => new RegExp(jsCompilable(rule[field])),
          `${name} ${trail}.${field}: ${rule[field]}`
        )
      }
    }
  }
})

test('every #include resolves to a repository entry or a known scope', () => {
  const externalScopes = new Set(['source.toon', 'source.toonl'])
  for (const [name, grammar] of Object.entries(grammars)) {
    const repositoryKeys = new Set(Object.keys(grammar.repository ?? {}))
    for (const { rule, trail } of walkRules(grammar)) {
      if (typeof rule.include !== 'string') continue
      if (rule.include.startsWith('#')) {
        assert.ok(
          repositoryKeys.has(rule.include.slice(1)),
          `${name} ${trail}: unresolved include ${rule.include}`
        )
      } else {
        assert.ok(externalScopes.has(rule.include), `${name} ${trail}: unknown scope ${rule.include}`)
      }
    }
  }
})

test('manifest wires languages, grammars, and configurations consistently', () => {
  const languages = manifest.contributes.languages
  assert.deepEqual(languages.map((l) => l.id).sort(), ['toon', 'toonl'])
  // TOON v4.1 §5.1 adds full-line `#` comment lines; TOONL keeps no comment syntax.
  const lineCommentByLanguage = { toon: '#', toonl: undefined }
  for (const language of languages) {
    assert.ok(existsSync(path.join(pkgRoot, language.configuration)), language.configuration)
    const configuration = readJson(language.configuration)
    assert.equal(
      configuration.comments?.lineComment,
      lineCommentByLanguage[language.id],
      `${language.id} line comment`
    )
  }
  const grammarEntries = manifest.contributes.grammars
  for (const entry of grammarEntries) {
    assert.ok(existsSync(path.join(pkgRoot, entry.path)), entry.path)
    const grammar = readJson(entry.path)
    assert.equal(grammar.scopeName, entry.scopeName, entry.path)
  }
  const byLanguage = Object.fromEntries(grammarEntries.filter((g) => g.language).map((g) => [g.language, g.scopeName]))
  assert.deepEqual(byLanguage, { toon: 'source.toon', toonl: 'source.toonl' })
  const injection = grammarEntries.find((g) => g.injectTo)
  assert.deepEqual(injection.injectTo, ['text.html.markdown'])
  const languageIds = new Set(languages.map((l) => l.id))
  for (const id of Object.values(injection.embeddedLanguages)) {
    assert.ok(languageIds.has(id), `embedded language ${id} is declared`)
  }
})

test('toon: array headers match every header shape from the specs', () => {
  const header = rx(toonGrammar, 'array-header', 'begin')
  const matching = [
    'users[2]{id,name,active}:',
    'items[3]: apple,banana,cherry',
    '[2]{id,name}:',
    '[2]:',
    '"my-key"[3]: a,b,c',
    'piped[2|]{name|status}:',
    'data[2\t]{id\tvalue}:',
    '  - [2]: 1,2',
    '- items[2]{id,qty}:',
    'orders[2]{id,customer{name,country},total}:',
    'shipment[2]{id,tags[;],quantity}:',
    'grid[2|]{values[3|]}:',
    'fulfilment[2|]{id|customer|items{sku|quantity}}:',
    'common[6|]{tenant|seq}:',
    'legacy[0]:'
  ]
  for (const line of matching) assert.ok(header.test(line), `header matches: ${line}`)
  const nonMatching = ['key: value', '1,Alice,true', 'people{first,last}:', '[]']
  for (const line of nonMatching) assert.ok(!header.test(line), `header rejects: ${line}`)
})

test('toon: v4.4 full-line comment lines (§5.1) match, mid-line # is content', () => {
  const comment = rx(toonGrammar, 'comment')
  for (const line of ['#', '# a note', '#no space', '   # indented with spaces', '    #']) {
    assert.ok(comment.test(line), `comment matches: ${JSON.stringify(line)}`)
  }
  // A `#` anywhere other than the first non-space position is ordinary content,
  // and only spaces (never a tab) may precede the `#`.
  for (const line of ['key: value # not a comment', 'motto: "a # b"', '\t# tab-indented is not a comment', ' x # trailing']) {
    assert.ok(!comment.test(line), `comment rejects: ${JSON.stringify(line)}`)
  }
})

test('toon: v4.4 keyed tabular headers (§9.5) match, plain array headers do not', () => {
  const keyedTabular = rx(toonGrammar, 'keyed-tabular-header')
  for (const line of [
    'users[2:]{id,name}:',
    '[3:]{a,b}:',
    'byId[2:|]{name|active}:',
    'metrics[4:\t]{name\tvalue}:',
    '"odd key"[2:]{a,b}:',
    'orders[2:]{id,customer{name,country},total}:',
    'empty[0:]{f}:',
    '- rows[2:]{id,qty}:'
  ]) {
    assert.ok(keyedTabular.test(line), `keyed-tabular matches: ${line}`)
  }
  for (const line of [
    'users[2]{id,name}:', // plain tabular array header, not keyed
    'people{first,last}:', // Extension 2 keyed-map collapse, no [N] segment
    'key[2:]:', // keyed header requires a field list
    'bad[2|:]{a}:', // colon must sit immediately after the length
    'lead[03:]{a}:', // leading-zero length is malformed
    'key: value'
  ]) {
    assert.ok(!keyedTabular.test(line), `keyed-tabular rejects: ${line}`)
  }
})

test('toon: v4.4 nested field groups (§9.3) match inside tabular and keyed headers', () => {
  const arrayHeader = rx(toonGrammar, 'array-header', 'begin')
  const keyedTabular = rx(toonGrammar, 'keyed-tabular-header')
  // A field entry may carry its own braced field list, to any depth.
  assert.ok(arrayHeader.test('orders[2]{id,customer{name,country},total}:'))
  assert.ok(arrayHeader.test('deep[1]{a{b{c,d}}}:'))
  assert.ok(keyedTabular.test('byId[2:]{id,customer{name,country},total}:'))
  // The recursive field-list tokenizer must accept nested braces without throwing.
  const fieldList = toonGrammar.repository['field-list']
  assert.ok(fieldList && Array.isArray(fieldList.patterns), 'field-list is a recursive pattern set')
})

test('toon: keyed-map collapse headers (Extension 2) match', () => {
  const keyedMap = rx(toonGrammar, 'keyed-map-header')
  for (const line of ['people{first,last}:', 'map{|id|name}:', '"odd key"{a,b}:']) {
    assert.ok(keyedMap.test(line), `keyed-map matches: ${line}`)
  }
  for (const line of ['users[2]{id,name}:', 'key: value', 'joe: Joe,Schmoe']) {
    assert.ok(!keyedMap.test(line), `keyed-map rejects: ${line}`)
  }
})

test('toon: key-value lines match, headers and rows do not', () => {
  const keyValue = rx(toonGrammar, 'key-value')
  for (const line of ['id: 123', 'server.host: localhost', 'config:', '"my key": 1', 'joe: Joe,Schmoe']) {
    assert.ok(keyValue.test(line), `key-value matches: ${line}`)
  }
  for (const line of ['users[2]:', '1,Alice,true', '95,87,92']) {
    assert.ok(!keyValue.test(line), `key-value rejects: ${line}`)
  }
})

test('toon: numbers follow the canonical form, leading-zero tokens stay strings', () => {
  const number = rx(toonGrammar, 'number')
  for (const token of ['0', '123', '-1.5', '1000000', '0.000001', '1e-3', '-1E+03', '98.5']) {
    assert.ok(number.test(token), `number matches: ${token}`)
  }
  for (const token of ['05', '0001', '-05', '1.2.3', '2026-07-14', 'v1.2', 'a3']) {
    assert.ok(!number.test(token), `number rejects: ${token}`)
  }
})

test('toon: constants are whole-token true/false/null', () => {
  const constant = rx(toonGrammar, 'constant')
  for (const token of ['true', 'false', 'null', '1,Alice,true']) {
    assert.ok(constant.test(token), `constant matches in: ${token}`)
  }
  for (const token of ['truely', 'nullable', 'x-true', '"true"']) {
    assert.ok(!constant.test(token), `constant rejects: ${token}`)
  }
})

test('toon: cycle expressions (Extension 5) match', () => {
  const cycle = rx(toonGrammar, 'cycle')
  assert.ok(cycle.test('order: cycle(login,purchase,logout)*2'))
  assert.ok(cycle.test('cycle(a,b)*3'))
  assert.ok(!cycle.test('cycle stuff'))
  assert.ok(!cycle.test('recycle(a)*2'))
})

test('toonl: the four structural line forms match exactly', () => {
  const segmentHeader = rx(toonlGrammar, 'segment-header')
  for (const line of ['[]{ts,level,msg}:', '[|]{name|value}:', '[\t]{a\tb\tc}:', '[2]{id,msg}:']) {
    assert.ok(segmentHeader.test(line), `segment header matches: ${line}`)
  }
  for (const line of ['{ts,level,msg}:', '[~]{ts}:', '[]<audit>{a}:', '[=2]', 'key: value']) {
    assert.ok(!segmentHeader.test(line), `segment header rejects: ${line}`)
  }

  const declaration = rx(toonlGrammar, 'schema-declaration')
  assert.ok(declaration.test('[]<audit>{actor,action}:'))
  assert.ok(declaration.test('[]<metric-2>{name,value}:'))
  assert.ok(!declaration.test('[]<au dit>{a}:'))
  assert.ok(!declaration.test('[]{a,b}:'))

  const continuation = rx(toonlGrammar, 'continuation-header')
  assert.ok(continuation.test('[~]{ts,level,msg}:'))
  assert.ok(!continuation.test('[]{ts,level,msg}:'))

  const trailer = rx(toonlGrammar, 'trailer')
  assert.ok(trailer.test('[=2]'))
  assert.ok(trailer.test('[=0]'))
  for (const line of ['[=]', '[= 2]', '[2]', '[=2]{a}:']) {
    assert.ok(!trailer.test(line), `trailer rejects: ${line}`)
  }
})

test('toonl: reserved `- ` lines and tagged rows are recognized', () => {
  const reserved = rx(toonlGrammar, 'reserved-line')
  assert.ok(reserved.test('- reserved for future use'))
  assert.ok(!reserved.test('-5,x'))

  const taggedRow = rx(toonlGrammar, 'tagged-row')
  const match = 'audit:u1,delete'.match(taggedRow)
  assert.ok(match)
  assert.equal(match[1], 'audit')
  assert.ok(!taggedRow.test('"quoted",start'))
  assert.ok(!taggedRow.test('[=2]'))
})

test('fixtures parse against the structural patterns they showcase', () => {
  const toonSample = readFileSync(path.join(pkgRoot, 'examples/sample.toon'), 'utf8').split('\n')
  const header = rx(toonGrammar, 'array-header', 'begin')
  assert.ok(toonSample.filter((line) => header.test(line)).length >= 10, 'sample.toon exercises headers')
  const keyedMap = rx(toonGrammar, 'keyed-map-header')
  assert.ok(toonSample.some((line) => keyedMap.test(line)), 'sample.toon exercises keyed-map collapse')
  const cycle = rx(toonGrammar, 'cycle')
  assert.ok(toonSample.some((line) => cycle.test(line)), 'sample.toon exercises cycle expressions')
  // v4.1 forms: full-line comments (§5.1) and keyed tabular headers (§9.5).
  const comment = rx(toonGrammar, 'comment')
  assert.ok(toonSample.some((line) => comment.test(line)), 'sample.toon exercises comment lines')
  const keyedTabular = rx(toonGrammar, 'keyed-tabular-header')
  assert.ok(toonSample.some((line) => keyedTabular.test(line)), 'sample.toon exercises keyed tabular headers')

  const toonlSample = readFileSync(path.join(pkgRoot, 'examples/sample.toonl'), 'utf8').split('\n')
  for (const key of ['segment-header', 'schema-declaration', 'continuation-header', 'trailer', 'tagged-row']) {
    const pattern = rx(toonlGrammar, key)
    assert.ok(toonlSample.some((line) => pattern.test(line)), `sample.toonl exercises ${key}`)
  }
})
