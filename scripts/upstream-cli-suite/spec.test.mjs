import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { runCliInProcess } from '../../packages/toon/test/support/cli.mjs'
import { runCliProcess } from './bin-harness.mjs'

const run = process.env.TOON_CLI_TARGET === 'rust' ? runCliProcess : runCliInProcess

for (const mode of ['decode', 'encode']) {
  const directory = new URL(`../../vendor/toon-spec/tests/fixtures/${mode}/`, import.meta.url)
  const files = readdirSync(directory).filter(file => file.endsWith('.json')).sort()
  const cases = files.flatMap(file => {
    const fixture = JSON.parse(readFileSync(new URL(file, directory), 'utf8'))
    return fixture.tests.map(test => ({ ...test, file }))
  })

  describe(`canonical CLI ${mode}`, () => {
    it('loads the complete pinned corpus', () => {
      expect(cases).toHaveLength(mode === 'decode' ? 404 : 160)
    })

    it.concurrent.each(cases)('$file / $name', async ({ input, expected, shouldError, options = {} }) => {
      const args = [`--${mode}`, '--profile', 'canonical']
      if (options.strict === false) args.push('--no-strict')
      if (options.indentSize !== undefined) args.push('--indent', String(options.indentSize))
      if (options.delimiter !== undefined) args.push('--delimiter', options.delimiter)

      const stdin = mode === 'decode' ? input : JSON.stringify(input)
      const { stdout, stderr, exitCode } = await run(args, { stdin })
      expect(exitCode, stderr).toBe(shouldError ? 1 : 0)
      if (shouldError) expect(stderr).toContain('Failed to decode TOON')
      else if (mode === 'decode') expect(JSON.parse(stdout)).toEqual(expected)
      else expect(stdout).toBe(`${expected}\n`)
    })
  })
}
