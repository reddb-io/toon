import { canonicalKey, needsQuotes, primitiveText, quoteString } from '../lexical.js'
import { toonError } from '../errors.js'
import { DEFAULT_MAX_DEPTH } from '../constants.js'
import { resolveIndentSize } from '../indent.js'
import { resolveProfile, type ToonProfile } from '../profile.js'
import { isPlainObject, isPrimitive, normalizeValue } from './normalize.js'
import { isRawString } from './raw-string.js'
import { applyReplacer, type EncodeReplacer } from './replacer.js'
import { keyedFields, tabularFields, type FieldNode } from './shape.js'
import { cyclicDiscriminatedArrayWire } from '../cyclic.js'

export interface EncodeOptions {
  /** 'canonical' suppresses all RedDB extensions, even if requested. */
  profile?: ToonProfile
  delimiter?: ',' | '|' | '\t'
  /** Positive integer spaces per nesting level. Defaults to 2. */
  indentSize?: number
  /** @deprecated Use indentSize. */
  indent?: number
  replacer?: EncodeReplacer
  cyclicDiscriminatedArrays?: boolean
  primitiveArrayColumns?: boolean
  objectArrayColumns?: boolean
  maxDepth?: number
}

interface ResolvedOptions {
  delimiter: ',' | '|' | '\t'
  indentSize: number
  maxDepth: number
  primitiveArrayColumns: boolean
  objectArrayColumns: boolean
}

/** Encodes normalized JSON using the canonical v4.4 forms. */
export function encode(input: unknown, options: EncodeOptions = {}): string {
  return renderLines(input, options).join('\n')
}

/** Encodes normalized JSON as TOON lines without trailing newlines. */
export function encodeLines(input: unknown, options: EncodeOptions = {}): Iterable<string> {
  return renderLines(input, options)
}

function renderLines(input: unknown, options: EncodeOptions): string[] {
  const extensions = resolveProfile(options.profile) === 'reddb'
  const delimiter = options.delimiter ?? ','
  if (![',', '|', '\t'].includes(delimiter)) throw new TypeError('invalid delimiter')
  const indentSize = resolveIndentSize(options)
  const rawMaxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxDepth = rawMaxDepth === Number.POSITIVE_INFINITY
    ? 0
    : Math.max(0, Math.floor(rawMaxDepth))
  const normalized = normalizeValue(input, maxDepth)
  const value = options.replacer
    ? applyReplacer(normalized, options.replacer)
    : normalized
  const resolved = {
    delimiter,
    indentSize,
    maxDepth,
    primitiveArrayColumns: extensions && options.primitiveArrayColumns === true,
    objectArrayColumns: extensions && options.objectArrayColumns === true,
  }
  if (extensions && options.cyclicDiscriminatedArrays === true) {
    const cyclic = cyclicDiscriminatedArrayWire(value)
    if (cyclic !== undefined) return cyclic.trimEnd().split('\n')
  }
  return encodeValue(value, resolved)
}

function encodeValue(value: any, options: ResolvedOptions): string[] {
  if (isPrimitive(value)) return [rootPrimitiveText(value, options.delimiter)]
  if (Array.isArray(value)) return encodeArray(undefined, value, 0, options)
  const fields = keyedFields(value, options)
  if (fields !== undefined) return encodeTable(undefined, value, fields, 0, options)
  const lines: string[] = []
  appendObject(lines, value, 0, options)
  return lines
}

const BYTE_ORDER_MARK = '\uFEFF'

/**
 * A U+FEFF that starts the document is a byte-order mark the decoder removes
 * (§12), so a root string beginning with one is quoted to keep its content.
 */
function rootPrimitiveText(value: any, delimiter: ResolvedOptions['delimiter']): string {
  if (typeof value === 'string' && value.startsWith(BYTE_ORDER_MARK)) return quoteString(value)
  if (isRawString(value) && value.value.startsWith(BYTE_ORDER_MARK)) {
    throw new TypeError(`Raw root string must not start with U+FEFF: ${JSON.stringify(value.value)}`)
  }
  return primitiveText(value, delimiter)
}

