/**
 * Event-based streaming decoder (ADR 0006), targeting TOON spec v4.1.
 *
 * Consumes TOON lines (without newlines) and yields the six JSON-semantic
 * events, each carrying its 1-based source line. The parser requests lines on
 * demand and retains at most two classified content lines: the current line
 * plus one lookahead needed to distinguish a root scalar from a document.
 * Errors are fail-fast positioned `ToonError`s; strict-mode policy is resolved
 * here at the public boundary.
 *
 * Layering (§5–§12): line classification (comments, blanks, indentation) →
 * header grammar (§6) → scope emitters for objects (§8), arrays (§9.1–§9.4),
 * keyed tabular objects (§9.5) and objects as list items (§10).
 */

import type { ToonEvent } from '../events.js'
import { ToonDecodeError, ToonError, toonError } from '../errors.js'
import { findUnquoted, parseKey, parseScalar, trimSpaces, unterminatedString } from '../lexical.js'
import { DEFAULT_MAX_DEPTH } from '../constants.js'
import { resolveIndentSize } from '../indent.js'
import {
  emitExtensionRows,
  type ExtensionFieldNode,
  type ExtensionLine,
} from './extension_events.js'

export interface DecodeStreamOptions {
  /** @deprecated Use indentSize. */
  indent?: number
  /** Positive integer spaces per nesting level. Defaults to 2. */
  indentSize?: number
  strict?: boolean
  cyclicDiscriminatedArrays?: boolean
  objectArrayColumns?: boolean
  maxDepth?: number
  /** Rejects input longer than this many UTF-8 bytes; 0 or Infinity = unlimited. */
  maxInputBytes?: number
  /** Rejects an array header declaring more items; 0 or Infinity = unlimited. */
  maxArrayLength?: number
  /** Rejects an object, or a tabular field list, with more keys; 0 or Infinity = unlimited. */
  maxKeys?: number
}

interface Ctx {
  indentSize: number
  strict: boolean
  objectArrayColumns: boolean
  maxDepth: number
  /** 0 = unlimited, like the other limits. */
  maxInputBytes: number
  maxArrayLength: number
  maxKeys: number
}

interface Line {
  number: number
  depth: number
  content: string
  /** A blank line appeared between the previous content line and this one. */
  blankBefore: boolean
  /** The first such blank line, which a blank-line error points at. */
  blankLine: number
}

/** A full-line comment: only U+0020 spaces before `#` (§5.1). */
function isCommentLine(raw: string): boolean {
  let i = 0
  while (i < raw.length && raw[i] === ' ') i++
  return raw[i] === '#'
}

class LineClassifier {
  readonly sourceByLine = new Map<number, string>()
  private number = 0
  /** Number of the first blank line since the last content line; 0 = none. */
  private blankPending = 0
  private firstLine = true
  private bytes = 0

  constructor(private readonly ctx: Ctx) {}

  push(input: string): Line | undefined {
    let raw = input
    this.number++
    this.sourceByLine.set(this.number, input)
    if (this.ctx.maxInputBytes !== 0) {
      // Lines arrive without their LF, which counts once between two lines.
      this.bytes += utf8Length(input) + (this.number > 1 ? 1 : 0)
      if (this.bytes > this.ctx.maxInputBytes) {
        throw toonError(this.number, `input exceeds maxInputBytes (${this.ctx.maxInputBytes})`)
      }
    }
    if (this.firstLine) {
      // A single leading U+FEFF is a byte-order mark, not content (§12).
      if (raw.startsWith('﻿')) raw = raw.slice(1)
      this.firstLine = false
    }
    if (raw.endsWith('\r')) raw = raw.slice(0, -1)
    // Trailing spaces are not part of the line's content (§12).
    raw = raw.replace(/ +$/, '')
    // Blank means empty once trailing spaces are gone: only U+0020 is trimmed
    // (§12), so a line holding NBSP, U+3000 or a tab still carries content.
    if (raw === '') {
      if (this.blankPending === 0) this.blankPending = this.number
      return undefined
    }
    if (isCommentLine(raw)) return undefined
    let i = 0
    let tabs = 0
    let spaces = 0
    while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) {
      if (raw[i] === '\t') {
        if (this.ctx.strict) throw toonError(this.number, 'tab used as indentation', { column: i + 1 })
        tabs++
      } else {
        spaces++
      }
      i++
    }
    let depth: number
    if (spaces % this.ctx.indentSize === 0) {
      depth = spaces / this.ctx.indentSize
    } else if (this.ctx.strict) {
      throw toonError(this.number, 'invalid indentation', { column: spaces + 1 })
    } else {
      depth = Math.floor(spaces / this.ctx.indentSize)
    }
    // Non-strict tab leniency (§12): each leading tab counts as one level.
    depth += tabs
    checkDepth(depth, this.number, this.ctx)
    const line = {
      number: this.number,
      depth,
      content: raw.slice(i),
      blankBefore: this.blankPending !== 0,
      blankLine: this.blankPending,
    }
    this.blankPending = 0
    return line
  }
}

