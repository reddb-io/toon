/**
 * Server-Sent Events transport for TOON-RPC.
 *
 * SSE composes a duplex profile out of two HTTP legs: documents travel to the
 * server as POST bodies, and documents travel back as complete `data:` events
 * on one long-lived event stream. A multi-line TOON document arrives as one
 * event whose data lines rejoin with LF exactly as the SSE specification
 * defines, so document boundaries are the event boundaries.
 *
 * Built on fetch streaming rather than EventSource: EventSource cannot POST,
 * cannot send headers, and cannot abort deterministically.
 */
import { TOON_RPC_CONTENT_TYPE } from './http.js';
import { TransportQueue, abortError, asTransportError } from './internal.js';
export class SseTransportError extends Error {
    status;
    constructor(status, statusText) {
        super(`TOON-RPC SSE request failed: ${status} ${statusText}`.trimEnd());
        this.status = status;
        this.name = 'SseTransportError';
    }
}
export class SseTransport {
    kind = 'duplex';
    documents;
    url;
    postUrl;
    headers;
    fetchImpl;
    lifetime = new AbortController();
    pumpPromise;
    closed = false;
    constructor(options) {
        this.documents = new TransportQueue(options.limits);
        this.url = String(options.url);
        this.postUrl = String(options.postUrl ?? options.url);
        this.headers = { ...options.headers };
        this.fetchImpl = options.fetch ?? fetch;
    }
    open(options) {
        return this.documents.open(() => this.connect(), options);
    }
    receive(options) {
        return this.documents.iterate(options);
    }
    async send(document, options) {
        await this.open(options);
        this.documents.checkSend(options, this.lifetime.signal);
        const response = await this.fetchImpl(this.postUrl, {
            method: 'POST',
            body: document,
            headers: { 'Content-Type': TOON_RPC_CONTENT_TYPE, ...this.headers },
            signal: options?.signal ?? this.lifetime.signal,
        });
        await response.arrayBuffer().catch(() => undefined);
        if (!response.ok) {
            throw new SseTransportError(response.status, response.statusText ?? '');
        }
    }
    async close() {
        if (this.closed)
            return;
        this.closed = true;
        this.documents.end();
        this.lifetime.abort(abortError());
        await this.pumpPromise?.catch(() => undefined);
    }
    async connect() {
        const response = await this.fetchImpl(this.url, {
            method: 'GET',
            headers: { Accept: 'text/event-stream', ...this.headers },
            signal: this.lifetime.signal,
        });
        if (!response.ok) {
            await response.arrayBuffer().catch(() => undefined);
            throw new SseTransportError(response.status, response.statusText ?? '');
        }
        if (!response.body)
            throw new Error('TOON-RPC SSE stream has no body');
        this.pumpPromise = this.pump(response.body);
    }
    async pump(body) {
        const reader = body.getReader();
        const parser = new SseEventParser((data) => {
            this.documents.push(new TextEncoder().encode(data));
        }, this.documents.limits.maxFrameBytes);
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                if (value)
                    parser.push(value);
            }
            this.documents.end();
        }
        catch (error) {
            if (this.closed || this.lifetime.signal.aborted) {
                this.documents.end();
                return;
            }
            this.documents.failWith(asTransportError(error));
        }
    }
}
export function createSseTransport(options) {
    return new SseTransport(options);
}
/** Minimal SSE parser: only complete events with data dispatch a document. */
class SseEventParser {
    onEvent;
    maxEventBytes;
    decoder = new TextDecoder('utf-8');
    buffer = '';
    dataLines = [];
    pendingLength = 0;
    constructor(onEvent, maxEventBytes) {
        this.onEvent = onEvent;
        this.maxEventBytes = maxEventBytes;
    }
    push(chunk) {
        this.buffer += this.decoder.decode(chunk, { stream: true });
        for (;;) {
            const lineEnd = this.buffer.indexOf('\n');
            if (lineEnd === -1) {
                // Characters, not bytes: a UTF-16 length never exceeds the UTF-8 one.
                if (this.pendingLength + this.buffer.length > this.maxEventBytes) {
                    throw new Error('TOON-RPC SSE event exceeds the size limit');
                }
                return;
            }
            let line = this.buffer.slice(0, lineEnd);
            this.buffer = this.buffer.slice(lineEnd + 1);
            if (line.endsWith('\r'))
                line = line.slice(0, -1);
            this.processLine(line);
        }
    }
    processLine(line) {
        if (line === '') {
            if (this.dataLines.length)
                this.onEvent(this.dataLines.join('\n'));
            this.dataLines = [];
            this.pendingLength = 0;
            return;
        }
        if (line !== 'data' && !line.startsWith('data:'))
            return;
        let value = line.slice(5);
        if (value.startsWith(' '))
            value = value.slice(1);
        this.dataLines.push(value);
        this.pendingLength += value.length + 1;
        if (this.pendingLength > this.maxEventBytes) {
            throw new Error('TOON-RPC SSE event exceeds the size limit');
        }
    }
}
//# sourceMappingURL=sse.js.map