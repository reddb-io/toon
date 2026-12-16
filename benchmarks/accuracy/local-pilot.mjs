// Usage: node benchmarks/accuracy/local-pilot.mjs <loopback-port> <model> <new.jsonl>
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { grade, pairedTasks, pairSchedule, promptFor } from './pairs.mjs'

const [, , port, model, file] = process.argv
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !model || !file) {
  throw Error('Expected loopback port, model name and a new output path')
}
const sha = s => createHash('sha256').update(s).digest('hex')
const options = {
  model, temperature: 0, seed: 218, cache_prompt: false, stream: false,
  chat_template_kwargs: { enable_thinking: false },
}
const tasks = await pairedTasks(options.seed)
const schedule = pairSchedule(tasks)
const sources = ['local-pilot.mjs', 'pairs.mjs', 'suite.mjs', '../../packages/toon/dist/index.js']
const meta = {
  type: 'run', time: new Date().toISOString(), node: process.version,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  sources: Object.fromEntries(sources.map(name => [name, sha(readFileSync(new URL(name, import.meta.url)))])),
  options, tasks: tasks.length, attempts: 2,
}
writeFileSync(file, JSON.stringify(meta) + '\n', { flag: 'wx' })

async function ask(prompt, budget) {
  const body = JSON.stringify({ ...options, max_tokens: budget, messages: [{ role: 'user', content: prompt }] })
  const start = performance.now()
  const res = await fetch('http://127.0.0.1:' + port + '/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error',
    body, signal: AbortSignal.timeout(180000),
  })
  if (!res.ok) throw Error('Local inference failed with HTTP ' + res.status)
  const answer = await res.json()
  const ms = Math.round(performance.now() - start)
  const { prompt_tokens: input, completion_tokens: output } = answer.usage
  const { message: { content: raw }, finish_reason: stop } = answer.choices[0]
  if (typeof raw !== 'string' || ![input, output].every(n => Number.isInteger(n) && n >= 0)) {
    throw Error('Missing answer or token counts')
  }
  return { raw, stop, input, output, ms }
}

// Keep all first attempts together. Retry only failed answers, without disclosing the key.
const retries = []
for (const round of [0, 1]) {
  for (const { task, format } of round ? retries : schedule) {
    const budget = task.promptBudget ?? 96
    const prompt = promptFor(task, format, round === 1)
    const result = await ask(prompt, budget)
    const score = grade(task, format, result.raw)
    const row = { id: task.id, group: task.group, format, round, budget, promptHash: sha(prompt), ...result, ...score }
    appendFileSync(file, JSON.stringify(row) + '\n')
    console.log(task.id, format, round, score.correct, result.ms)
    if (!round && !score.correct) retries.push({ task, format })
  }
}
