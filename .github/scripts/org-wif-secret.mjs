#!/usr/bin/env node
/**
 * Federated GCP Secret Manager helper for reddb-io/toon crates.io and npm publishing.
 * Fetches pinned versions/1 via short-lived WIF, masks tokens directly to runner stdout
 * (never into redirected logs), scrubs GOOGLE_AUTH_TOKEN and ACTIONS_ID_TOKEN_REQUEST_*
 * from child environments, cleans up ephemeral .npmrc files in finally, and allows only
 * `cargo publish` or `pnpm publish`.
 */

import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const API_BASE = 'https://secretmanager.googleapis.com/v1/'
export const EXPECTED_REPO = 'reddb-io/toon'
export const MAIN_REF = 'refs/heads/main'

export const SECRETS = {
  cargo: 'projects/551212850730/secrets/org-cargo-registry-token',
  npm: 'projects/551212850730/secrets/org-npm-token',
}

export class WifSecretError extends Error {
  constructor(message) {
    super(message)
    this.name = 'WifSecretError'
  }
}

export class ChildExitError extends Error {
  constructor(code) {
    super(`Child exited with status ${code}`)
    this.name = 'ChildExitError'
    this.code = code
  }
}

function check(valid, message) {
  if (!valid) throw new WifSecretError(message)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function escapeMaskLine(line) {
  return line.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
}

export async function emitMasks(values, env, writeLine = null) {
  if (env.GITHUB_ACTIONS !== 'true') return
  const seen = new Set()
  const lines = []
  for (const raw of values) {
    if (typeof raw !== 'string') continue
    for (const part of raw.split(/\r\n|\r|\n/)) {
      const trimmed = part.trim()
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed)
        lines.push(`::add-mask::${escapeMaskLine(trimmed)}`)
      }
    }
  }
  if (lines.length === 0) return
  if (writeLine) {
    for (const line of lines) await writeLine(line)
    return
  }
  const chunk = `${lines.join('\n')}\n`
  await new Promise((resolveDone, reject) => {
    process.stdout.write(chunk, 'utf8', (err) => (err ? reject(err) : resolveDone()))
  })
}

function scrubEnv(env) {
  const clean = {}
  for (const [k, v] of Object.entries(env)) {
    if (k === 'GOOGLE_AUTH_TOKEN' || k.startsWith('ACTIONS_ID_TOKEN_REQUEST_') || v === undefined) continue
    clean[k] = v
  }
  return clean
}

function scrubProcessEnv() {
  delete process.env.GOOGLE_AUTH_TOKEN
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('ACTIONS_ID_TOKEN_REQUEST_')) delete process.env[key]
  }
}

async function fetchPinnedVersion(secretName, headers, fetchImpl = fetch) {
  let resp
  let text
  try {
    resp = await fetchImpl(`${API_BASE}${secretName}/versions/1:access`, {
      method: 'GET',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    text = await resp.text()
  } catch {
    throw new WifSecretError('Secret Manager request failed')
  }
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  check(resp.status >= 200 && resp.status < 300, 'Pinned Secret Manager credential unavailable')
  check(
    isPlainObject(body) &&
      body.name === `${secretName}/versions/1` &&
      isPlainObject(body.payload) &&
      typeof body.payload.data === 'string' &&
      body.payload.data.length > 0 &&
      body.payload.data.length % 4 === 0 &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(body.payload.data),
    'Unexpected Secret Manager version receipt',
  )
  return Buffer.from(body.payload.data, 'base64').toString('utf8')
}

function checkRuntimeContext(env) {
  check(env.GITHUB_REPOSITORY === EXPECTED_REPO, 'Unexpected repository')
  const event = String(env.GITHUB_EVENT_NAME ?? '')
  const ref = String(env.GITHUB_REF ?? '')
  const allowed =
    (event === 'push' && ref.startsWith('refs/tags/v')) ||
    (event === 'workflow_dispatch' && (ref === MAIN_REF || ref.startsWith('refs/tags/v')))
  check(allowed, 'Federated publish requires a v* tag push or workflow_dispatch on main/v* tag')
}

async function runChildWithOptionalLog(childArgv, childEnv, secretsToRedact, outputFile, runProc) {
  if (runProc) {
    const res = runProc(childArgv[0], childArgv.slice(1), { env: childEnv, stdio: 'inherit', shell: false })
    if (res.error) throw new WifSecretError(`Failed to execute ${childArgv[0]}`)
    const code = typeof res.status === 'number' ? res.status : 1
    if (outputFile) {
      let text = String(res.stdout ?? '') + String(res.stderr ?? '')
      for (const secret of secretsToRedact) {
        if (secret) text = text.split(secret).join('[REDACTED]')
      }
      writeFileSync(resolve(outputFile), text, { mode: 0o600 })
    }
    if (code !== 0) throw new ChildExitError(code)
    return
  }

  if (!outputFile) {
    const res = spawnSync(childArgv[0], childArgv.slice(1), { env: childEnv, stdio: 'inherit', shell: false })
    if (res.error) throw new WifSecretError(`Failed to execute ${childArgv[0]}`)
    const code = typeof res.status === 'number' ? res.status : 1
    if (code !== 0) throw new ChildExitError(code)
    return
  }

  const chunks = []
  const exitCode = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(childArgv[0], childArgv.slice(1), {
      env: childEnv,
      stdio: ['inherit', 'pipe', 'pipe'],
      shell: false,
    })
    child.stdout.on('data', (chunk) => {
      chunks.push(chunk)
      process.stdout.write(chunk)
    })
    child.stderr.on('data', (chunk) => {
      chunks.push(chunk)
      process.stderr.write(chunk)
    })
    child.on('error', () => rejectExit(new WifSecretError(`Failed to execute ${childArgv[0]}`)))
    child.on('close', (code) => resolveExit(typeof code === 'number' ? code : 1))
  })
  let captured = Buffer.concat(chunks).toString('utf8')
  for (const secret of secretsToRedact) {
    if (secret) captured = captured.split(secret).join('[REDACTED]')
  }
  writeFileSync(resolve(outputFile), captured, { mode: 0o600 })
  if (exitCode !== 0) throw new ChildExitError(exitCode)
}

