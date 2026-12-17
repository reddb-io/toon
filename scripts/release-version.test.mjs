import { strict as assert } from 'node:assert'
import {
  cpSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const temporaryDirectories = []

after(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { force: true, recursive: true })
  }
})

function temporaryDirectory(prefix) {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  temporaryDirectories.push(directory)
  return directory
}

function copyFixture(paths) {
  const directory = temporaryDirectory('toon-version-')
  for (const path of paths) {
    const destination = join(directory, path)
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(join(root, path), destination, { recursive: true })
  }
  return directory
}

function run(command, args, cwd, options = {}) {
  return spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    ...options,
  })
}

const versionFixturePaths = [
  'Cargo.lock',
  'Cargo.toml',
  'crates/toon/Cargo.toml',
  'crates/tq/Cargo.toml',
  'crates/reddb-io-toon-rpc/Cargo.toml',
  'crates/reddb-io-toon-rpc-stdio/Cargo.toml',
  'crates/reddb-io-toon-rpc-codegen/Cargo.toml',
  'crates/reddb-io-toon-rpc-cli/Cargo.toml',
  'crates/reddb-io-toon-rpc-http/Cargo.toml',
  'crates/reddb-io-toon-rpc-sse/Cargo.toml',
  'crates/reddb-io-toon-rpc-tcp/Cargo.toml',
  'crates/reddb-io-toon-rpc-ws/Cargo.toml',
  'crates/reddb-io-toon-rpc-longpolling/Cargo.toml',
  'crates/reddb-io-toon-rpc-examples/Cargo.toml',
  'crates/reddb-io-toon-rpc-mcp/Cargo.toml',
  'crates/reddb-io-toon-rpc-acp/Cargo.toml',
  'package.json',
  'packages/toon/dist/version.js',
  'packages/toon/dist/version.d.ts',
  'packages/toon/package.json',
  'packages/toon-rpc/package.json',
  'packages/multi-rpc/package.json',
  'packages/toon-rpc-mcp/package.json',
  'packages/toon-rpc-acp/package.json',
  'packages/toon/src/version.ts',
  'packages/vscode-toon/package.json',
  'scripts/check-versions.sh',
  'scripts/sync-version.sh',
  'scripts/workspace-members.sh',
]

function syncedFixture(version = '9.8.7') {
  const directory = copyFixture(versionFixturePaths)
  const result = run('bash', ['scripts/sync-version.sh', version], directory)
  assert.equal(result.status, 0, result.stderr || result.stdout)
  return directory
}

function text(directory, path) {
  return readFileSync(join(directory, path), 'utf8')
}

function workflowDependencies(source) {
  const jobs = new Set()
  const dependencies = []
  let currentJob = ''
  let inJobs = false

  for (const line of source.split('\n')) {
    if (line === 'jobs:') {
      inJobs = true
      continue
    }
    if (!inJobs) continue
    if (/^\S/.test(line)) break

    const job = line.match(/^  ([a-zA-Z0-9_-]+):\s*$/)
    if (job) {
      currentJob = job[1]
      jobs.add(currentJob)
      continue
    }

    const needs = line.match(/^    needs:\s*\[([^\]]+)\]\s*$/)
    if (needs) {
      for (const dependency of needs[1].split(',').map((name) => name.trim())) {
        dependencies.push({ job: currentJob, dependency })
      }
    }
  }

  return { jobs, dependencies }
}

function unknownWorkflowDependencies(source) {
  const { jobs, dependencies } = workflowDependencies(source)
  return dependencies.filter(({ dependency }) => !jobs.has(dependency))
}

test('GitHub Actions jobs depend only on jobs declared by their workflow', () => {
  const workflowDirectory = join(root, '.github/workflows')
  for (const filename of readdirSync(workflowDirectory).filter((name) => name.endsWith('.yml'))) {
    assert.deepEqual(
      unknownWorkflowDependencies(text(workflowDirectory, filename)),
      [],
      `${filename} contains an unknown job dependency`,
    )
  }
})

test('publication requires a release plan, its artifacts and an enabled non-preview run', () => {
  const release = text(root, '.github/workflows/release.yml')
  const { dependencies } = workflowDependencies(release)
  const dependencyNames = (job) =>
    dependencies.filter((entry) => entry.job === job).map((entry) => entry.dependency)

  // #445 moved full CI and drift to independent, manual workflows.
  for (const job of ['publish-github', 'publish-cargo', 'publish-npm', 'publish-vscode']) {
    assert.ok(dependencyNames(job).includes('plan'), job)
    const section = release.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0]
    assert.match(section, /!inputs\.preview_platforms/, job)
    assert.match(section, /needs\.plan\.outputs\.should_skip != 'true'/, job)
  }
  assert.deepEqual(dependencyNames('publish-github'), ['plan', 'build', 'build-vsix'])
  assert.deepEqual(
    dependencyNames('verify-public').filter((name) => name.startsWith('publish-')),
    ['publish-github', 'publish-cargo', 'publish-npm'],
  )
  assert.deepEqual(dependencyNames('finalize-closure'), ['plan', 'verify-public'])
})

