/**
 * The two conversions the `toon` CLI performs, over the canonical event-stream
 * codec: JSON to TOON and TOON back to JSON. Results go to stdout or to
 * `--output`; every diagnostic goes to stderr, so a pipeline stays clean.
 */

import * as path from 'node:path'

import { decodeStream } from '../decode/stream.js'
import { encode, encodeLines } from '../encode/serialize.js'
import type { ToonProfile } from '../profile.js'
import { CliError } from './errors.js'
import {
  type CliIo,
  type InputSource,
  formatInputLabel,
  readInput,
  readLinesFromSource,
  writeStream,
} from './io.js'
import { jsonStreamFromEvents, lastValuePerKey } from './json-from-events.js'
import { formatStatistics } from './tokens.js'

export interface ConversionConfig {
  input: InputSource
  output?: string
  indentSize: number
  profile: ToonProfile
  io: CliIo
}

export async function encodeToToon(
  config: ConversionConfig & { delimiter: ',' | '|' | '\t', shouldPrintStats: boolean },
): Promise<void> {
  const { io } = config
  const jsonContent = await readInput(config.input, io)
  const data = parseJson(jsonContent)

  const encodeOptions = { profile: config.profile, delimiter: config.delimiter, indentSize: config.indentSize }

  if (!config.shouldPrintStats) {
    await writeStream(encodeLines(data, encodeOptions), {
      outputPath: config.output,
      separator: '\n',
      io,
    })
    reportWritten('Encoded', config)
    return
  }

  // Token counting needs the whole document, so the streaming form buys nothing here.
  const toonOutput = encode(data, encodeOptions)
  await writeStream([toonOutput], { outputPath: config.output, separator: '', io })

  reportWritten('Encoded', config)

  const statistics = formatStatistics(jsonContent, toonOutput)
  io.stderr(`● ${statistics.estimates}\n`)
  io.stderr(`✔ ${statistics.saved}\n`)
}

export async function decodeToJson(config: ConversionConfig & { strict: boolean }): Promise<void> {
  const { io } = config
  const lineSource = readLinesFromSource(config.input, io)
  const events = decodeStream(lineSource, {
    profile: config.profile,
    indentSize: config.indentSize,
    strict: config.strict,
  })

  const outputEvents = config.strict ? events : lastValuePerKey(events)
  await writeStream(jsonStreamFromEvents(outputEvents, config.indentSize), {
    outputPath: config.output,
    separator: '',
    io,
  })

  reportWritten('Decoded', config)
}

/**
 * Validates the input without producing a result: stdout stays empty and the
 * verdict goes to stderr, so `toon --check` gates a pipeline on its exit code.
 * TOON is decoded in full; JSON is parsed and encoded, proving it is TOON-able.
 */
export async function checkInput(config: {
  input: InputSource
  mode: 'encode' | 'decode'
  delimiter: ',' | '|' | '\t'
  profile: ToonProfile
  indentSize: number
  strict: boolean
  io: CliIo
}): Promise<void> {
  const { io } = config
  const label = formatInputLabel(config.input, io)

  if (config.mode === 'decode') {
    const lineSource = readLinesFromSource(config.input, io)
    const events = decodeStream(lineSource, { profile: config.profile, indentSize: config.indentSize, strict: config.strict })
    for await (const _event of events) {
      // Draining the stream is the validation; nothing is kept.
    }
    io.stderr(`✔ Valid TOON \`${label}\`\n`)
    return
  }

  const data = parseJson(await readInput(config.input, io))
  for (const _line of encodeLines(data, { profile: config.profile, delimiter: config.delimiter, indentSize: config.indentSize })) {
    // Encoding proves the value fits TOON; the lines are discarded.
  }
  io.stderr(`✔ Valid JSON \`${label}\`\n`)
}

function parseJson(jsonContent: string): unknown {
  try {
    return JSON.parse(jsonContent)
  } catch (error) {
    throw new CliError(
      `Failed to parse JSON: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

function reportWritten(verb: string, config: ConversionConfig): void {
  if (!config.output) return

  const inputLabel = formatInputLabel(config.input, config.io)
  const outputLabel = path.relative(config.io.cwd, config.output)
  config.io.stderr(`✔ ${verb} \`${inputLabel}\` → \`${outputLabel}\`\n`)
}
