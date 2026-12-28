import { DEFAULT_LIMITS, resolveLimits } from './limits.js';
export const utf8Encoder = new TextEncoder();
export const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });
/**
 * Single-consumer document queue backing every duplex transport's receive
 * iterator: producers push complete documents, exactly one consumer drains
 * them, and end/fail settle the stream deterministically.
 */
export class DocumentQueue {
    capacity;
    items = [];
    waiter;
    ended = false;
    failure;
    consumed = false;
    constructor(capacity = DEFAULT_LIMITS.maxQueuedDocuments) {
        this.capacity = capacity;
    }
    /** Queue a document. Past capacity the stream fails instead of growing. */
    push(document) {
        if (this.ended)
            return;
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
    end(error) {
        if (this.ended)
            return;
        this.ended = true;
        this.failure = error;
        if (error)
            this.waiter?.reject(error);
        else
            this.waiter?.resolve({ value: undefined, done: true });
        this.waiter = undefined;
    }
    /** Fail the stream; queued documents are still delivered first. */
    fail(error) {
        this.end(error);
    }
    /**
     * The stream of documents. A supplied abort signal ends iteration promptly
     * without failing the transport. Only one consumer may ever attach.
     */
    iterate(options) {
        if (this.consumed) {
            throw new Error('TOON-RPC transport receive stream supports a single consumer');
        }
        this.consumed = true;
        const signal = options?.signal;
        const done = { value: undefined, done: true };
        const cancel = () => {
            this.waiter?.resolve(done);
            this.waiter = undefined;
        };
        const next = () => {
            if (signal?.aborted)
                return Promise.resolve(done);
            const queued = this.items.shift();
            if (queued !== undefined)
                return Promise.resolve({ value: queued, done: false });
            if (this.failure)
                return Promise.reject(this.failure);
            if (this.ended)
                return Promise.resolve(done);
            return new Promise((resolve, reject) => {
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
export function raceSignal(operation, signal) {
    if (!signal)
        return operation;
    if (signal.aborted)
        return Promise.reject(abortError());
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(abortError());
        signal.addEventListener('abort', onAbort, { once: true });
        operation.then((value) => {
            signal.removeEventListener('abort', onAbort);
            resolve(value);
        }, (error) => {
            signal.removeEventListener('abort', onAbort);
            reject(error);
        });
    });
}
export function abortError() {
    const error = new Error('TOON-RPC transport operation was aborted');
    error.name = 'TransportAbortError';
    return error;
}
export function asTransportError(error) {
    return error instanceof Error ? error : new Error(String(error));
}
export class TransportQueue extends DocumentQueue {
    limits;
    error;
    opening;
    constructor(overrides) {
        const limits = resolveLimits(overrides);
        super(limits.maxQueuedDocuments);
        this.limits = limits;
    }
    open(connect, options) {
        return (this.opening ??= raceSignal(connect(), options?.signal));
    }
    checkSend(options, lifetime) {
        if (options?.signal?.aborted || lifetime?.aborted)
            throw abortError();
        if (this.error)
            throw this.error;
    }
    failWith(error) {
        this.error ??= error;
        this.fail(error);
    }
}
//# sourceMappingURL=internal.js.map