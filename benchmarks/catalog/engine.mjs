import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'
import { decode } from '../../packages/toon/dist/index.js'
import { identify } from './intents.mjs'

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const binary = root => resolve(root, 'target/release', process.platform === 'win32' ? 'tq.exe' : 'tq')

export function schema(value) {
  if (Array.isArray(value)) {
    const items = new Set(value.map(item => JSON.stringify(schema(item))))
    if (items.size !== 1) throw new Error('Array schema is empty or heterogeneous')
    return [JSON.parse([...items][0])]
  }
  if (value === null) return 'null'
  if (typeof value === 'object')
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, schema(value[k])]))
  if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number')
  return typeof value
}

export function prepare({ question, wire, format }) {
  const intent = identify(question)
  if (!intent) throw new Error('Unknown question')
  if (!['json', 'toon'].includes(format)) throw new Error('Unknown format')
  const data = format === 'json' ? JSON.parse(wire) : decode(wire, { profile: 'canonical', strict: true })
  const input = schema(data)
  const params = schema(intent.args)
  const prompt = [
    'Write one reusable filter for tq, a subset of jq. Return only the filter. No shell command or Markdown.',
    'Use the supplied variables exactly as bound. No hardcoded answers or values. Emit one JSON value.',
    'Preserve types and input order. Array schemas show element types. Schema keys are alphabetized.',
    'Input schema: ' + JSON.stringify(input),
    'Bound variables ($name): ' + JSON.stringify(params),
    'Task: ' + intent.template,
    'Output type: ' + JSON.stringify(intent.output),
  ].join('\n')
  return { ...intent, input, prompt, format, wire, data }
}

function matches(value, type) {
  if (Array.isArray(type)) return Array.isArray(value) && value.every(v => matches(v, type[0]))
  if (typeof type !== 'object') return typeof value === type && (type !== 'number' || Number.isFinite(value))
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && equal(Object.keys(value).sort(), Object.keys(type).sort())
    && Object.entries(type).every(([k, v]) => matches(value[k], v))
}

export function run(exe, request, filter, send) {
  const { wire, format, args, output } = request
  const expr = filter.trim()
  const invalid = reason => ({ ok: false, reason })
  if (!expr || expr.length > 3000 || /^(?:-|```)|\x00|\b(?:env|input|inputs|include|import|module|debug|stderr|halt|halt_error|recurse|repeat|while|until|def)\b|\$ENV\b/.test(expr))
    return invalid('Expected a bounded data-only filter')
  const flags = ['--profile', 'canonical', '-p', format, '-o', 'json', '-c']
  for (const [key, value] of Object.entries(args)) {
    if (!new RegExp('\\$' + key + '\\b').test(expr)) return invalid('Missing bound variable $' + key)
    if (typeof value === 'string') flags.push('--arg', key, value)
    else flags.push('--argjson', key, JSON.stringify(value))
  }
  const parse = result => parseOutput(result, request, output, invalid)
  if (send) return send({ wire, format, args, filter: expr, argv: [...flags, expr] }).then(parse)
  return parse(spawnSync(exe, [...flags, expr], {
    input: wire, encoding: 'utf8', ...processOptions(),
  }))
}

export function processOptions() {
  return {
    timeout: 5000, maxBuffer: 65536, windowsHide: true, shell: false,
    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
  }
}

function parseOutput(result, request, output, invalid) {
  if (result.error && !['ETIMEDOUT', 'ENOBUFS'].includes(result.error.code)) throw result.error
  if (result.error || result.status !== 0)
    return invalid(String(result.error?.code || result.stderr.trim() || 'tq failed').slice(0, 320))
  let value
  try { value = JSON.parse(result.stdout) }
  catch { return invalid('Expected one JSON value') }
  if (!matches(value, output)) return invalid('Incorrect result type')
  if (request.id === 'fields' && !equal(value, Object.keys(request.data.employees[0])))
    return invalid('Field names must follow source order, not alphabetical order')
  return { ok: true, value }
}

// Only synthetic contract fixtures are allowed in admission checks, never a live answer key.
export function validate(exe, request, filter, fixtures, send) {
  if (fixtures.length < 2) throw new Error('Two independent checks required')
  const start = performance.now()
  let checks = 0
  function next() {
    if (checks === fixtures.length) return { ok: true, checks, ms: performance.now() - start }
    const fixture = fixtures[checks]
    const test = prepare(fixture)
    if (test.prompt !== request.prompt) throw new Error('Fixture contract mismatch')
    function accept(result) {
      checks++
      if (!result.ok || !equal(result.value, fixture.expected))
        return { ok: false, checks, ms: performance.now() - start, reason: result.reason ?? 'Failed a contract example. Check the logic and variable bindings.' }
      return next()
    }
    const result = run(exe, test, filter, send)
    return send ? Promise.resolve(result).then(accept) : accept(result)
  }
  return next()
}

export function retry(prompt, filter, reason) {
  return prompt + '\nPrevious filter: ' + filter.slice(0, 1400) + '\nFeedback: ' + reason + '\nReturn a corrected filter only.'
}
