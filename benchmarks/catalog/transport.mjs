import { execFile, spawn } from 'node:child_process'
import { processOptions } from './engine.mjs'

const failed = reason => ({ status: 1, stderr: String(reason).slice(0, 320) })

// The catalog's FIFO owns dispatch. Keep one in-flight exchange per child.
// A protocol failure invalidates the pipe, never replay the current request.
export function transport(exe, mode) {
  if (mode === 'sync') return undefined
  const options = processOptions()
  if (mode === 'async') return ({ argv, wire }) => new Promise((resolve, reject) => {
    const child = execFile(exe, argv, { ...options, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (!error) return resolve({ status: 0, stdout })
      if (error.code === 'ENOENT' || error.code === 'EACCES') return reject(error)
      resolve(failed(error.killed ? 'ETIMEDOUT' : stderr || error.code || 'tq failed'))
    })
    child.stdin?.on('error', () => {}) // early exits are reported by the callback
    child.stdin?.end(wire)
  })
  if (mode !== 'persistent') throw new Error('Unknown tq execution mode')
  let worker, sequence = 0
  function open() {
    const { windowsHide, env } = options
    const child = spawn(exe, ['--catalog-stdio'], { windowsHide, env, stdio: ['pipe', 'pipe', 'ignore'] })
    const state = { child, buffer: '', pending: null }
    function finish(result) {
      const active = state.pending
      if (!active) return
      clearTimeout(active.timer)
      state.pending = null
      active.resolve(result)
    }
    state.drop = reason => {
      if (worker === state) worker = undefined
      if (!child.killed && child.exitCode === null) child.kill()
      finish(failed(reason))
    }
    for (const stream of [child, child.stdin, child.stdout])
      stream.on('error', e => state.drop(e.code || 'Pipe error'))
    child.once('close', () => state.drop('tq exited'))
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      state.buffer += chunk
      if (!state.pending || state.buffer.length > 6 * options.maxBuffer + 1024)
        return state.drop('Invalid tq frame')
      const end = state.buffer.indexOf('\n')
      if (end < 0) return
      if (end !== state.buffer.length - 1) return state.drop('Unexpected extra response')
      let response
      try { response = JSON.parse(state.buffer) }
      catch { return state.drop('Invalid tq response') }
      state.buffer = ''
      if (response?.id !== state.pending.id) return state.drop('Unexpected tq response ID')
      if (typeof response.error === 'string') return finish(failed(response.error))
      if (typeof response.stdout !== 'string' || Buffer.byteLength(response.stdout) > options.maxBuffer)
        return state.drop('Invalid tq output')
      finish({ status: 0, stdout: response.stdout })
    })
    return state
  }
  const send = async ({ format, wire, args, filter }) => {
    const id = ++sequence
    const line = JSON.stringify({ id, format, wire, args, filter }) + '\n'
    if (Buffer.byteLength(line) > 4 * 1024 * 1024) return failed('Input frame too large')
    const state = worker ??= open()
    if (state.pending) throw new Error('Concurrent pipe write')
    return new Promise(resolve => {
      state.pending = { resolve, id, timer: setTimeout(() => state.drop('ETIMEDOUT'), options.timeout) }
      state.child.stdin.write(line, error => { if (error) state.drop('Pipe write failed') })
    })
  }
  send.close = async () => {
    const state = worker
    if (!state) return
    worker = undefined
    await new Promise(resolve => {
      const timer = setTimeout(() => state.drop('Shutdown timeout'), 1000)
      state.child.once('close', () => { clearTimeout(timer); resolve() })
      state.child.stdin.end()
    })
  }
  return send
}
