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
import { TransportQueue, asTransportError } from './internal.js';
const WS_OPEN = 1;
export class WebSocketTransport {
    kind = 'duplex';
    documents;
    url;
    implementation;
    socket;
    closePromise;
    resolveClosed;
    closed = new Promise((resolve) => {
        this.resolveClosed = resolve;
    });
    constructor(options) {
        this.documents = new TransportQueue(options.limits);
        this.url = String(options.url);
        const implementation = options.webSocket ?? globalThis.WebSocket;
        if (!implementation) {
            throw new Error('No WebSocket implementation available; pass options.webSocket');
        }
        this.implementation = implementation;
    }
    open(options) {
        return this.documents.open(() => this.connect(), options);
    }
    receive(options) {
        return this.documents.iterate(options);
    }
    async send(document, options) {
        await this.open(options);
        this.documents.checkSend(options);
        const socket = this.socket;
        if (!socket || socket.readyState !== WS_OPEN) {
            throw new Error('TOON-RPC WebSocket transport is not open');
        }
        socket.send(document);
    }
    close() {
        this.closePromise ??= (async () => {
            const socket = this.socket;
            this.documents.end();
            if (!socket) {
                this.resolveClosed?.();
                return;
            }
            try {
                socket.close(1000, 'client closed');
            }
            catch {
                this.resolveClosed?.();
                return;
            }
            await this.closed;
        })();
        return this.closePromise;
    }
    connect() {
        return new Promise((resolve, reject) => {
            let socket;
            try {
                socket = new this.implementation(this.url);
            }
            catch (error) {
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
            socket.addEventListener('error', (event) => {
                const error = asTransportError(event?.error ?? new Error(event?.message ?? 'WebSocket error'));
                if (opening)
                    reject(error);
                opening = false;
                this.documents.failWith(error);
            });
            socket.addEventListener('close', () => {
                if (opening)
                    reject(new Error('WebSocket closed before opening'));
                opening = false;
                this.documents.end();
                this.resolveClosed?.();
            });
            socket.addEventListener('message', (event) => {
                const document = normalizeFramePayload(event.data);
                if (document instanceof Uint8Array && !(document.length > this.documents.limits.maxFrameBytes)) {
                    this.documents.push(document);
                    return;
                }
                const unsupported = document instanceof Error;
                this.documents.failWith(unsupported ? document : new Error('TOON-RPC WebSocket message exceeds the size limit'));
                try {
                    if (unsupported)
                        socket.close(1003, 'unsupported frame payload');
                    else
                        socket.close(1009, 'message too big');
                }
                catch {
                    // The failure is already recorded; closing is best-effort.
                }
            });
        });
    }
}
export function createWebSocketTransport(options) {
    return new WebSocketTransport(options);
}
/** Node convenience: a transport backed by the `ws` package's WebSocket. */
export async function createNodeWebSocketTransport(url) {
    const module = (await import('ws'));
    const implementation = module.WebSocket ?? module.default;
    if (!implementation)
        throw new Error("The 'ws' package did not provide a WebSocket export");
    return new WebSocketTransport({ url, webSocket: implementation });
}
function normalizeFramePayload(data) {
    if (typeof data === 'string')
        return new TextEncoder().encode(data);
    if (data instanceof ArrayBuffer)
        return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    return new Error(`TOON-RPC WebSocket transport received an unsupported frame payload: ${describePayload(data)}`);
}
function describePayload(data) {
    if (data === null)
        return 'null';
    if (typeof data !== 'object')
        return typeof data;
    return data.constructor?.name ?? 'object';
}
//# sourceMappingURL=websocket.js.map