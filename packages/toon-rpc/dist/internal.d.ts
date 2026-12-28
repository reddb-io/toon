import type { TransportOperationOptions } from './transport.js';
import { type Limits } from './limits.js';
export declare const utf8Encoder: TextEncoder;
export declare const strictUtf8Decoder: TextDecoder;
/**
 * Single-consumer document queue backing every duplex transport's receive
 * iterator: producers push complete documents, exactly one consumer drains
 * them, and end/fail settle the stream deterministically.
 */
export declare class DocumentQueue {
    private readonly capacity;
    private readonly items;
    private waiter;
    private ended;
    private failure;
    private consumed;
    constructor(capacity?: number);
    /** Queue a document. Past capacity the stream fails instead of growing. */
    push(document: Uint8Array): void;
    /** End the stream cleanly; queued documents are still delivered first. */
    end(error?: Error): void;
    /** Fail the stream; queued documents are still delivered first. */
    fail(error: Error): void;
    /**
     * The stream of documents. A supplied abort signal ends iteration promptly
     * without failing the transport. Only one consumer may ever attach.
     */
    iterate(options?: TransportOperationOptions): AsyncIterable<Uint8Array>;
}
/** Race an operation against an abort signal without leaking listeners. */
export declare function raceSignal<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T>;
export declare function abortError(): Error;
export declare function asTransportError(error: unknown): Error;
export declare class TransportQueue extends DocumentQueue {
    readonly limits: Limits;
    error?: Error;
    private opening?;
    constructor(overrides?: Partial<Limits>);
    open(connect: () => Promise<void>, options?: TransportOperationOptions): Promise<void>;
    checkSend(options?: TransportOperationOptions, lifetime?: AbortSignal): void;
    failWith(error: Error): void;
}
//# sourceMappingURL=internal.d.ts.map