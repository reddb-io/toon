import { DEFAULT_INDENT } from './constants.js'

/** Resolve the alias once, before the encoder or decoder touches the input. */
export function resolveIndentSize(options?: { indentSize?: number, indent?: number }): number {
  const size = options?.indentSize ?? options?.indent ?? DEFAULT_INDENT
  if (!Number.isInteger(size) || size < 1) {
    throw new RangeError(`Invalid indentSize ${size}. It must be an integer of at least 1`)
  }
  return size
}