function appendObject(lines: string[], value: Record<string, any>, depth: number, options: ResolvedOptions): void {
  const keys = Object.keys(value)
  if (keys.length === 0) return
  checkDepth(depth, options)
  for (const key of keys) appendField(lines, key, value[key], depth, options)
}

function appendField(
  lines: string[], key: string, value: any, depth: number, options: ResolvedOptions, listHead = false,
): void {
  if (Array.isArray(value)) {
    for (const line of encodeArray(key, value, depth, options, listHead)) lines.push(line)
    return
  }
  const prefix = indentation(depth, options) + (listHead ? '- ' : '') + canonicalKey(key)
  if (isPrimitive(value)) {
    lines.push(`${prefix}: ${primitiveText(value, options.delimiter)}`)
    return
  }
  const fields = keyedFields(value, options)
  if (fields !== undefined) {
    for (const line of encodeTable(key, value, fields, depth, options, listHead)) lines.push(line)
    return
  }
  lines.push(`${prefix}:`)
  appendObject(lines, value, depth + (listHead ? 2 : 1), options)
}

function encodeTable(
  key: string | undefined,
  value: Record<string, any> | any[],
  fields: FieldNode[],
  depth: number,
  options: ResolvedOptions,
  listHead = false,
): string[] {
  checkDepth(depth, options)
  checkFieldDepth(fields, depth + 1, options)
  const keyed = !Array.isArray(value)
  const rows = keyed ? Object.entries(value) : value
  const prefix = indentation(depth, options) + (listHead ? '- ' : '')
  const rowDepth = depth + (listHead ? 2 : 1)
  const rowIndent = indentation(rowDepth, options)
  const lines = [prefix + header(key, rows.length, fields, options.delimiter, keyed)]
  const cells = fields.every(isScalarColumn) ? new Array<string>(fields.length) : undefined
  for (const row of rows) {
    const label = keyed ? canonicalKey(row[0]) + ': ' : ''
    const record = keyed ? row[1] : row
    if (cells) {
      for (let i = 0; i < fields.length; i++) {
        cells[i] = primitiveText(record[fields[i].name], options.delimiter)
      }
      lines.push(rowIndent + label + cells.join(options.delimiter))
      continue
    }
    const encoded = encodeTabularRow(record, fields, rowDepth + 1, options)
    lines.push(rowIndent + label + encoded.cells)
    lines.push(...encoded.children)
  }
  return lines
}

function isScalarColumn(field: FieldNode): boolean {
  return field.children === undefined && field.fixedLength === undefined &&
    field.listDelimiter === undefined && !field.childTable && !field.self
}

function encodeArray(
  key: string | undefined,
  value: any[],
  depth: number,
  options: ResolvedOptions,
  listHead = false,
): string[] {
  checkDepth(depth, options)
  const prefix = indentation(depth, options) + (listHead ? '- ' : '')
  if (value.length === 0) return [key === undefined ? `${prefix}[]` : `${prefix}${canonicalKey(key)}: []`]
  if (value.every(isPrimitive)) {
    return [
      prefix + header(key, value.length, undefined, options.delimiter) + ' ' + encodeCells(value, options.delimiter),
    ]
  }
  if (!listHead || value.every(isPlainObject)) {
    const fields = tabularFields(value, options)
    if (fields !== undefined) return encodeTable(key, value, fields, depth, options, listHead)
  }

  const lines = [prefix + header(key, value.length, undefined, options.delimiter)]
  const itemDepth = depth + (listHead ? 2 : 1)
  for (const item of value) lines.push(...encodeListItem(item, itemDepth, options))
  return lines
}