function* classifyLines(
  source: Iterable<string>,
  classifier: LineClassifier,
): Generator<Line> {
  for (const raw of source) {
    const line = classifier.push(raw)
    if (line !== undefined) yield line
  }
}

async function* classifyLinesAsync(
  source: AsyncIterable<string> | Iterable<string>,
  classifier: LineClassifier,
): AsyncGenerator<Line> {
  for await (const raw of source) {
    const line = classifier.push(raw)
    if (line !== undefined) yield line
  }
}

// #region Header grammar (§6)

export interface FieldNode extends ExtensionFieldNode {
  children?: FieldNode[]
}

interface Header {
  key: string | undefined
  length: number
  delimiter: string
  fields: FieldNode[] | undefined
  keyed: boolean
  inline: string | undefined
}

const LENGTH_RE = /^(0|[1-9]\d*)$/

/**
 * Parses one line's content as a header. Returns the header, `null` when the
 * content is not header-shaped at all, and throws on a malformed header —
 * callers decide the non-strict fall-through to key-value parsing (§6, §14.2).
 */
function parseHeader(content: string, line: number): Header | null {
  const bracket = findUnquoted(content, '[', line)
  if (bracket === -1) return null
  const colon = findUnquoted(content, ':', line)
  if (colon !== -1 && colon < bracket) return null

  const keyText = content.slice(0, bracket)
  if (keyText !== '' && /\s$/.test(keyText)) {
    throw toonError(line, 'whitespace between key and bracket segment')
  }
  const close = content.indexOf(']', bracket)
  if (close === -1) return null

  let segment = content.slice(bracket + 1, close)
  let keyed = false
  let delimiter = ','
  // A colon immediately after the length marks a keyed header (§9.5).
  const segmentColon = segment.indexOf(':')
  if (segmentColon !== -1) {
    const after = segment.slice(segmentColon + 1)
    segment = segment.slice(0, segmentColon)
    keyed = true
    if (after === '\t' || after === '|') delimiter = after
    else if (after !== '') throw toonError(line, 'malformed bracket segment')
  } else if (segment.endsWith('\t') || segment.endsWith('|')) {
    delimiter = segment.slice(-1)
    segment = segment.slice(0, -1)
  }
  if (!LENGTH_RE.test(segment)) {
    throw toonError(line, 'invalid array length')
  }
  const length = Number(segment)

  let rest = content.slice(close + 1)
  let fields: FieldNode[] | undefined
  if (rest.startsWith('{')) {
    const endBrace = matchBrace(rest, line)
    fields = parseHeaderFieldList(rest.slice(1, endBrace), delimiter, line)
    rest = rest.slice(endBrace + 1)
  }
  if (keyed && fields === undefined) {
    throw toonError(line, 'keyed header requires a field list')
  }
  if (!rest.startsWith(':')) throw toonError(line, 'expected colon after array header')
  const inlineContent = trimSpaces(rest.slice(1))
  if ((fields !== undefined || keyed) && inlineContent !== '') {
    throw toonError(line, 'unexpected content after fields-bearing header colon')
  }
  const key = keyText === '' ? undefined : (parseKey(keyText, line)[0] as string)
  return {
    key,
    length,
    delimiter,
    fields,
    keyed,
    inline: inlineContent === '' ? undefined : inlineContent,
  }
}

/** Index of the matching `}` for a field list starting at `{`, ignoring quoted names. */
function matchBrace(text: string, line: number): number {
  let depth = 0
  let inQuotes = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '\\') i++
      else if (ch === '"') inQuotes = false
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i
    }
  }
  throw toonError(line, 'malformed tabular header fields')
}

