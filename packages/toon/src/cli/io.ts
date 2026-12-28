/**
 * Every byte the `toon` CLI reads or writes goes through this seam, so a test
 * can drive a whole run in-process while the real entry point binds it to
 * `process`.
 */

import { createReadStream } from 'node:fs'
import * as fsp from 'node:fs/promises'
import * as path from 'node:path'
import { TextDecoder } from 'node:util'

import { CliError } from './errors.js'

export interface CliIo {
  /** Resolves relative input, output, and label paths. */
  cwd: string
  stdout(text: string): void
  stderr(text: string): void
  stdin(): AsyncIterable<Uint8Array | string>
}

export type InputSource = { type: 'stdin' } | { type: 'file', path: string }

/** Batched write size: large enough to amortize syscalls, small enough to stream. */
const WRITE_BATCH_BYTES = 64 * 1024

/** UTF-8 validity is independent of TOON's grammar recovery mode. */
async function* readText(source: InputSource, io: CliIo, format: 'json' | 'toon'): AsyncIterable<string> {
  const stream = source.type === 'stdin' ? io.stdin() : createReadStream(source.path)
  const preserveBOM = format === 'toon' || source.type === 'file'
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBOM })
  for await (const chunk of stream) {
    yield typeof chunk === 'string' ? decodeUtf8(decoder) + chunk : decodeUtf8(decoder, chunk)
  }
  // Flush here so a truncated code point at EOF is an error too.
  yield decodeUtf8(decoder)
}

/** Read JSON in full, preserving a file's BOM just as fs.readFile did. */
export async function readInput(source: InputSource, io: CliIo): Promise<string> {
  let text = ''
  for await (const chunk of readText(source, io, 'json')) text += chunk
  return text
}

export async function* readLinesFromSource(
  source: InputSource,
  io: CliIo,
): AsyncIterable<string> {
  let buffer = ''
  for await (const chunk of readText(source, io, 'toon')) {
    buffer += chunk
    let index: number

    while ((index = buffer.indexOf('\n')) !== -1) {
      yield buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
    }
  }

  if (buffer.length > 0) {
    yield buffer
  }
}

/**
 * Writes the pieces to a file or to stdout, always ending with a newline.
 *
 * A file is written beside its target and renamed into place only once the
 * whole document is out, so a conversion that fails partway through leaves an
 * existing output untouched and no truncated file behind.
 */
export async function writeStream(
  pieces: AsyncIterable<string> | Iterable<string>,
  options: { outputPath?: string, separator: string, io: CliIo },
): Promise<void> {
  const { outputPath, separator, io } = options
  const tempPath = outputPath ? temporarySibling(outputPath) : undefined
  const handle = tempPath ? await openOutput(tempPath, outputPath!) : undefined
  let completed = false

  try {
    // The event stream arrives in token-sized pieces; batching them keeps a
    // large document from costing one write syscall per piece.
    let batch = ''
    const flush = async () => {
      if (batch === '') return
      if (handle) await handle.write(batch)
      else io.stdout(batch)
      batch = ''
    }
    const write = async (text: string) => {
      batch += text
      if (batch.length >= WRITE_BATCH_BYTES) await flush()
    }

    let isFirst = true
    for await (const piece of pieces) {
      if (!isFirst && separator) await write(separator)
      await write(piece)
      isFirst = false
    }

    await write('\n')
    await flush()
    completed = true
  } finally {
    await handle?.close()
    if (tempPath) {
      if (completed) await fsp.rename(tempPath, outputPath!)
      else await fsp.rm(tempPath, { force: true })
    }
  }
}

function temporarySibling(outputPath: string): string {
  return path.join(path.dirname(outputPath), `.${path.basename(outputPath)}.tmp-${process.pid}`)
}

async function openOutput(tempPath: string, outputPath: string): Promise<fsp.FileHandle> {
  try {
    return await fsp.open(tempPath, 'w')
  } catch (error) {
    throw new CliError(`Failed to write \`${outputPath}\`: ${(error as Error).message}`, { cause: error })
  }
}

/** Names an input the way the upstream success lines do. */
export function formatInputLabel(source: InputSource, io: CliIo): string {
  if (source.type === 'stdin') return 'stdin'
  return path.relative(io.cwd, source.path) || path.basename(source.path)
}

function decodeUtf8(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true })
  } catch {
    throw new CliError('Input is not valid UTF-8')
  }
}
