/**
 * TCP transport for TOON-RPC (Node.js).
 *
 * TCP is a byte stream with no document boundaries of its own, so this
 * transport speaks the length-prefixed stream framing profile from
 * `framing.ts` — never newline inference. Each sent document becomes one
 * frame; received bytes are reassembled into complete documents across
 * arbitrary chunk splits.
 */

import * as net from 'node:net';
import type { DuplexTransport, TransportOperationOptions } from './transport.js';
import { FramedQueue, corkTurn } from './framed-transport.js';
import { asTransportError } from './internal.js';
import type { Limits } from './limits.js';

export interface TcpTransportOptions {
  host?: string;
  port?: number;
  /** Injectable socket factory; defaults to net.createConnection(port, host). */
  connect?: () => net.Socket;
  /** Frame size and receive queue caps; defaults to `DEFAULT_LIMITS`. */
  limits?: Partial<Pick<Limits, 'maxFrameBytes' | 'maxQueuedDocuments'>>;
}

export class TcpTransport implements DuplexTransport {
  readonly kind = 'duplex' as const;
  private readonly documents: FramedQueue;
  private readonly options: TcpTransportOptions;
  private socket: net.Socket | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(options: TcpTransportOptions) {
    if (!options.connect && (options.host === undefined || options.port === undefined)) {
      throw new TypeError('TcpTransport needs host and port, or a connect factory');
    }
    this.documents = new FramedQueue(options.limits);
    this.options = options;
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
    if (!socket || socket.destroyed || socket.writableEnded) {
      throw new Error('TOON-RPC TCP transport is not open');
    }
    if (!this.options.connect) corkTurn(socket);
    await this.documents.write(socket, document);
  }

  close(): Promise<void> {
    this.closePromise ??= new Promise<void>((resolve) => {
      this.documents.end();
      const socket = this.socket;
      if (!socket || socket.destroyed) {
        resolve();
        return;
      }
      socket.once('close', () => resolve());
      socket.destroy();
    });
    return this.closePromise;
  }

  private connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let socket: net.Socket;
      try {
        socket = this.options.connect
          ? this.options.connect()
          : net.createConnection({ host: this.options.host!, port: this.options.port!, noDelay: true });
      } catch (error) {
        reject(asTransportError(error));
        return;
      }
      this.socket = socket;

      let settled = false;
      const onConnect = () => {
        settled = true;
        resolve();
      };
      if (this.options.connect && !socket.connecting) onConnect();
      else socket.once('connect', onConnect);

      const destroy = () => socket.destroy();
      socket.on('data', (chunk: Buffer) => this.documents.read(chunk, destroy));
      socket.on('error', (error: Error) => {
        const failure = asTransportError(error);
        if (!settled) {
          settled = true;
          reject(failure);
        }
        this.documents.failWith(failure);
      });
      socket.on('close', () => {
        if (!settled) {
          settled = true;
          reject(this.documents.error ?? new Error('TCP connection closed before opening'));
          return;
        }
        this.documents.finish();
      });
    });
  }
}

export function createTcpTransport(options: TcpTransportOptions): TcpTransport {
  return new TcpTransport(options);
}