function parseHeaderFieldList(text: string, activeDelimiter: string, line: number): FieldNode[] {
  // A comma inside a quoted field name (`"a,b"`) is content, not a separator.
  if (
    activeDelimiter !== ',' && findUnquoted(text, ',', line) !== -1 &&
    (text.includes('[') || text.includes('{'))
  ) {
    return parseFieldList(text, ',', activeDelimiter, line)
  }
  try {
    return parseFieldList(text, activeDelimiter, activeDelimiter, line)
  } catch (error) {
    if (activeDelimiter === ',') throw error
    return parseFieldList(text, ',', activeDelimiter, line)
  }
}

function parseFieldList(
  text: string,
  delimiter: string,
  activeDelimiter: string,
  line: number,
): FieldNode[] {
  const entries: FieldNode[] = []
  let start = 0
  let braceDepth = 0
  let bracketDepth = 0
  let inQuotes = false
  const push = (chunk: string): void => {
    entries.push(parseFieldEntry(chunk, delimiter, activeDelimiter, line))
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '\\') i++
      else if (ch === '"') inQuotes = false
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === '{') braceDepth++
    else if (ch === '}') braceDepth--
    else if (ch === '[') bracketDepth++
    else if (ch === ']') bracketDepth--
    else if (ch === delimiter && braceDepth === 0 && bracketDepth === 0) {
      push(text.slice(start, i))
      start = i + 1
    }
  }
  push(text.slice(start))
  return entries
}

function parseFieldEntry(
  chunk: string,
  delimiter: string,
  activeDelimiter: string,
  line: number,
): FieldNode {
  const trimmed = trimSpaces(chunk)
  if (trimmed === '') throw toonError(line, 'empty field entry in header')
  const suffixStart = trimmed.startsWith('"') ? closingQuoteIndex(trimmed, line) + 1 : 0
  const brace = trimmed.indexOf('{', suffixStart)
  const bracket = trimmed.indexOf('[', suffixStart)
  const marker = brace === -1 ? bracket : bracket === -1 ? brace : Math.min(brace, bracket)
  if (marker === -1) {
    return { name: parseKey(trimmed, line)[0] as string }
  }

  const name = parseKey(trimmed.slice(0, marker), line)[0] as string
  if (marker === bracket) {
    const close = trimmed.indexOf(']', bracket)
    if (close === -1 || close !== trimmed.length - 1) throw toonError(line, 'invalid array header')
    const content = trimmed.slice(bracket + 1, close)
    const fixed = /^(0|[1-9]\d*)(\t|\|)?$/.exec(content)
    if (fixed !== null) {
      const fixedDelimiter = fixed[2] ?? ','
      if (fixedDelimiter !== activeDelimiter) throw toonError(line, 'invalid array header')
      return { name, fixedLength: Number(fixed[1]) }
    }
    if (
      content.length !== 1 || content === activeDelimiter ||
      /[ \t\r\n"[\]{}:]/.test(content)
    ) {
      throw toonError(line, 'invalid array header')
    }
    return { name, listDelimiter: content }
  }

  const end = matchBrace(trimmed.slice(brace), line) + brace
  if (end !== trimmed.length - 1) throw toonError(line, 'malformed tabular header fields')
  if (end === brace + 1) {
    // Same rule as the Rust decoder: an empty group is an empty field entry,
    // except in the comma field lists of child tables, where the header itself
    // is malformed.
    throw toonError(line, delimiter === activeDelimiter ? 'empty field entry in header' : 'invalid array header')
  }
  const children = parseFieldList(
    trimmed.slice(brace + 1, end),
    delimiter,
    activeDelimiter,
    line,
  )
  return { name, children }
}

function closingQuoteIndex(text: string, line: number): number {
  for (let i = 1; i < text.length; i++) {
    if (text[i] === '\\') i++
    else if (text[i] === '"') return i
  }
  throw unterminatedString(line)
}

function countLeaves(fields: FieldNode[]): number {
  let count = 0
  for (const field of fields) {
    count += field.children === undefined ? 1 : countLeaves(field.children)
  }
  return count
}

/** Duplicate field names within one field list are a header defect (§9.3, §14.2). */
function assertNoDuplicateFields(fields: FieldNode[], line: number, ctx: Ctx): void {
  const seen = new Set<string>()
  for (const field of fields) {
    if (seen.has(field.name) && ctx.strict) throw toonError(line, 'duplicate field name in header')
    seen.add(field.name)
    if (field.children !== undefined) assertNoDuplicateFields(field.children, line, ctx)
  }
}

// #endregion

/**
 * Splits on the active delimiter, quote-aware, preserving empty tokens and
 * trimming exactly U+0020 around each token (§11.2). Content that trims to
 * nothing is zero cells.
 */
function splitCells(content: string, delimiter: string, line: number): string[] {
  if (trimSpaces(content) === '') return []
  const cells: string[] = []
  let start = 0
  let inQuotes = false
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]
    if (inQuotes) {
      if (ch === '\\') i++
      else if (ch === '"') inQuotes = false
      continue
    }
    if (ch === '"') inQuotes = true
    else if (ch === delimiter) {
      cells.push(trimSpaces(content.slice(start, i)))
      start = i + 1
    }
  }
  cells.push(trimSpaces(content.slice(start)))
  return cells
}