test('the VS Code extension publishes the released .vsix on stable tags only', () => {
  const release = text(root, '.github/workflows/release.yml')
  const job = release.match(/\n  publish-vscode:\n([\s\S]*?)\n  [a-z-]+:\n/)?.[1]
  assert.ok(job, 'release.yml must declare publish-vscode')
  assert.match(job, /needs: \[plan, build-vsix\]/)
  assert.match(job, /release_channel == 'stable'/)
  assert.match(job, /sha256sum -c reddb-toon\.vsix\.sha256/)
  for (const [secret, command] of [
    ['VSCE_PAT', '@vscode/vsce publish'],
    ['OVSX_PAT', 'ovsx publish'],
  ]) {
    assert.match(job, new RegExp(`if \\[\\[ -z "\\$\\{${secret}\\}" \\]\\]; then[\\s\\S]*?exit 0`))
    assert.match(job, new RegExp(`${command} --packagePath reddb-toon\\.vsix --skip-duplicate`))
  }
})

test('GitHub Actions run project JavaScript on the pinned Node version', () => {
  const workflowDirectory = join(root, '.github/workflows')
  for (const filename of readdirSync(workflowDirectory).filter((name) => name.endsWith('.yml'))) {
    const versions = [...text(workflowDirectory, filename).matchAll(/node-version: ([^\s]+)/g)]
    for (const [, version] of versions) {
      assert.equal(version, '26.7.0', `${filename} uses Node ${version}`)
    }
  }
})

test('workspace versioning keeps source, generated output, crates, and manifests in lockstep', () => {
  const directory = syncedFixture()

  assert.match(text(directory, 'Cargo.toml'), /^version = "9\.8\.7"$/m)
  assert.match(
    text(directory, 'crates/tq/Cargo.toml'),
    /reddb-io-toon = \{ path = "\.\.\/toon", version = "9\.8\.7"/,
  )
  assert.match(text(directory, 'Cargo.lock'), /name = "reddb-io-toon"\nversion = "9\.8\.7"/)
  assert.match(text(directory, 'Cargo.lock'), /name = "reddb-io-tq"\nversion = "9\.8\.7"/)
  assert.equal(JSON.parse(text(directory, 'package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/toon/package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/toon-rpc/package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/multi-rpc/package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/toon-rpc-mcp/package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/toon-rpc-acp/package.json')).version, '9.8.7')
  assert.equal(JSON.parse(text(directory, 'packages/vscode-toon/package.json')).version, '9.8.7')
  assert.match(text(directory, 'packages/toon/src/version.ts'), /VERSION = '9\.8\.7'/)
  assert.match(text(directory, 'packages/toon/dist/version.js'), /VERSION = '9\.8\.7'/)
  assert.match(text(directory, 'packages/toon/dist/version.d.ts'), /VERSION = "9\.8\.7"/)
})

for (const drift of [
  { name: 'TypeScript source', path: 'packages/toon/src/version.ts' },
  { name: 'generated JavaScript', path: 'packages/toon/dist/version.js' },
  { name: 'generated declaration', path: 'packages/toon/dist/version.d.ts' },
  { name: 'package manifest', path: 'packages/toon/package.json' },
  { name: 'workspace dependency', path: 'crates/tq/Cargo.toml' },
]) {
  test(`version check rejects drift in ${drift.name}`, () => {
    const directory = syncedFixture()
    const path = join(directory, drift.path)
    writeFileSync(path, readFileSync(path, 'utf8').replace('9.8.7', '9.8.6'))

    const result = run('bash', ['scripts/check-versions.sh'], directory)
    assert.notEqual(result.status, 0, 'drift unexpectedly passed the version check')
    assert.match(result.stderr, /version drift:/)
  })
}

test('automatic release planning selects the intended next version without changing tracked files', () => {
  const directory = temporaryDirectory('toon-release-plan-')
  mkdirSync(join(directory, 'scripts'))
  cpSync(join(root, 'scripts/plan-auto-release.sh'), join(directory, 'scripts/plan-auto-release.sh'))

  for (const args of [
    ['init', '-q'],
    ['config', 'user.name', 'Release Test'],
    ['config', 'user.email', 'release-test@example.invalid'],
  ]) {
    const result = run('git', args, directory)
    assert.equal(result.status, 0, result.stderr)
  }
  writeFileSync(join(directory, 'README.md'), 'baseline\n')
  assert.equal(run('git', ['add', 'README.md'], directory).status, 0)
  assert.equal(run('git', ['commit', '-qm', 'chore: release 0.13.2'], directory).status, 0)
  assert.equal(run('git', ['tag', 'v0.13.2'], directory).status, 0)
  writeFileSync(join(directory, 'README.md'), 'baseline\nv4.1\n')
  assert.equal(run('git', ['commit', '-qam', 'feat: implement TOON v4.1'], directory).status, 0)
  assert.equal(run('git', ['add', 'scripts/plan-auto-release.sh'], directory).status, 0)
  assert.equal(run('git', ['commit', '-qm', 'test: install release planner'], directory).status, 0)

  const before = run('git', ['status', '--short', '--untracked-files=no'], directory)
  const result = run('bash', ['scripts/plan-auto-release.sh'], directory)
  const after = run('git', ['status', '--short', '--untracked-files=no'], directory)

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^bump=minor$/m)
  assert.match(result.stdout, /^version=0\.14\.0$/m)
  assert.equal(after.stdout, before.stdout)
})