export async function runMode(
  mode,
  childArgv,
  env = process.env,
  { fetchImpl = fetch, writeLine = null, runProc = null, outputFile = null } = {},
) {
  check(mode === 'exec-cargo' || mode === 'exec-npm', 'Unknown WIF publish mode')
  checkRuntimeContext(env)
  check(
    Array.isArray(childArgv) &&
      childArgv.length >= 2 &&
      childArgv.every((arg) => typeof arg === 'string' && arg.length > 0 && !arg.includes('\0')),
    `Invalid child command for ${mode}`,
  )
  if (mode === 'exec-cargo') {
    check(childArgv[0] === 'cargo' && childArgv[1] === 'publish', 'exec-cargo only permits cargo publish')
  } else {
    check(childArgv[0] === 'pnpm' && childArgv[1] === 'publish', 'exec-npm only permits pnpm publish')
  }

  const rawAuthToken = String(env.GOOGLE_AUTH_TOKEN ?? '')
  if (env === process.env) scrubProcessEnv()
  await emitMasks([rawAuthToken], env, writeLine)
  check(/^[!-~]{16,4096}$/.test(rawAuthToken), 'Missing or invalid federated Google identity')

  const headers = { Authorization: `Bearer ${rawAuthToken}`, 'Content-Type': 'application/json' }
  const secretName = mode === 'exec-cargo' ? SECRETS.cargo : SECRETS.npm
  const raw = await fetchPinnedVersion(secretName, headers, fetchImpl)
  await emitMasks([raw], env, writeLine)
  check(/^[!-~]{16,512}$/.test(raw), `${mode} token is missing or invalid`)

  const secretsToRedact = [rawAuthToken, raw]

  if (mode === 'exec-cargo') {
    const childEnv = { ...scrubEnv(env), CARGO_REGISTRY_TOKEN: raw }
    await runChildWithOptionalLog(childArgv, childEnv, secretsToRedact, outputFile, runProc)
    return
  }

  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'toon-npm-'))
  try {
    const npmrcPath = join(dir, '.npmrc')
    writeFileSync(npmrcPath, `//registry.npmjs.org/:_authToken=${raw}\n`, { mode: 0o600 })
    const childEnv = {
      ...scrubEnv(env),
      // Keep GITHUB_ACTIONS empty so pnpm >=11 uses token auth rather than npm OIDC trusted publishing.
      GITHUB_ACTIONS: '',
      NODE_AUTH_TOKEN: raw,
      NPM_TOKEN: raw,
      npm_config_userconfig: npmrcPath,
      NPM_CONFIG_USERCONFIG: npmrcPath,
    }
    await runChildWithOptionalLog(childArgv, childEnv, secretsToRedact, outputFile, runProc)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function isMainEntrypoint() {
  if (!process.argv[1]) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])
  } catch {
    return false
  }
}

if (isMainEntrypoint()) {
  const args = process.argv.slice(2)
  const mode = args[0] ?? ''
  let idx = 1
  let outputFile = null
  if (args[idx] === '--output-file') {
    outputFile = args[idx + 1] ?? ''
    if (!outputFile) {
      process.stderr.write('Missing value for --output-file\n')
      process.exit(1)
    }
    idx += 2
  }
  if (args[idx] !== '--' || args.length < idx + 3) {
    process.stderr.write('Usage: org-wif-secret.mjs <exec-cargo|exec-npm> [--output-file <path>] -- <cmd> <args...>\n')
    process.exit(1)
  }
  runMode(mode, args.slice(idx + 1), process.env, { outputFile }).catch((err) => {
    if (err instanceof ChildExitError) {
      process.exitCode = err.code
      return
    }
    const msg = err instanceof WifSecretError ? err.message : 'Federated publish failed.'
    process.stderr.write(`${msg}\n`)
    process.exitCode = 1
  })
}
