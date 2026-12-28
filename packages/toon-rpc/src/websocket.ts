/**
 * WebSocket transport for TOON-RPC.
 *
 * WebSocket is a framed duplex transport: every frame carries exactly one
 * complete RPC document. Text frames are decoded as UTF-8 documents; binary
 * frames are documents as-is; any other payload kind is a deterministic
 * transport failure, never a silent drop.
 *
 * The same class drives a browser `WebSocket` and the `ws` package's
 * `WebSocket` — both expose the addEventListener surface this transport
 * codes against. Pass the implementation via `options.webSocket` where the
 * global is absent (Node below 22, or to inject a test double).
 */

import type { DuplexTransport, TransportOperationOptions } from './transport.js';
import { TransportQueue, asTransportError } from './internal.js';
import type { Limits } from './limits.js';

interface WebSocketLike {
  readonly readyState: number;
  binaryType: string;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (event: never) => void, options?: { once?: boolean }): void;
}

interface WebSocketConstructor {
  new (url: string): WebSocketLike;
  readonly OPEN?: number;
}

export interface WebSocketTransportOptions {
  url: string | URL;
  /** WebSocket implementation; defaults to the global WebSocket. */
  webSocket?: WebSocketConstructor;
  /** Message size and receive queue caps; defaults to `DEFAULT_LIMITS`. */
  limits?: Partial<Pick<Limits, 'maxFrameBytes' | 'maxQueuedDocuments'>>;
}

const WS_OPEN = 1;

export class WebSocketTransport implements DuplexTransport {
  readonly kind = 'duplex' as const;
  private readonly documents: TransportQueue;
  private readonly url: string;
  private readonly implementation: WebSocketConstructor;
  private socket: WebSocketLike | undefined;
  private closePromise: Promise<void> | undefined;
  private resolveClosed: (() => void) | undefined;
  private readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  constructor(options: WebSocketTransportOptions) {
    this.documents = new TransportQueue(options.limits);
    this.url = String(options.url);
    const implementation =
      options.webSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket;
    if (!implementation) {
      throw new Error('No WebSocket implementation available; pass options.webSocket');
    }
    this.implementation = implementation;
  }

  open(options?: TransportOperationOptions): Promise<void> {
    return this.documents.open(() => this.connect(), options);
  }

  receive(options?: TransportOperationOptions): AsyncIterable<Uint8Array> {
    return this.documents.iterate(options);
  }

  async send(document: Uint8Array, options?: TransportOperationOptions): Promise<void> {
    await this.open(options);
    this.documents.checkSend(options);
    const socket = this.socket;
    if (!socket || socket.readyState !== WS_OPEN) {
      throw new Error('TOON-RPC WebSocket transport is not open');
    }
    socket.send(document);
  }

  close(): Promise<void> {
    this.closePromise ??= (async () => {
      const socket = this.socket;
      this.documents.end();
      if (!socket) {
        this.resolveClosed?.();
        return;
      }
      try {
        socket.close(1000, 'client closed');
      } catch {
        this.resolveClosed?.();
        return;
      }
      await this.closed;
    })();
    return this.closePromise;
  }

  private connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let socket: WebSocketLike;
      try {
        socket = new this.implementation(this.url);
      } catch (error) {
        reject(asTransportError(error));
        return;
      }
      this.socket = socket;
      socket.binaryType = 'arraybuffer';

      let opening = true;
      socket.addEventListener('open', () => {
        opening = false;
        resolve();
      }, { once: true });
      socket.addEventListener('error', (event: { error?: unknown; message?: string }) => {
        const error = asTransportError(
          event?.error ?? new Error(event?.message ?? 'WebSocket error')
        );
        if (opening) reject(error);
        opening = false;
        this.documents.failWith(error);
      });
      socket.addEventListener('close', () => {
        if (opening) reject(new Error('WebSocket closed before opening'));
        opening = false;
        this.documents.end();
        this.resolveClosed?.();
      });
      socket.addEventListener('message', (event: { data: unknown }) => {
        const document = normalizeFramePayload(event.data);
        if (document instanceof Uint8Array && !(document.length > this.documents.limits.maxFrameBytes)) {
          this.documents.push(document);
          return;
        }
        const unsupported = document instanceof Error;
        this.documents.failWith(unsupported ? document : new Error('TOON-RPC WebSocket message exceeds the size limit'));
        try {
          if (unsupported) socket.close(1003, 'unsupported frame payload');
          else socket.close(1009, 'message too big');
        } catch {
          // The failure is already recorded; closing is best-effort.
        }
      });
    });
  }
}

export function createWebSocketTransport(options: WebSocketTransportOptions): WebSocketTransport {
  return new WebSocketTransport(options);
}

/** Node convenience: a transport backed by the `ws` package's WebSocket. */
export async function createNodeWebSocketTransport(url: string | URL): Promise<WebSocketTransport> {
  const module = (await import('ws')) as unknown as {
    WebSocket?: WebSocketConstructor;
    default?: WebSocketConstructor;
  };
  const implementation = module.WebSocket ?? module.default;
  if (!implementation) throw new Error("The 'ws' package did not provide a WebSocket export");
  return new WebSocketTransport({ url, webSocket: implementation });
}

function normalizeFramePayload(data: unknown): Uint8Array | Error {
  if (typeof data === 'string') return new TextEncoder().encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
  }
  return new Error(
    `TOON-RPC WebSocket transport received an unsupported frame payload: ${describePayload(data)}`
  );
}

function describePayload(data: unknown): string {
  if (data === null) return 'null';
  if (typeof data !== 'object') return typeof data;
  return data.constructor?.name ?? 'object';
}
