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
import { FramedQueue, corkTurn } from './framed-transport.js';
import { asTransportError } from './internal.js';
export class TcpTransport {
    kind = 'duplex';
    documents;
    options;
    socket;
    closePromise;
    constructor(options) {
        if (!options.connect && (options.host === undefined || options.port === undefined)) {
            throw new TypeError('TcpTransport needs host and port, or a connect factory');
        }
        this.documents = new FramedQueue(options.limits);
        this.options = options;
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
        if (!socket || socket.destroyed || socket.writableEnded) {
            throw new Error('TOON-RPC TCP transport is not open');
        }
        if (!this.options.connect)
            corkTurn(socket);
        await this.documents.write(socket, document);
    }
    close() {
        this.closePromise ??= new Promise((resolve) => {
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
    connect() {
        return new Promise((resolve, reject) => {
            let socket;
            try {
                socket = this.options.connect
                    ? this.options.connect()
                    : net.createConnection({ host: this.options.host, port: this.options.port, noDelay: true });
            }
            catch (error) {
                reject(asTransportError(error));
                return;
            }
            this.socket = socket;
            let settled = false;
            const onConnect = () => {
                settled = true;
                resolve();
            };
            if (this.options.connect && !socket.connecting)
                onConnect();
            else
                socket.once('connect', onConnect);
            const destroy = () => socket.destroy();
            socket.on('data', (chunk) => this.documents.read(chunk, destroy));
            socket.on('error', (error) => {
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
export function createTcpTransport(options) {
    return new TcpTransport(options);
}
//# sourceMappingURL=tcp.js.map