import assert from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { decode, decodeLines, encode } from '../../packages/toon/dist/index.js'
import { createBenchmarkSuite, encodeBenchmarkDocuments } from './suite.mjs'

const canonical = { profile: 'canonical' }
const formats = ['json', 'toon']
const encodeToon = data => encode(data, canonical)

async function agentTasks() {
  // Never execute a tool. Both arms see the same synthetic tool responses.
  const data = {
    teams: [{ id: 't1', name: 'Plum' }, { id: 't2', name: 'Mint' }, { id: 't3', name: 'Lime' }],
    jobs: [
      { id: 'J4', team: 't3', state: 'done', minutes: 30 },
      { id: 'J9', team: 't1', state: 'open', minutes: 45 },
      { id: 'J2', team: 't2', state: 'open', minutes: 20 },
      { id: 'J7', team: 't1', state: 'open', minutes: 15 },
      { id: 'J3', team: 't2', state: 'done', minutes: 40 },
    ],
  }
  const request = {
    selection: { ticket: '007', assignee: 'Mira', options: { dryRun: true, limit: 2 } },
    previous: { ticket: '042', assignee: 'Rui', options: { dryRun: false, limit: 8 } },
  }
  const stream = '[]<job>{seq,event,id}:\n[]<audit>{seq,event,id}:\n'
    + 'job:1,queued,J4\naudit:2,read,J9\njob:3,started,J4\naudit:4,write,J2\n'
    + 'job:5,queued,J2\njob:6,done,J4\naudit:7,read,J4\njob:8,started,J2\n'
  const events = await Array.fromAsync(decodeLines(stream))
  assert.deepEqual(events.map(row => row.seq), [1, 2, 3, 4, 5, 6, 7, 8])
  const history = { events }
  return [
    ['lookup', 'tools', data, 'What is the state of J7?', 'open'],
    ['filter', 'tools', data, 'List open job IDs with minutes strictly above 15, in input order.', ['J9', 'J2']],
    ['join', 'tools', data, 'Which team name owns job J2?', 'Mint'],
    ['join-sum', 'tools', data, 'Sum minutes for open jobs owned by Plum.', 60],
    ['arguments', 'arguments', request, 'Return only the selection object, preserving all fields and types.', request.selection],
    ['projection', 'arguments', request, 'Return an object with ticket and dryRun from selection. Keep their original types.', { ticket: '007', dryRun: true }],
    ['resume', 'history', history, 'List all event names after seq 5, in arrival order.', ['done', 'read', 'started']],
    ['last-event', 'history', history, 'What was the last event for J4?', 'read'],
  ].map(([id, group, data, prompt, expected]) => ({ id, group, data, prompt, expected }))
}

function answerRule(expected) {
  if (Array.isArray(expected)) return 'Return only a JSON array.'
  if (typeof expected === 'object') return 'Return only a JSON object.'
  if (typeof expected === 'number') return 'Return only a number, without units or separators for thousands.'
  return 'Return the answer alone, without quotes or explanations.'
}

export async function pairedTasks(seed = 218) {
  const suite = createBenchmarkSuite(seed)
  const docs = encodeBenchmarkDocuments(suite, [
    { id: 'json', format: 'json', encode: JSON.stringify },
    { id: 'toon', format: 'toon', encode: encodeToon },
  ])
  const tasks = suite.questions.map(q => ({
    ...q,
    group: q.datasetId === 'employees' ? 'employees' : q.datasetId === 'structural-control' ? 'control' : 'corrupted',
    documents: Object.fromEntries(docs.filter(d => d.datasetId === q.datasetId).map(d => [d.format, d.text])),
  }))
  for (const item of await agentTasks()) {
    const toon = encodeToon(item.data)
    assert.deepEqual(decode(toon, canonical), item.data)
    tasks.push({ ...item, documents: { json: JSON.stringify(item.data), toon } })
  }
  for (const item of suite.generationTasks) tasks.push({ ...item, group: 'generation' })
  return tasks
}

export function pairSchedule(tasks, round = 0) {
  return tasks.flatMap((task, i) => ((i + round) % 2 ? [...formats].reverse() : formats)
    .map(format => ({ task, format })))
}

export function promptFor(task, format, retry = false) {
  const prefix = retry ? 'Check the answer carefully and try again.\n' : ''
  if (task.group === 'generation') {
    const label = format === 'toon' ? 'canonical TOON 4.4' : 'compact JSON'
    return prefix + task.prompt + '\nReturn only the ' + label + ' document. Use no Markdown.'
  }
  return prefix + task.prompt + ' ' + answerRule(task.expected) + '\nData:\n' + task.documents[format]
}

export function grade(task, format, raw) {
  const value = raw.trim()
  const { expected } = task
  let actual
  try {
    if (task.group === 'generation' && format === 'toon') actual = decode(value, canonical)
    else if (typeof expected === 'string') {
      if (task.answerType === 'boolean' && !/^(yes|no)$/i.test(value)) return { valid: false, correct: false }
      actual = value.toLowerCase()
      return { valid: !!value, correct: actual === expected.toLowerCase() }
    } else actual = JSON.parse(value)
  } catch {
    return { valid: false, correct: false }
  }
  const correct = isDeepStrictEqual(actual, expected)
  const valid = task.group === 'arguments' ? sameSchema(actual, expected)
    : Array.isArray(expected) ? Array.isArray(actual)
    : actual !== null && typeof actual === typeof expected && !Array.isArray(actual)
  return { valid, correct }
}

function sameSchema(value, expected) {
  if (expected === null || typeof expected !== 'object') return typeof value === typeof expected && value !== null
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === Object.keys(expected).length
    && Object.keys(expected).every(k => Object.hasOwn(value, k) && sameSchema(value[k], expected[k]))
}