const NEED_LINE = Symbol('need line')
const MAX_CLASSIFIED_LOOKAHEAD = 2
type ParserOutput = ToonEvent | typeof NEED_LINE
type ParserGenerator = Generator<ParserOutput, void, Line | undefined>

class Reader {
  private readonly lines: Line[] = []
  private ended = false
  private previous: Line | undefined
  /** Depth of open header spans — blank lines inside one are strict errors (§12). */
  spanActive = 0;

  * peek(offset = 0): Generator<typeof NEED_LINE, Line | undefined, Line | undefined> {
    if (offset >= MAX_CLASSIFIED_LOOKAHEAD) {
      throw new Error(`decoder lookahead exceeds ${MAX_CLASSIFIED_LOOKAHEAD} classified lines`)
    }
    while (!this.ended && this.lines.length <= offset) {
      const line = yield NEED_LINE
      if (line === undefined) this.ended = true
      else this.lines.push(line)
    }
    return this.lines[offset]
  }

  * take(ctx: Ctx): Generator<typeof NEED_LINE, Line, Line | undefined> {
    const line = yield* this.peek()
    if (line === undefined) throw new Error('decoder attempted to read past end of input')
    this.lines.shift()
    if (ctx.strict && this.spanActive > 0 && line.blankBefore) {
      throw toonError(line.blankLine, 'blank line inside a header span')
    }
    this.previous = line
    return line
  }

  lastNumber(fallback: number): number {
    return this.previous === undefined ? fallback : this.previous.number
  }

  stop(): void {
    this.lines.length = 0
    this.ended = true
  }
}

function isKeyValueContent(content: string, line: number): boolean {
  return findUnquoted(content, ':', line) !== -1
}

/** §7.4: decoders accept any token as a key; quoted keys unescape per §7.1. */
function decodeKey(token: string, line: number): string {
  try {
    return parseKey(token, line)[0] as string
  } catch (error) {
    if (token.startsWith('"')) throw error
    return token
  }
}

function decodeContext(options?: DecodeStreamOptions): Ctx {
  return {
    indentSize: resolveIndentSize(options),
    strict: options?.strict ?? true,
    objectArrayColumns: options?.objectArrayColumns ?? true,
    maxDepth: resolveLimit(options?.maxDepth ?? DEFAULT_MAX_DEPTH),
    maxInputBytes: resolveLimit(options?.maxInputBytes ?? 0),
    maxArrayLength: resolveLimit(options?.maxArrayLength ?? 0),
    maxKeys: resolveLimit(options?.maxKeys ?? 0),
  }
}

/** Infinity and 0 both mean unlimited; anything else is floored. */
function resolveLimit(value: number): number {
  return value === Number.POSITIVE_INFINITY ? 0 : Math.max(0, Math.floor(value))
}

/** UTF-8 byte length without a host encoder, so the codec stays dependency-free. */
function utf8Length(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code < 0x80) bytes += 1
    else if (code < 0x800) bytes += 2
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4
      i++
    } else bytes += 3
  }
  return bytes
}

function assertHeaderLimits(header: Header, line: number, ctx: Ctx): void {
  if (ctx.maxArrayLength !== 0 && header.length > ctx.maxArrayLength) {
    throw toonError(line, `array length exceeds maxArrayLength (${ctx.maxArrayLength})`)
  }
  if (ctx.maxKeys !== 0 && header.fields !== undefined && header.fields.length > ctx.maxKeys) {
    throw toonError(line, `object exceeds maxKeys (${ctx.maxKeys})`)
  }
}

