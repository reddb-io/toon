/**
 * Length-prefixed stream framing for TOON-RPC byte-stream transports.
 *
 * The core protocol operates on complete RPC documents, and byte streams
 * (TCP, Unix sockets, stdio) carry no document boundaries of their own. This
 * profile makes the boundary explicit instead of inferring it from newlines,
 * which a multi-line TOON document cannot guarantee to be free of:
 *
 *     frame = length , LF , payload , LF
 *
 * where `length` is the payload size in bytes as ASCII decimal digits with no
 * sign or leading zeros (a lone `0` is valid), LF is byte 0x0A, and `payload`
 * is exactly `length` bytes of one complete RPC document. The trailing LF is
 * a frame terminator, not part of the payload. Any deviation — a non-digit in
 * the length, a missing terminator, a length too large to represent — is a
 * framing error, and a decoder MUST fail the stream rather than resynchronize.
 */

import { DEFAULT_LIMITS } from './limits.js';

/** Longest accepted length header: 15 digits keeps the value a safe integer. */
const MAX_LENGTH_DIGITS = 15;

const LF = 0x0a;
const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;

export class FramingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FramingError';
  }
}

/** Encode one complete RPC document as a single stream frame. */
export function encodeFrame(document: Uint8Array): Uint8Array {
  const header = String(document.length);
  const frame = new Uint8Array(header.length + document.length + 2);
  for (let i = 0; i < header.length; i++) frame[i] = header.charCodeAt(i);
  frame[header.length] = LF;
  frame.set(document, header.length + 1);
  frame[frame.length - 1] = LF;
  return frame;
}

/**
 * Incremental decoder: push arbitrary chunk splits in, pull complete
 * documents out. A framing violation throws and poisons the decoder —
 * the stream has no recoverable resynchronization point.
 */
export interface FrameDecoderOptions {
  /** Largest accepted payload; defaults to `DEFAULT_LIMITS.maxFrameBytes`. */
  maxFrameBytes?: number;
}

export class FrameDecoder {
  private buffer?: Uint8Array;
  private buffered = 0;
  private failure: FramingError | undefined;
  private readonly maxFrameBytes: number;

  constructor(options: FrameDecoderOptions = {}) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_LIMITS.maxFrameBytes;
  }

  /** Append a chunk and return every document completed by it, in order. */
  push(chunk: Uint8Array): Uint8Array[] {
    if (this.failure) throw this.failure;
    const documents: Uint8Array[] = [];
    if (!chunk.length) return documents;
    const input = this.buffer ? this.append(chunk) : chunk;
    let start = 0;
    while (start < input.length) {
      const end = input.indexOf(LF, start);
      if (end < 0) {
        if (input.length - start > MAX_LENGTH_DIGITS) {
          throw this.fail('frame length header is not terminated');
        }
        break;
      }
      const frameEnd = end + 1 + this.readLength(input, start, end);
      if (frameEnd >= input.length) break;
      if (input[frameEnd] !== LF) throw this.fail('frame payload is not terminated');
      documents.push(new Uint8Array(input.subarray(end + 1, frameEnd)));
      start = frameEnd + 1;
    }
    this.buffered = input.length - start;
    if (!this.buffered) this.buffer = undefined;
    else if (start || !this.buffer) this.buffer = new Uint8Array(input.subarray(start));
    return documents;
  }

  /** True when a partially received frame is still buffered. */
  get hasPartialFrame(): boolean {
    return this.buffered > 0;
  }

  /** Assert the stream ended cleanly on a frame boundary. */
  finish(): void {
    if (this.failure) throw this.failure;
    if (this.hasPartialFrame) {
      throw this.fail('stream ended inside a frame');
    }
  }

  private append(chunk: Uint8Array): Uint8Array {
    const required = this.buffered + chunk.length;
    let buffer = this.buffer!;
    if (required > buffer.length) {
      const capacity = Math.min(buffer.length * 2, this.maxFrameBytes + MAX_LENGTH_DIGITS + 2);
      const grown = new Uint8Array(Math.max(required, capacity));
      grown.set(buffer.subarray(0, this.buffered));
      this.buffer = buffer = grown;
    }
    buffer.set(chunk, this.buffered);
    return buffer.subarray(0, required);
  }

  private readLength(input: Uint8Array, start: number, end: number): number {
    if (end === start) throw this.fail('frame length is empty');
    if (end - start > MAX_LENGTH_DIGITS) {
      throw this.fail('frame length header is too long');
    }

    let length = 0;
    for (let i = start; i < end; i += 1) {
      const byte = input[i]!;
      if (byte < DIGIT_0 || byte > DIGIT_9) {
        throw this.fail('frame length is not a decimal integer');
      }
      length = length * 10 + (byte - DIGIT_0);
    }
    if (end - start > 1 && input[start] === DIGIT_0) {
      throw this.fail('frame length has a leading zero');
    }
    if (length > this.maxFrameBytes) {
      throw this.fail('frame payload exceeds the size limit');
    }

    return length;
  }

  private fail(detail: string): FramingError {
    this.buffer = undefined;
    this.buffered = 0;
    this.failure = new FramingError(`Invalid TOON-RPC stream frame: ${detail}`);
    return this.failure;
  }
}
