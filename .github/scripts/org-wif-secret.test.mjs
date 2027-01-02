import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ChildExitError,
  EXPECTED_REPO,
  SECRETS,
  WifSecretError,
  runMode,
} from './org-wif-secret.mjs'

function pinnedResp(secretName, token, suffix = 'versions/1') {
  return {
    status: 200,
    text: async () =>
      JSON.stringify({
        name: `${secretName}/${suffix}`,
        payload: { data: Buffer.from(token, 'utf8').toString('base64') },
      }),
  }
}

function baseEnv(overrides = {}) {
  return {
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: EXPECTED_REPO,
    GITHUB_REF: 'refs/tags/v0.32.4',
    GITHUB_EVENT_NAME: 'push',
    GOOGLE_AUTH_TOKEN: 'ya29.fixture-google-auth-token-123456',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-secret',
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://oidc.example',
    ...overrides,
  }
}

test('exec-cargo injects CARGO_REGISTRY_TOKEN, scrubs OIDC tokens, and redacts outputFile', async () => {
  const token = 'cioFixture%Token1234567890'
  const tmp = mkdtempSync(join(tmpdir(), 'toon-wif-test-'))
  const logFile = join(tmp, 'cargo.log')
  const masks = []
  try {
    await runMode('exec-cargo', ['cargo', 'publish', '--locked', '-p', 'reddb-io-toon'], baseEnv(), {
      fetchImpl: async (_url, opts) => {
        assert.equal(opts.redirect, 'error')
        return pinnedResp(SECRETS.cargo, token)
      },
      writeLine: (l) => masks.push(l),
      outputFile: logFile,
      runProc: (cmd, args, opts) => {
        assert.equal(cmd, 'cargo')
        assert.equal(args[0], 'publish')
        assert.equal(opts.env.CARGO_REGISTRY_TOKEN, token)
        assert.equal(opts.env.GOOGLE_AUTH_TOKEN, undefined)
        assert.equal(opts.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined)
        return {
          status: 0,
          stdout: `published ok (${token})`,
          stderr: 'auth ya29.fixture-google-auth-token-123456',
        }
      },
    })
    assert.ok(masks.includes('::add-mask::cioFixture%25Token1234567890'))
    const written = readFileSync(logFile, 'utf8')
    assert.ok(written.includes('published ok'))
    assert.equal(written.includes(token), false)
    assert.equal(written.includes('ya29.fixture-google-auth-token-123456'), false)
    assert.ok(written.includes('[REDACTED]'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('exec-npm writes ephemeral npmrc, scrubs OIDC tokens, clears GITHUB_ACTIONS, and cleans up on error', async () => {
  const token = 'npm_FixtureToken1234567890'
  let npmrc = null
  await assert.rejects(
    () =>
      runMode(
        'exec-npm',
        ['pnpm', 'publish', '--filter', '@reddb-io/toon', '--access', 'public'],
        baseEnv({ GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/main' }),
        {
          fetchImpl: async () => pinnedResp(SECRETS.npm, token),
          writeLine: () => {},
          runProc: (cmd, _args, opts) => {
            assert.equal(cmd, 'pnpm')
            assert.equal(opts.env.GITHUB_ACTIONS, '')
            assert.equal(opts.env.NODE_AUTH_TOKEN, token)
            assert.equal(opts.env.GOOGLE_AUTH_TOKEN, undefined)
            assert.equal(opts.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, undefined)
            npmrc = opts.env.npm_config_userconfig
            assert.equal(readFileSync(npmrc, 'utf8'), `//registry.npmjs.org/:_authToken=${token}\n`)
            return { status: 9 }
          },
        },
      ),
    (err) => err instanceof ChildExitError && err.code === 9,
  )
  assert.ok(npmrc)
  assert.equal(existsSync(npmrc), false)
})

test('rejects untrusted events, refs, non-publish commands, and non-version-1 receipts', async () => {
  for (const [mode, argv, envPatch] of [
    ['exec-cargo', ['bash', '-c', 'env'], {}],
    ['exec-npm', ['pnpm', 'install'], {}],
    ['exec-cargo', ['cargo', 'publish'], { GITHUB_EVENT_NAME: 'pull_request' }],
    ['exec-cargo', ['cargo', 'publish'], { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main' }],
    ['exec-npm', ['pnpm', 'publish'], { GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REF: 'refs/heads/feat' }],
  ]) {
    await assert.rejects(
      () =>
        runMode(mode, argv, baseEnv(envPatch), {
          fetchImpl: async () => {
            throw new Error('must not touch network')
          },
          writeLine: () => {},
        }),
      WifSecretError,
    )
  }

  await assert.rejects(
    () =>
      runMode('exec-cargo', ['cargo', 'publish'], baseEnv(), {
        fetchImpl: async () => pinnedResp(SECRETS.cargo, 'cioFixtureToken1234567890', 'versions/2'),
        writeLine: () => {},
      }),
    /Unexpected Secret Manager version receipt/,
  )
})
