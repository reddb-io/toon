import { decode, encode } from '@reddb-io/toon';
import { TOONRPC_VERSION, isUnicodeScalarString, snapshotCoreValue, snapshotErrorObject, snapshotRequestObject, snapshotResponse, } from './protocol.js';
import { RpcError } from './rpc-error.js';
import { DEFAULT_LIMITS } from './limits.js';
export * from './protocol.js';
export * from './client.js';
export * from './rpc-error.js';
export * from './transport.js';
export * from './framing.js';
export * from './limits.js';
export class Server {
    methods = new Map();
    /** Most entries a batch may hold; a longer batch is one Invalid Request. */
    maxBatchLength;
    constructor(options = {}) {
        this.maxBatchLength = options.maxBatchLength ?? DEFAULT_LIMITS.maxBatchLength;
    }
    register(method, handler) {
        this.methods.set(method, handler);
    }
    async handle(raw) {
        let text;
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
        }
        catch {
            return encodeResponse(parseError('Input is not valid UTF-8'));
        }
        return this.handleText(text);
    }
    async handleText(text) {
        if (!isUnicodeScalarString(text)) {
            return encodeResponse(parseError('Input contains an invalid Unicode surrogate'));
        }
        let value;
        try {
            value = decode(text);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Invalid TOON';
            return encodeResponse(parseError(message));
        }
        const isBatch = Array.isArray(value);
        const entries = isBatch ? value : [value];
        if (entries.length === 0) {
            return encodeResponse(invalidRequest('empty batch'));
        }
        if (entries.length > this.maxBatchLength) {
            return encodeResponse(invalidRequest('batch too large'));
        }
        if (!isBatch) {
            const response = await this.dispatchEntry(value);
            if (response === undefined)
                return new Uint8Array(0);
            const snapshot = snapshotResponse(response) ?? internalError(response.id);
            try {
                return encodeResponse(snapshot);
            }
            catch {
                return encodeResponse(internalError(response.id));
            }
        }
        const responses = [];
        for (const entry of entries) {
            const response = await this.dispatchEntry(entry);
            if (response !== undefined)
                responses.push(preflightBatchEntry(response));
        }
        // All entries were notifications — nothing goes back on the wire.
        if (responses.length === 0)
            return new Uint8Array(0);
        return encodeToonBatch(responses);
    }
    /**
     * Dispatch one already-parsed request entry.
     *
     * Returns the response to send, or `undefined` for a valid notification.
     * Malformed entries always produce an uncorrelated Invalid Request response.
     */
    async dispatchEntry(entry) {
        const request = snapshotRequestObject(entry);
        if (!request)
            return invalidRequest('invalid envelope');
        const notification = !Object.prototype.hasOwnProperty.call(request, 'id');
        const id = notification ? undefined : request.id;
        const handler = this.methods.get(request.method);
        if (!handler) {
            if (notification)
                return undefined;
            return {
                toonrpc: TOONRPC_VERSION,
                error: { code: -32601, message: 'Method not found' },
                id: id,
            };
        }
        try {
            const result = await handler(request.params, id);
            if (notification)
                return undefined;
            const snapshot = snapshotCoreValue(result);
            if (snapshot === undefined)
                return internalError(id);
            return { toonrpc: TOONRPC_VERSION, result: snapshot, id: id };
        }
        catch (err) {
            if (notification)
                return undefined;
            const error = snapshotHandlerError(err);
            return error
                ? { toonrpc: TOONRPC_VERSION, error, id: id }
                : internalError(id);
        }
    }
}
function parseError(detail) {
    return {
        toonrpc: TOONRPC_VERSION,
        error: { code: -32700, message: `Parse error: ${detail}` },
        id: null,
    };
}
function invalidRequest(detail) {
    return {
        toonrpc: TOONRPC_VERSION,
        error: { code: -32600, message: `Invalid Request: ${detail}` },
        id: null,
    };
}
function internalError(id) {
    return {
        toonrpc: TOONRPC_VERSION,
        error: { code: -32603, message: 'Internal error' },
        id,
    };
}
function snapshotHandlerError(value) {
    try {
        if (!(value instanceof RpcError))
            return undefined;
        const code = Object.getOwnPropertyDescriptor(value, 'code');
        const message = Object.getOwnPropertyDescriptor(value, 'message');
        const hasData = Object.getOwnPropertyDescriptor(value, 'hasData');
        if (!code || !('value' in code) || !message || !('value' in message))
            return undefined;
        if (!hasData || !('value' in hasData) || typeof hasData.value !== 'boolean')
            return undefined;
        if (!isHandlerErrorCode(code.value))
            return undefined;
        const source = { code: code.value, message: message.value };
        if (hasData.value) {
            const data = Object.getOwnPropertyDescriptor(value, 'data');
            if (!data || !('value' in data))
                return undefined;
            source.data = data.value;
        }
        return snapshotErrorObject(source);
    }
    catch {
        return undefined;
    }
}
function isHandlerErrorCode(code) {
    if (typeof code !== 'number' ||
        !Number.isInteger(code) ||
        code < -2147483648 ||
        code > 2147483647) {
        return false;
    }
    return (code === -32602 ||
        code === -32603 ||
        (code >= -32099 && code <= -32000) ||
        code < -32768 ||
        code > -32000);
}
function preflightBatchEntry(response) {
    const snapshot = snapshotResponse(response);
    if (snapshot !== undefined) {
        try {
            encode(toonBatchProbe(snapshot));
            return snapshot;
        }
        catch {
            // Fall through to a shallow, correlated Internal Error.
        }
    }
    const fallback = snapshotResponse(internalError(response.id));
    encode(toonBatchProbe(fallback));
    return fallback;
}
function toonBatchProbe(response) {
    // Mixed branch shapes force the recursive list form and include the batch
    // root depth, avoiding the shallower uniform-table path used by [response].
    return [
        response,
        { toonrpc: TOONRPC_VERSION, result: { probe: 'success' }, id: '__preflight_success__' },
        {
            toonrpc: TOONRPC_VERSION,
            error: { code: -32603, message: 'Internal error' },
            id: '__preflight_error__',
        },
    ];
}
function encodeToonBatch(responses) {
    try {
        return encodeResponse(responses);
    }
    catch {
        const stable = [];
        for (const response of responses) {
            const candidate = [...stable, response];
            try {
                encode(candidate);
                stable.push(response);
            }
            catch {
                const fallback = snapshotResponse(internalError(response.id));
                stable.push(fallback);
                encode(stable);
            }
        }
        return encodeResponse(stable);
    }
}
function encodeResponse(response) {
    return new TextEncoder().encode(encode(response));
}
//# sourceMappingURL=index.js.map