test('automatic release planning recovers an untagged synced release at the corrected HEAD', () => {
  const directory = temporaryDirectory('toon-release-recovery-')
  mkdirSync(join(directory, 'scripts'))
  cpSync(join(root, 'scripts/plan-auto-release.sh'), join(directory, 'scripts/plan-auto-release.sh'))

  for (const args of [
    ['init', '-q'],
    ['config', 'user.name', 'Release Test'],
    ['config', 'user.email', 'release-test@example.invalid'],
  ]) {
    const result = run('git', args, directory)
    assert.equal(result.status, 0, result.stderr)
  }
  writeFileSync(join(directory, 'README.md'), 'baseline\n')
  assert.equal(run('git', ['add', 'README.md', 'scripts/plan-auto-release.sh'], directory).status, 0)
  assert.equal(run('git', ['commit', '-qm', 'chore: release 0.20.0'], directory).status, 0)
  assert.equal(run('git', ['tag', 'v0.20.0'], directory).status, 0)
  writeFileSync(join(directory, 'README.md'), 'baseline\nv4.1\n')
  assert.equal(run('git', ['commit', '-qam', 'feat: implement TOON v4.1'], directory).status, 0)
  writeFileSync(join(directory, 'README.md'), 'baseline\nv4.1\nsynced\n')
  assert.equal(run('git', ['commit', '-qam', 'chore: release 0.21.0'], directory).status, 0)
  const staleReleaseSha = run('git', ['rev-parse', 'HEAD'], directory).stdout.trim()
  writeFileSync(join(directory, 'README.md'), 'baseline\nv4.1\nsynced\nrecovery\n')
  assert.equal(run('git', ['commit', '-qam', 'fix: recover release automation'], directory).status, 0)
  const correctedHead = run('git', ['rev-parse', 'HEAD'], directory).stdout.trim()

  const result = run('bash', ['scripts/plan-auto-release.sh'], directory)

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /^bump=none$/m)
  assert.match(result.stdout, /^version=0\.21\.0$/m)
  assert.match(result.stdout, new RegExp(`^release_sha=${correctedHead}$`, 'm'))
  assert.doesNotMatch(result.stdout, new RegExp(`^release_sha=${staleReleaseSha}$`, 'm'))
  assert.match(result.stdout, /^needs_sync=false$/m)
})

test('CI, automatic release, and manual release use the TypeScript-aware version tools', () => {
  const ci = text(root, '.github/workflows/ci.yml')
  const automatic = text(root, '.github/workflows/auto-release.yml')
  const manual = text(root, '.github/workflows/release.yml')
  const packageManifest = text(root, 'package.json')
  const releaseSurface = `${ci}\n${automatic}\n${manual}\n${packageManifest}`

  assert.match(ci, /run: pnpm check:versions/)
  assert.match(automatic, /bash scripts\/sync-version\.sh "\$VERSION"/)
  assert.match(manual, /run: bash scripts\/check-versions\.sh/)
  assert.match(manual, /run: bash scripts\/sync-version\.sh/)
  assert.match(automatic, /packages\/toon\/src\/version\.ts/)
  assert.match(automatic, /packages\/toon\/dist\/version\.js/)
  assert.match(packageManifest, /packages\/toon\/src\/version\.ts/)
  assert.match(packageManifest, /packages\/toon\/dist\/version\.js/)
  assert.doesNotMatch(releaseSurface, /packages\/toon\/src\/version\.js/)
})