function encodeListItem(value: any, depth: number, options: ResolvedOptions): string[] {
  checkDepth(depth, options)
  const prefix = indentation(depth, options) + '-'
  if (isPrimitive(value)) return [`${prefix} ${primitiveText(value, options.delimiter)}`]
  if (Array.isArray(value)) {
    const first = `${prefix} ${header(undefined, value.length, undefined, options.delimiter)}`
    if (value.length === 0) return [first]
    if (value.every(isPrimitive)) return [`${first} ${encodeCells(value, options.delimiter)}`]
    const lines = [first]
    for (const item of value) lines.push(...encodeListItem(item, depth + 1, options))
    return lines
  }

  const entries = Object.entries(value)
  if (entries.length === 0) return [prefix]
  const [firstKey, firstValue] = entries[0]
  const lines: string[] = []
  appendField(lines, firstKey, firstValue, depth, options, true)
  if (entries.length > 1) checkDepth(depth + 1, options)
  for (let i = 1; i < entries.length; i++) {
    const [key, child] = entries[i]
    appendField(lines, key, child, depth + 1, options)
  }
  return lines
}

function header(
  key: string | undefined,
  length: number,
  fields: FieldNode[] | undefined,
  delimiter: string,
  keyed = false,
): string {
  const encodedKey = key === undefined ? '' : canonicalKey(key)
  const marker = keyed ? ':' : ''
  const delimiterMarker = delimiter === ',' ? '' : delimiter
  const fieldText = fields === undefined ? '' : `{${formatFields(fields, delimiter)}}`
  return `${encodedKey}[${length}${marker}${delimiterMarker}]${fieldText}:`
}

function formatFields(fields: FieldNode[], delimiter: string): string {
  return fields
    .map((field) => {
      const name = canonicalKey(field.name)
      if (field.listDelimiter !== undefined) return `${name}[${field.listDelimiter}]`
      if (field.fixedLength !== undefined) {
        const delimiterMarker = delimiter === ',' ? '' : delimiter
        return `${name}[${field.fixedLength}${delimiterMarker}]`
      }
      return name + (field.children === undefined ? '' : `{${formatFields(field.children, delimiter)}}`)
    })
    .join(delimiter)
}

function encodeTabularRow(
  value: any,
  fields: FieldNode[],
  childDepth: number,
  options: ResolvedOptions,
): { cells: string; children: string[] } {
  const cells: string[] = []
  const children: string[] = []

  for (const field of fields) {
    const nested = field.self === true ? value : value[field.name]
    if (field.childTable === true) {
      cells.push(String(nested.length))
      for (const child of nested) {
        const encoded = encodeTabularRow(child, field.children ?? [], childDepth + 1, options)
        children.push(indentation(childDepth, options) + encoded.cells, ...encoded.children)
      }
    } else if (field.fixedLength !== undefined) {
      cells.push(...nested.map((item) => primitiveText(item, options.delimiter)))
    } else if (field.listDelimiter !== undefined) {
      cells.push(
        nested
          .map((item) => primitiveListItemText(item, options.delimiter, field.listDelimiter))
          .join(field.listDelimiter),
      )
    } else if (field.children !== undefined) {
      const encoded = encodeTabularRow(nested, field.children, childDepth, options)
      cells.push(encoded.cells)
      children.push(...encoded.children)
    } else {
      cells.push(primitiveText(nested, options.delimiter))
    }
  }

  return { cells: cells.join(options.delimiter), children }
}

function primitiveListItemText(value: any, activeDelimiter: string, listDelimiter: string): string {
  if (typeof value !== 'string') return primitiveText(value, activeDelimiter)
  return needsQuotes(value, activeDelimiter) || value.includes(listDelimiter)
    ? quoteString(value)
    : value
}

function encodeCells(values: any[], delimiter: string): string {
  return values.map((value) => primitiveText(value, delimiter)).join(delimiter)
}

function indentation(depth: number, options: ResolvedOptions): string {
  return ' '.repeat(depth * options.indentSize)
}

function checkDepth(depth: number, options: ResolvedOptions): void {
  if (options.maxDepth !== 0 && depth > options.maxDepth) {
    throw toonError(0, `maximum nesting depth exceeded (maxDepth ${options.maxDepth})`)
  }
}

function checkFieldDepth(
  fields: FieldNode[],
  depth: number,
  options: ResolvedOptions,
): void {
  checkDepth(depth, options)
  for (const field of fields) {
    if (field.children !== undefined) checkFieldDepth(field.children, depth + 1, options)
  }
}