function* parseEvents(ctx: Ctx): ParserGenerator {
  const reader = new Reader()

  const first = yield* reader.peek()
  if (first === undefined) {
    yield { type: 'startObject', line: 1 }
    yield { type: 'endObject', line: 1 }
    return
  }
  if (first.depth !== 0) {
    throw toonError(first.number, 'invalid indentation', { column: first.depth * ctx.indentSize + 1 })
  }
  // Fill the sole lookahead slot before root events so lexical/indentation
  // failures on the next content line retain their fail-before-event ordering.
  yield* reader.peek(1)

  // Root form discovery (§5).
  if (first.content === '[]') {
    yield* reader.take(ctx)
    yield { type: 'startArray', length: 0, line: first.number }
    yield { type: 'endArray', line: first.number }
    yield* expectEndOfDocument(reader, ctx)
    return
  }

  let header: Header | null = null
  let headerFailed = false
  try {
    header = parseHeader(first.content, first.number)
  } catch (error) {
    if (ctx.strict) throw error
    headerFailed = true
  }
  if (header !== null && header !== undefined) {
    assertHeaderDepth(header.fields, first.number, ctx)
    assertHeaderLimits(header, first.number, ctx)
  }

  if (header !== null && header !== undefined && !headerFailed && header.key === undefined) {
    yield* reader.take(ctx)
    if (header.keyed) {
      yield* emitKeyedObject(reader, first, header, ctx)
    } else {
      yield* emitArray(reader, first, header, ctx)
    }
    yield* expectEndOfDocument(reader, ctx)
    return
  }

  if (
    (header === null || headerFailed) &&
    !isKeyValueContent(first.content, first.number) &&
    (yield* reader.peek(1)) === undefined
  ) {
    yield* reader.take(ctx)
    yield {
      type: 'primitive',
      value: parseScalar(trimSpaces(first.content), first.number),
      line: first.number,
    }
    return
  }

  yield* emitObject(reader, 0, first.number, ctx)
  yield* expectEndOfDocument(reader, ctx)
}

function* expectEndOfDocument(reader: Reader, ctx: Ctx): ParserGenerator {
  const trailing = yield* reader.peek()
  if (trailing !== undefined && ctx.strict) {
    throw toonError(trailing.number, 'expected end of document')
  }
  reader.stop()
}

// #region Objects (§8)

function* emitObject(reader: Reader, depth: number, startLine: number, ctx: Ctx): ParserGenerator {
  yield { type: 'startObject', line: startLine }
  const seen = new Set<string>()
  while (true) {
    const line = yield* reader.peek()
    if (line === undefined || line.depth < depth) break
    if (line.depth > depth) throw toonError(line.number, 'over-indented line', { column: line.depth * ctx.indentSize + 1 })
    yield* reader.take(ctx)
    yield* emitEntry(reader, line, line.content, depth, ctx, seen)
  }
  yield { type: 'endObject', line: reader.lastNumber(startLine) }
}

/** One object entry whose content sits at `depth` (possibly carried on a hyphen line, §10). */
function* emitEntry(
  reader: Reader,
  line: Line,
  content: string,
  depth: number,
  ctx: Ctx,
  seen: Set<string>,
): ParserGenerator {
  let header: Header | null = null
  try {
    header = parseHeader(content, line.number)
  } catch (error) {
    if (ctx.strict) throw error
    header = null
  }

  if (header !== null && header !== undefined) {
    assertHeaderDepth(header.fields, line.number, ctx)
    assertHeaderLimits(header, line.number, ctx)
    if (header.key === undefined) {
      if (ctx.strict) {
        throw toonError(line.number, 'keyless header is only valid at the root or as a list item')
      }
      header = null
    } else {
      recordKey(seen, header.key, line.number, ctx)
      yield { type: 'key', key: header.key, line: line.number }
      if (header.keyed) {
        yield* emitKeyedObject(reader, { ...line, depth }, header, ctx)
      } else {
        yield* emitArray(reader, { ...line, depth }, header, ctx)
      }
      return
    }
  }

  const colon = findUnquoted(content, ':', line.number)
  if (colon === -1) throw toonError(line.number, 'missing colon after key')
  const key = decodeKey(trimSpaces(content.slice(0, colon)), line.number)
  const rest = trimSpaces(content.slice(colon + 1))
  recordKey(seen, key, line.number, ctx)
  yield { type: 'key', key, line: line.number }

  if (rest === '') {
    const child = yield* reader.peek()
    if (child !== undefined && child.depth > depth) {
      if (child.depth !== depth + 1) throw toonError(child.number, 'over-indented line', { column: child.depth * ctx.indentSize + 1 })
      yield* emitObject(reader, depth + 1, child.number, ctx)
    } else {
      yield { type: 'startObject', line: line.number }
      yield { type: 'endObject', line: line.number }
    }
    return
  }
  if (rest === '[]') {
    yield { type: 'startArray', length: 0, line: line.number }
    yield { type: 'endArray', line: line.number }
    return
  }
  yield { type: 'primitive', value: parseScalar(rest, line.number), line: line.number }
}