test('the controller requires manual dispatch and release pushes are limited to tags', () => {
  const automatic = text(root, '.github/workflows/auto-release.yml')
  const release = text(root, '.github/workflows/release.yml')
  const automaticTrigger = automatic.slice(0, automatic.indexOf('\npermissions:'))
  const releaseTrigger = release.slice(0, release.indexOf('\npermissions:'))

  assert.match(automaticTrigger, /workflow_dispatch:/)
  assert.doesNotMatch(automaticTrigger, /^  (?:push|schedule|pull_request):/m)
  assert.doesNotMatch(releaseTrigger, /branches:\s*\n\s+- main/)
  assert.match(releaseTrigger, /push:\s*\n\s+tags: \["v\*\.\*\.\*"\]/)
  assert.doesNotMatch(release, /refs\/heads\/main/)
  assert.match(releaseTrigger, /workflow_dispatch:/)
  assert.match(release, /options:\s*\n\s+- stable\s*\n\s+- next/)
})

test('stable releases document v4.4 and close only after public clean-room verification', () => {
  const automatic = text(root, '.github/workflows/auto-release.yml')
  const manual = text(root, '.github/workflows/release.yml')

  for (const heading of [
    'TOON v4.4 checkpoint',
    'API cutovers',
    'Extension policy',
    'Migration',
    'Experimental upstream frontiers',
  ]) {
    assert.match(manual, new RegExp(`## ${heading}`))
  }

  const drift = text(root, '.github/workflows/upstream-drift.yml')
  assert.match(drift, /workflow_dispatch:/)
  assert.match(drift, /node scripts\/upstream-drift\.mjs/)
  assert.doesNotMatch(manual, /The release-time upstream-drift report is attached/)
  assert.match(manual, /name: Verify public artifacts from clean consumers/)
  for (const packageName of ['toon']) {
    assert.match(manual, new RegExp(`"@reddb-io/${packageName}@\\$\\{VERSION\\}"`))
  }
  assert.match(manual, /cargo install --version "\$\{VERSION\}" reddb-io-tq/)
  assert.match(manual, /releases\/download\/\$\{TAG\}\/reddb-toon\.vsix/)
  assert.match(manual, /gh issue close "\$CLOSURE_ISSUE"/)
  assert.match(manual, /gh issue close "\$CLOSURE_SPEC"/)
  assert.match(automatic, /closure_issue=247/)
  assert.match(automatic, /closure_spec=203/)
})

