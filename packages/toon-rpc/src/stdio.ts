/**
 * stdio transport for TOON-RPC (Node.js).
 *
 * A stdin/stdout pipe is a byte stream, so this transport speaks the
 * length-prefixed stream framing profile from `framing.ts` — one frame per
 * complete RPC document, reassembled across arbitrary chunk splits. The
 * streams are injectable for tests and for embedding a child process's
 * pipes; they default to this process's stdin/stdout.
 */

import type { Readable, Writable } from 'node:stream';
import type { DuplexTransport, TransportOperationOptions } from './transport.js';
import { FramedQueue } from './framed-transport.js';
import { asTransportError } from './internal.js';
import type { Limits } from './limits.js';

export interface StdioTransportOptions {
  input?: Readable;
  output?: Writable;
  /** Frame size and receive queue caps; defaults to `DEFAULT_LIMITS`. */
  limits?: Partial<Pick<Limits, 'maxFrameBytes' | 'maxQueuedDocuments'>>;
}

export class StdioTransport implements DuplexTransport {
  readonly kind = 'duplex' as const;
  private readonly documents: FramedQueue;
  private readonly input: Readable;
  private readonly output: Writable;
  private started = false;
  private closed = false;

  constructor(options: StdioTransportOptions = {}) {
    this.documents = new FramedQueue(options.limits);
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
  }

  async open(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.input.on('data', (chunk: Buffer | string) => {
      this.documents.read(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
    });
    this.input.on('error', (error: Error) => this.documents.failWith(asTransportError(error)));
    this.input.on('end', () => this.documents.finish());
  }

  async send(document: Uint8Array, options?: TransportOperationOptions): Promise<void> {
    await this.open();
    this.documents.checkSend(options);
    if (this.closed) throw new Error('TOON-RPC stdio transport is closed');
    await this.documents.write(this.output, document);
  }

  receive(options?: TransportOperationOptions): AsyncIterable<Uint8Array> {
    void this.open();
    return this.documents.iterate(options);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.documents.end();
    this.input.pause?.();
  }
}

export function createStdioTransport(options: StdioTransportOptions = {}): StdioTransport {
  return new StdioTransport(options);
}