/** §14.3: duplicate sibling keys are a strict-mode error; non-strict is LWW. */
function recordKey(seen: Set<string>, key: string, line: number, ctx: Ctx): void {
  if (seen.has(key)) {
    if (ctx.strict) throw toonError(line, 'duplicate object key')
  }
  seen.add(key)
  if (ctx.maxKeys !== 0 && seen.size > ctx.maxKeys) {
    throw toonError(line, `object exceeds maxKeys (${ctx.maxKeys})`)
  }
}

// #endregion

// #region Arrays (§9.1, §9.2, §9.4) and list items (§10)

function* emitArray(reader: Reader, header: Line, info: Header, ctx: Ctx): ParserGenerator {
  yield { type: 'startArray', length: info.length, line: header.number }

  if (info.fields !== undefined) {
    assertNoDuplicateFields(info.fields, header.number, ctx)
    if (usesExtensionEmitter(info.fields, ctx)) {
      if (!ctx.objectArrayColumns && hasFixedField(info.fields)) {
        throw toonError(header.number, 'invalid array header')
      }
      const lines: ExtensionLine[] = []
      while (true) {
        const line = yield* reader.peek()
        if (line === undefined || line.depth <= header.depth) break
        lines.push(yield* reader.take(ctx))
      }
      yield* emitExtensionRows(
        info.fields,
        lines,
        info.length,
        info.delimiter,
        header.depth + 1,
        header.number,
        ctx,
      )
      yield { type: 'endArray', line: reader.lastNumber(header.number) }
      return
    }
    yield* emitTabularRows(reader, header, info, ctx)
    return
  }

  if (info.inline !== undefined) {
    const values = splitCells(info.inline, info.delimiter, header.number)
    assertCount(values.length, info.length, header.number, 'inline-form values', ctx)
    for (const value of values) {
      yield { type: 'primitive', value: parseScalar(value, header.number), line: header.number }
    }
    yield { type: 'endArray', line: header.number }
    return
  }

  // List form: items at depth +1, each `- …` or the bare `-` (§9.4, §10).
  let items = 0
  while (true) {
    const line = yield* reader.peek()
    if (line === undefined || line.depth <= header.depth) break
    if (line.depth !== header.depth + 1) throw toonError(line.number, 'over-indented line', { column: line.depth * ctx.indentSize + 1 })
    if (!line.content.startsWith('- ') && line.content !== '-') break
    yield* reader.take(ctx)
    if (items === 0) reader.spanActive++
    items++
    yield* emitListItem(reader, line, ctx)
  }
  if (items > 0) reader.spanActive--

  const endLine = reader.lastNumber(header.number)
  if (ctx.strict && items !== info.length) {
    throw toonError(endLine, `expected ${info.length} list items, but got ${items}`)
  }
  yield { type: 'endArray', line: endLine }
}

function usesExtensionEmitter(fields: FieldNode[], ctx: Ctx): boolean {
  return fields.some((field) =>
    field.listDelimiter !== undefined ||
    field.fixedLength !== undefined ||
    (ctx.objectArrayColumns && field.children !== undefined) ||
    (field.children !== undefined && usesExtensionEmitter(field.children, ctx)),
  )
}

function hasFixedField(fields: FieldNode[]): boolean {
  return fields.some((field) =>
    field.fixedLength !== undefined ||
    (field.children !== undefined && hasFixedField(field.children)),
  )
}