test('RPC packages and crates graduate behind their gates', () => {
  const release = text(root, '.github/workflows/release.yml')
  const ci = text(root, '.github/workflows/ci.yml')

  // RPC validation is part of the manually dispatched full CI suite.
  const gates = ci.match(/\n  rpc-gates:\n([\s\S]*?)(?:\n  [a-z-]+:\n|$)/)?.[1]
  assert.ok(gates, 'ci.yml must run the RPC gates')
  for (const step of [
    'pnpm test:rpc-interop',
    'node scripts/rpc-package-smoke.mjs',
    'bash scripts/rpc-cargo-package.sh',
    'node scripts/rpc-coverage.mjs',
  ]) {
    assert.ok(gates.includes(step), `RPC gates must run ${step}`)
  }

  const npmPackages = [
    ['packages/toon-rpc/package.json', '@reddb-io/toon-rpc'],
    ['packages/multi-rpc/package.json', '@reddb-io/multi-rpc'],
    ['packages/toon-rpc-mcp/package.json', '@reddb-io/toon-rpc-mcp'],
    ['packages/toon-rpc-acp/package.json', '@reddb-io/toon-rpc-acp'],
  ]
  let previous = release.indexOf('publish_npm_pkg "@reddb-io/toon"\n')
  assert.ok(previous > 0, 'the codec publishes first')
  for (const [path, name] of npmPackages) {
    const manifest = JSON.parse(text(root, path))
    assert.equal(manifest.private, undefined, `${name} must be publishable`)
    const at = release.indexOf(`publish_npm_pkg "${name}"`)
    assert.ok(at > previous, `${name} publishes after the packages before it`)
    previous = at
    assert.match(release, new RegExp(`"${name}@\\$\\{VERSION\\}"`), `${name} is verified from npm`)
  }

  // Dependency order: every crate after the crates it depends on.
  const publishedCrates = [
    'reddb-io-toon-rpc',
    'reddb-io-toon-rpc-stdio',
    'reddb-io-toon-rpc-tcp',
    'reddb-io-toon-rpc-http',
    'reddb-io-toon-rpc-ws',
    'reddb-io-toon-rpc-sse',
    'reddb-io-toon-rpc-mcp',
    'reddb-io-toon-rpc-acp',
    'reddb-io-toon-rpc-codegen',
    'reddb-io-toon-rpc-cli',
  ]
  const packaged = text(root, 'scripts/rpc-cargo-package.sh')
  previous = release.indexOf('publish_one reddb-io-tq\n')
  for (const name of publishedCrates) {
    const manifest = text(root, `crates/${name}/Cargo.toml`)
    assert.doesNotMatch(manifest, /^publish = false$/m, `${name} must be publishable`)
    const at = release.indexOf(`publish_one ${name}\n`)
    assert.ok(at > previous, `${name} publishes after the crates before it`)
    previous = at
    assert.ok(packaged.includes(`  ${name}\n`), `${name} is packaged by the RPC gates`)
    for (const [, dependency] of manifest.matchAll(/^(reddb-io-toon-rpc[a-z-]*) = \{ path/gm)) {
      assert.ok(
        release.indexOf(`publish_one ${dependency}\n`) < at,
        `${name} publishes after its dependency ${dependency}`
      )
    }
  }
  assert.match(release, /cargo install --version "\$\{VERSION\}" reddb-io-toon-rpc-cli/)

  for (const name of ['reddb-io-toon-rpc-examples', 'reddb-io-toon-rpc-longpolling']) {
    const manifest = text(root, `crates/${name}/Cargo.toml`)
    assert.match(manifest, /^publish = false$/m, `${name} stays unpublished`)
    assert.doesNotMatch(release, new RegExp(`publish_one ${name}\\b`))
  }

  const mcpManifest = JSON.parse(text(root, 'packages/toon-rpc-mcp/package.json'))
  assert.equal(mcpManifest.exports['./http'], undefined, 'MCP must not export a missing HTTP build')
  assert.doesNotMatch(mcpManifest.description, /wire-compatible|Claude Desktop|Claude Code/i)
})

test('automatic release dispatch recovers the exact untagged v4.1 release commit', () => {
  const automatic = text(root, '.github/workflows/auto-release.yml')

  assert.match(automatic, /if: steps\.plan\.outputs\.needs_sync == 'true'/)
  assert.match(automatic, /if: steps\.plan\.outputs\.version != ''/)
  assert.match(automatic, /RELEASE_SHA="\$\{\{ steps\.plan\.outputs\.release_sha \}\}"/)
  assert.match(automatic, /-f release_sha="\$RELEASE_SHA"/)
  assert.match(automatic, /if \[\[ "\$VERSION" == "0\.21\.0" \]\]/)
  assert.match(automatic, /closure_issue=247/)
  assert.match(automatic, /closure_spec=203/)
})

test('manual CI and publication honor the selected commit and remain independently dispatchable', () => {
  const ci = text(root, '.github/workflows/ci.yml')
  const release = text(root, '.github/workflows/release.yml')

  assert.match(ci, /run-name: CI \$\{\{ inputs\.correlation \|\| github\.sha \}\}/)
  assert.match(ci, /workflow_dispatch:[\s\S]*release_sha:[\s\S]*correlation:/)
  assert.equal(
    ci.match(/ref: \$\{\{ inputs\.release_sha \|\| github\.sha \}\}/g)?.length,
    ci.match(/^    runs-on: /gm)?.length,
    'all exact-commit CI jobs must check out the requested release SHA',
  )
  assert.match(release, /release_sha:\s*\n\s+description: Exact commit to release/)
  assert.match(release, /release_sha: \$\{\{ steps\.plan\.outputs\.release_sha \}\}/)
  assert.doesNotMatch(ci, /^  (?:push|schedule|pull_request):/m)
  assert.doesNotMatch(release, /gh workflow run (?:ci|upstream-drift)\.yml/)
  for (const job of ['build', 'build-vsix', 'publish-github', 'publish-cargo', 'publish-npm']) {
    const section = release.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:\n/)[0]
    assert.match(section, /ref: \$\{\{ needs\.plan\.outputs\.release_sha \}\}/, job)
  }
  assert.match(release, /target_commitish: \$\{\{ needs\.plan\.outputs\.release_sha \}\}/)
  assert.doesNotMatch(release, /RELEASE_SHA: \$\{\{ github\.sha \}\}/)
})
