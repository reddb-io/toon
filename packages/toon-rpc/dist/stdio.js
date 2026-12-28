/**
 * stdio transport for TOON-RPC (Node.js).
 *
 * A stdin/stdout pipe is a byte stream, so this transport speaks the
 * length-prefixed stream framing profile from `framing.ts` — one frame per
 * complete RPC document, reassembled across arbitrary chunk splits. The
 * streams are injectable for tests and for embedding a child process's
 * pipes; they default to this process's stdin/stdout.
 */
import { FramedQueue } from './framed-transport.js';
import { asTransportError } from './internal.js';
export class StdioTransport {
    kind = 'duplex';
    documents;
    input;
    output;
    started = false;
    closed = false;
    constructor(options = {}) {
        this.documents = new FramedQueue(options.limits);
        this.input = options.input ?? process.stdin;
        this.output = options.output ?? process.stdout;
    }
    async open() {
        if (this.started)
            return;
        this.started = true;
        this.input.on('data', (chunk) => {
            this.documents.read(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk);
        });
        this.input.on('error', (error) => this.documents.failWith(asTransportError(error)));
        this.input.on('end', () => this.documents.finish());
    }
    async send(document, options) {
        await this.open();
        this.documents.checkSend(options);
        if (this.closed)
            throw new Error('TOON-RPC stdio transport is closed');
        await this.documents.write(this.output, document);
    }
    receive(options) {
        void this.open();
        return this.documents.iterate(options);
    }
    async close() {
        if (this.closed)
            return;
        this.closed = true;
        this.documents.end();
        this.input.pause?.();
    }
}
export function createStdioTransport(options = {}) {
    return new StdioTransport(options);
}
//# sourceMappingURL=stdio.js.map