function* emitListItem(reader: Reader, line: Line, ctx: Ctx): ParserGenerator {
  if (line.content === '-') {
    yield { type: 'startObject', line: line.number }
    yield { type: 'endObject', line: line.number }
    return
  }
  const trimmed = trimSpaces(line.content.slice(2))

  if (trimmed === '[]') {
    yield { type: 'startArray', length: 0, line: line.number }
    yield { type: 'endArray', line: line.number }
    return
  }

  let header: Header | null = null
  try {
    header = parseHeader(trimmed, line.number)
  } catch (error) {
    if (ctx.strict) throw error
    header = null
  }

  if (header !== null && header !== undefined) assertHeaderLimits(header, line.number, ctx)
  if (header !== null && header !== undefined && header.key === undefined) {
    assertHeaderDepth(header.fields, line.number, ctx)
    // A keyless non-keyed, non-fields header on a hyphen line is the item
    // itself; a fields-bearing or keyed one is only valid at the root (§6, §10).
    if (header.keyed || header.fields !== undefined) {
      if (ctx.strict) {
        throw toonError(line.number, 'keyless fields-bearing header is only valid at the root')
      }
      yield { type: 'primitive', value: parseScalar(trimmed, line.number), line: line.number }
      return
    }
    yield* emitArray(reader, line, header, ctx)
    return
  }

  if (
    (header !== null && header !== undefined && header.key !== undefined) ||
    isKeyValueContent(trimmed, line.number)
  ) {
    // Object as list item: the first field stands at depth d+1 (§10).
    yield { type: 'startObject', line: line.number }
    const seen = new Set<string>()
    yield* emitEntry(reader, line, trimmed, line.depth + 1, ctx, seen)
    while (true) {
      const next = yield* reader.peek()
      if (next === undefined || next.depth !== line.depth + 1) break
      if (next.content.startsWith('- ') || next.content === '-') break
      yield* reader.take(ctx)
      yield* emitEntry(reader, next, next.content, line.depth + 1, ctx, seen)
    }
    yield { type: 'endObject', line: reader.lastNumber(line.number) }
    return
  }

  yield { type: 'primitive', value: parseScalar(trimmed, line.number), line: line.number }
}

// #endregion

// #region Tabular rows (§9.3)

function* emitTabularRows(reader: Reader, header: Line, info: Header, ctx: Ctx): ParserGenerator {
  const fields = info.fields as FieldNode[]
  const leafCount = countLeaves(fields)
  const rowDepth = header.depth + 1
  let rows = 0
  while (true) {
    const line = yield* reader.peek()
    if (line === undefined || line.depth <= header.depth) break
    if (line.depth !== rowDepth) throw toonError(line.number, 'over-indented line', { column: line.depth * ctx.indentSize + 1 })
    if (!isRowLine(line.content, info.delimiter, line.number)) break
    yield* reader.take(ctx)
    if (rows === 0) reader.spanActive++
    rows++
    const cells = splitCells(line.content, info.delimiter, line.number)
    assertCount(cells.length, leafCount, line.number, 'row cells', ctx)
    yield* emitRowObject(fields, cells, { next: 0 }, line.number)
  }
  if (rows > 0) reader.spanActive--
  const endLine = reader.lastNumber(header.number)
  if (ctx.strict && rows !== info.length) {
    throw toonError(endLine, `expected ${info.length} tabular rows, but got ${rows}`)
  }
  yield { type: 'endArray', line: endLine }
}

/** Row/key-value disambiguation at row depth (§9.3). */
function isRowLine(content: string, delimiter: string, line: number): boolean {
  const colon = findUnquoted(content, ':', line)
  if (colon === -1) return true
  const delim = findUnquoted(content, delimiter, line)
  if (delim === -1) return false
  return delim < colon
}

function* emitRowObject(
  fields: FieldNode[],
  cells: string[],
  cursor: { next: number },
  line: number,
): ParserGenerator {
  yield { type: 'startObject', line }
  for (const field of fields) {
    yield { type: 'key', key: field.name, line }
    if (field.children === undefined) {
      const cell = cells[cursor.next++] ?? ''
      yield { type: 'primitive', value: parseScalar(cell, line), line }
    } else {
      yield* emitRowObject(field.children, cells, cursor, line)
    }
  }
  yield { type: 'endObject', line }
}

// #endregion

// #region Keyed tabular objects (§9.5)

