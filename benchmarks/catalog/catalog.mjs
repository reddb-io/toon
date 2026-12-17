import { randomUUID, createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { binary, hash, prepare, retry, run, validate } from './engine.mjs'
import { identify } from './intents.mjs'
import { describeBindings } from './bindings.mjs'
import { transport } from './transport.mjs'

// One writer per file. The queue prevents an in-flight generation from
// installing an older schema after another request has replaced it.
export class QueryCatalog {
  #queue = Promise.resolve()
  #sources = new Map()
  #fixtures
  #file
  #exe
  #version
  #describe
  #send
  #closed = false

  constructor({ fixtures, file, exe = binary(process.cwd()), revision = '1', describe = true, mode = 'sync' }) {
    this.#send = transport(exe, mode)
    this.#describe = describe
    this.#fixtures = structuredClone(fixtures)
    this.#file = file
    this.#exe = exe
    const runtime = createHash('sha256').update(readFileSync(exe)).digest('hex')
    this.#version = hash(['catalog-v1', revision, runtime])
    if (file && existsSync(file)) {
      const { snapshot, digest } = JSON.parse(readFileSync(file, 'utf8'))
      if (digest !== hash(snapshot)) throw new Error('Corrupt catalog snapshot')
      if (snapshot.version === this.#version) {
        for (const [source, { schema, entries }] of snapshot.sources)
          this.#sources.set(source, { schema, entries: new Map(entries) })
      }
    }
  }

  get size() {
    return [...this.#sources.values()].reduce((n, source) => n + source.entries.size, 0)
  }

  #save() {
    if (!this.#file) return
    const sources = [...this.#sources].map(([key, src]) => [key, { schema: src.schema, entries: [...src.entries] }])
    const snapshot = { version: this.#version, sources }
    const tmp = this.#file + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, JSON.stringify({ snapshot, digest: hash(snapshot) }) + '\n', { flag: 'wx' })
    renameSync(tmp, this.#file)
  }

  // generate receives only the question template, typed variables and schema.
  // Omitting it makes this a lookup-only call, including on schema drift.
  execute({ question, wire, format, scope = 'default' }, generate) {
    if (this.#closed) return Promise.reject(new Error('Catalog closed'))
    const queued = performance.now()
    const task = this.#queue.then(async () => {
      const queueMs = performance.now() - queued
      const result = await this.#execute({ question, wire, format, scope }, generate)
      return { ...result, queueMs, totalMs: performance.now() - queued }
    })
    this.#queue = task.catch(() => {})
    return task
  }

  async close() {
    this.#closed = true
    await this.#queue
    await this.#send?.close?.()
  }

  async #execute(input, generate) {
    const intent = identify(input.question)
    const detail = { hit: false, invalidated: 0, checks: 0, attempts: [], executionMs: 0 }
    const fail = reason => ({ ...detail, ok: false, reason })
    if (!intent) return fail('Unknown question')
    if (typeof input.scope !== 'string' || !input.scope.trim()) return fail('Expected a source scope')
    const source = hash([input.scope, intent.group])
    let src = this.#sources.get(source)
    let request
    try { request = prepare(input) }
    catch (error) {
      // An unknown row layout must not leave an old filter eligible for reuse.
      if (src) {
        detail.invalidated = src.entries.size
        this.#sources.delete(source)
        this.#save()
      }
      return fail(error.message)
    }
    const schema = hash(request.input)
    const key = hash(request.prompt)
    const tests = this.#fixtures?.[key]
    Object.assign(detail, { id: request.id, schema, key })
    if (src && src.schema !== schema) {
      detail.invalidated = src.entries.size
      this.#sources.delete(source)
      src = undefined
      this.#save()
    }

    const initial = this.#describe ? describeBindings(request) : request.prompt
    const digest = tests && hash([key, tests, initial])
    let entry = src?.entries.get(request.id)
    if (entry && entry.digest !== digest) {
      src.entries.delete(request.id)
      detail.invalidated++
      entry = undefined
      this.#save()
    }
    if (!Array.isArray(tests) || tests.length < 2) return fail('Missing contract checks')
    if (entry) detail.hit = true
    else {
      if (!generate) return fail('Catalog miss')
      let prompt = initial
      for (let attempt = 0; attempt <= 1; attempt++) {
        const filter = await generate(prompt, attempt)
        if (typeof filter !== 'string') throw new TypeError('Expected a filter string')
        const check = await validate(this.#exe, request, filter, tests, this.#send)
        detail.attempts.push({ promptHash: hash(prompt), check })
        detail.checks += check.checks
        if (check.ok) {
          entry = { filter, digest }
          break
        }
        prompt = retry(initial, filter, check.reason)
      }
      if (!entry) return fail('Contract checks failed')
    }
    const start = performance.now()
    const result = await run(this.#exe, request, entry.filter, this.#send)
    detail.executionMs = performance.now() - start
    if (!result.ok) {
      if (detail.hit) {
        src.entries.delete(request.id)
        detail.invalidated++
        this.#save()
      }
      return fail(result.reason)
    }
    if (!detail.hit) {
      src ??= { schema, entries: new Map() }
      src.entries.set(request.id, entry)
      this.#sources.set(source, src)
      this.#save()
    }
    return { ...detail, ...result }
  }
}
