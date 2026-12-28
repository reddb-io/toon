import type { TransportOperationOptions } from './transport.js';
import { DEFAULT_LIMITS, resolveLimits, type Limits } from './limits.js';

export const utf8Encoder = new TextEncoder();
export const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Single-consumer document queue backing every duplex transport's receive
 * iterator: producers push complete documents, exactly one consumer drains
 * them, and end/fail settle the stream deterministically.
 */
export class DocumentQueue {
  private readonly items: Uint8Array[] = [];
  private waiter:
    | { resolve: (result: IteratorResult<Uint8Array>) => void; reject: (error: Error) => void }
    | undefined;
  private ended = false;
  private failure: Error | undefined;
  private consumed = false;

  constructor(private readonly capacity: number = DEFAULT_LIMITS.maxQueuedDocuments) {}

  /** Queue a document. Past capacity the stream fails instead of growing. */
  push(document: Uint8Array): void {
    if (this.ended) return;
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = undefined;
      waiter.resolve({ value: document, done: false });
      return;
    }
    if (this.items.length >= this.capacity) {
      this.fail(new Error('TOON-RPC receive queue overflow'));
      return;
    }
    this.items.push(document);
  }

  /** End the stream cleanly; queued documents are still delivered first. */
  end(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    if (error) this.waiter?.reject(error);
    else this.waiter?.resolve({ value: undefined, done: true });
    this.waiter = undefined;
  }

  /** Fail the stream; queued documents are still delivered first. */
  fail(error: Error): void {
    this.end(error);
  }

  /**
   * The stream of documents. A supplied abort signal ends iteration promptly
   * without failing the transport. Only one consumer may ever attach.
   */
  iterate(options?: TransportOperationOptions): AsyncIterable<Uint8Array> {
    if (this.consumed) {
      throw new Error('TOON-RPC transport receive stream supports a single consumer');
    }
    this.consumed = true;
    const signal = options?.signal;

    const done = { value: undefined, done: true } as const;
    const cancel = () => {
      this.waiter?.resolve(done);
      this.waiter = undefined;
    };
    const next = (): Promise<IteratorResult<Uint8Array>> => {
      if (signal?.aborted) return Promise.resolve(done);
      const queued = this.items.shift();
      if (queued !== undefined) return Promise.resolve({ value: queued, done: false });
      if (this.failure) return Promise.reject(this.failure);
      if (this.ended) return Promise.resolve(done);
      return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
        this.waiter = { resolve, reject };
        signal?.addEventListener('abort', cancel, { once: true });
      });
    };

    return {
      [Symbol.asyncIterator]: () => ({
        next,
        return: () => Promise.resolve(done),
      }),
    };
  }
}

/** Race an operation against an abort signal without leaking listeners. */
export function raceSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return operation;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    operation.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

export function abortError(): Error {
  const error = new Error('TOON-RPC transport operation was aborted');
  error.name = 'TransportAbortError';
  return error;
}

export function asTransportError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export class TransportQueue extends DocumentQueue {
  readonly limits: Limits;
  error?: Error;
  private opening?: Promise<void>;

  constructor(overrides?: Partial<Limits>) {
    const limits = resolveLimits(overrides);
    super(limits.maxQueuedDocuments);
    this.limits = limits;
  }

  open(connect: () => Promise<void>, options?: TransportOperationOptions): Promise<void> {
    return (this.opening ??= raceSignal(connect(), options?.signal));
  }

  checkSend(options?: TransportOperationOptions, lifetime?: AbortSignal): void {
    if (options?.signal?.aborted || lifetime?.aborted) throw abortError();
    if (this.error) throw this.error;
  }

  failWith(error: Error): void {
    this.error ??= error;
    this.fail(error);
  }
}