function* emitKeyedObject(reader: Reader, header: Line, info: Header, ctx: Ctx): ParserGenerator {
  const fields = info.fields as FieldNode[]
  assertNoDuplicateFields(fields, header.number, ctx)
  const leafCount = countLeaves(fields)
  const entryDepth = header.depth + 1
  yield { type: 'startObject', line: header.number }
  const seen = new Set<string>()
  let rows = 0
  while (true) {
    const line = yield* reader.peek()
    if (line === undefined || line.depth <= header.depth) break
    if (line.depth !== entryDepth) throw toonError(line.number, 'over-indented line', { column: line.depth * ctx.indentSize + 1 })
    const colon = findUnquoted(line.content, ':', line.number)
    if (colon === -1) {
      if (ctx.strict) throw toonError(line.number, 'expected a keyed entry row')
      yield* reader.take(ctx)
      continue
    }
    yield* reader.take(ctx)
    if (rows === 0) reader.spanActive++
    rows++
    const key = decodeKey(trimSpaces(line.content.slice(0, colon)), line.number)
    recordKey(seen, key, line.number, ctx)
    yield { type: 'key', key, line: line.number }
    const cells = splitCells(line.content.slice(colon + 1), info.delimiter, line.number)
    assertCount(cells.length, leafCount, line.number, 'entry row cells', ctx)
    yield* emitRowObject(fields, cells, { next: 0 }, line.number)
  }
  if (rows > 0) reader.spanActive--
  const endLine = reader.lastNumber(header.number)
  if (ctx.strict && rows !== info.length) {
    throw toonError(endLine, `expected ${info.length} entry rows, but got ${rows}`)
  }
  yield { type: 'endObject', line: endLine }
}

// #endregion

function assertCount(got: number, expected: number, line: number, what: string, ctx: Ctx): void {
  if (ctx.strict && got !== expected) {
    throw toonError(line, `expected ${expected} ${what}, but got ${got}`)
  }
}

function checkDepth(depth: number, line: number, ctx: Ctx): void {
  if (ctx.maxDepth !== 0 && depth > ctx.maxDepth) {
    throw toonError(line, `maximum nesting depth exceeded (maxDepth ${ctx.maxDepth})`)
  }
}

function assertHeaderDepth(
  fields: FieldNode[] | undefined,
  line: number,
  ctx: Ctx,
  depth = 1,
): void {
  if (fields === undefined) return
  checkDepth(depth, line, ctx)
  for (const field of fields) {
    if (field.children !== undefined) assertHeaderDepth(field.children, line, ctx, depth + 1)
  }
}

export { ToonError }

/**
 * Synchronously decodes lines with at most two classified lines of lookahead.
 */
export function* decodeStreamSync(
  source: Iterable<string>,
  options?: DecodeStreamOptions,
): Generator<ToonEvent> {
  const context = decodeContext(options)
  const classifier = new LineClassifier(context)
  const lines = classifyLines(source, classifier)
  const parser = parseEvents(context)
  let step = parser.next()
  try {
    while (!step.done) {
      if (step.value === NEED_LINE) {
        const next = lines.next()
        step = parser.next(next.done ? undefined : next.value)
      } else {
        yield step.value as ToonEvent
        step = parser.next()
      }
    }
  } catch (error) {
    throw withSource(error, classifier)
  } finally {
    parser.return()
    lines.return(undefined)
  }
}

/** Asynchronously decodes lines with the same bounded-lookahead parser. */
export async function* decodeStream(
  source: AsyncIterable<string> | Iterable<string>,
  options?: DecodeStreamOptions,
): AsyncGenerator<ToonEvent> {
  const context = decodeContext(options)
  const classifier = new LineClassifier(context)
  const lines = classifyLinesAsync(source, classifier)
  const parser = parseEvents(context)
  let step = parser.next()
  try {
    while (!step.done) {
      if (step.value === NEED_LINE) {
        const next = await lines.next()
        step = parser.next(next.done ? undefined : next.value)
      } else {
        yield step.value as ToonEvent
        step = parser.next()
      }
    }
  } catch (error) {
    throw withSource(error, classifier)
  } finally {
    parser.return()
    await lines.return(undefined)
  }
}

function withSource(error: unknown, classifier: LineClassifier): unknown {
  if (!(error instanceof ToonError) || error.source !== undefined) return error
  return new ToonDecodeError(error.reason, {
    line: error.line,
    column: error.column,
    source: classifier.sourceByLine.get(error.line),
    cause: error,
  })
}

/** Canonical line-to-event entry point, preserving the source's iteration mode. */
export function decodeFromLines(
  source: AsyncIterable<string>,
  options?: DecodeStreamOptions,
): AsyncGenerator<ToonEvent>
export function decodeFromLines(
  source: Iterable<string>,
  options?: DecodeStreamOptions,
): Generator<ToonEvent>
export function decodeFromLines(
  source: AsyncIterable<string> | Iterable<string>,
  options?: DecodeStreamOptions,
): AsyncGenerator<ToonEvent> | Generator<ToonEvent> {
  return Symbol.asyncIterator in source
    ? decodeStream(source as AsyncIterable<string>, options)
    : decodeStreamSync(source as Iterable<string>, options)
}
