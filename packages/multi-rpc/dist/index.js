/**
 * Multi-protocol RPC: auto-detects JSON-RPC 2.0 vs TOON-RPC 1.0 on the wire
 * and answers in the same format the client used.
 */
import { decode, encode } from '@reddb-io/toon';
import { TOONRPC_VERSION, snapshotCoreValue } from '@reddb-io/toon-rpc';
export { Server } from '@reddb-io/toon-rpc';
export const JSONRPC_VERSION = '2.0';
/** MIME type for HTTP `Content-Type` / `Accept` negotiation. */
export function contentTypeFor(protocol) {
    return protocol === 'jsonrpc' ? 'application/json' : 'application/toon';
}
/** Detect the protocol from a content-type hint and/or raw bytes. */
export function detectProtocol(raw, contentType) {
    return detect(raw, contentType).protocol;
}
function detect(raw, contentType) {
    if (contentType !== undefined) {
        const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
        if (mediaType === 'application/json')
            return { protocol: 'jsonrpc' };
        if (mediaType === 'application/toon')
            return { protocol: 'toonrpc' };
    }
    let text;
    try {
        text = readText(raw);
    }
    catch {
        return { protocol: 'toonrpc' };
    }
    const trimmed = text.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('['))
        return { protocol: 'toonrpc' };
    try {
        const value = JSON.parse(trimmed);
        const isRpc = (entry) => isObject(entry) && Object.hasOwn(entry, 'jsonrpc');
        if (Array.isArray(value) ? value.some(isRpc) : isRpc(value)) {
            return { protocol: 'jsonrpc', cachedJson: { value } };
        }
    }
    catch {
        // TOON never opens with `{`, so a broken `{` body came from a JSON
        // client and gets a JSON-RPC Parse error. A broken `[` may be TOON.
        if (trimmed.startsWith('{'))
            return { protocol: 'jsonrpc' };
    }
    return { protocol: 'toonrpc' };
}
/** A single method registry behind JSON-RPC and TOON-RPC wire formats. */
export class MultiRpc {
    server;
    constructor(server) {
        this.server = server;
    }
    async handle(raw, contentType) {
        const { body } = await this.handleWithProtocol(raw, contentType);
        return body;
    }
    async handleWithProtocol(raw, contentType) {
        const { protocol, cachedJson } = detect(raw, contentType);
        const body = protocol === 'jsonrpc'
            ? await this.handleJsonRpc(raw, cachedJson)
            : typeof raw === 'string'
                ? await this.server.handleText(raw)
                : await this.server.handle(raw);
        return { protocol, body };
    }
    async handleJsonRpc(raw, cached) {
        let value;
        try {
            value = cached ? cached.value : JSON.parse(readText(raw));
        }
        catch (err) {
            const message = err instanceof Error ? err.message : 'Parse error';
            return jsonError(-32700, `Parse error: ${message}`);
        }
        const isBatch = Array.isArray(value);
        const entries = isBatch ? value : [value];
        if (entries.length === 0)
            return jsonError(-32600, 'Invalid Request: empty batch');
        if (entries.length > this.server.maxBatchLength) {
            return jsonError(-32600, 'Invalid Request: batch too large');
        }
        const responses = [];
        for (const entry of entries) {
            const snapshot = snapshotCoreValue(entry);
            const response = await this.server.dispatchEntry(toToonEntry(snapshot));
            if (response !== undefined)
                responses.push(preflightJsonResponse(response));
        }
        if (!responses.length)
            return new Uint8Array(0);
        return new TextEncoder().encode(isBatch ? `[${responses.join(',')}]` : responses[0]);
    }
}
function readText(raw) {
    return typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
}
function isObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function toToonEntry(entry) {
    if (!isObject(entry))
        return entry;
    const valid = Object.hasOwn(entry, 'jsonrpc') && entry.jsonrpc === JSONRPC_VERSION;
    return translateEntry(entry, valid ? 'toonrpc' : undefined);
}
function translateEntry(entry, protocol) {
    const members = [];
    if (protocol) {
        members.push(protocol === 'jsonrpc' ? ['jsonrpc', JSONRPC_VERSION] : ['toonrpc', TOONRPC_VERSION]);
    }
    for (const [key, value] of Object.entries(entry)) {
        if (key !== 'jsonrpc' && key !== 'toonrpc')
            members.push([key, value]);
    }
    return Object.fromEntries(members);
}
function preflightJsonResponse(response) {
    const { toonrpc: _, ...members } = response;
    try {
        return stringifyJson({ jsonrpc: JSONRPC_VERSION, ...members });
    }
    catch {
        return stringifyJson({
            jsonrpc: JSONRPC_VERSION,
            error: { code: -32603, message: 'Internal error' },
            id: response.id,
        });
    }
}
function jsonError(code, message) {
    const error = { jsonrpc: JSONRPC_VERSION, error: { code, message }, id: null };
    return new TextEncoder().encode(stringifyJson(error));
}
function stringifyJson(value) {
    const encoded = JSON.stringify(value);
    if (encoded === undefined)
        throw new TypeError('JSON value is not encodable');
    return encoded;
}
/** Re-encode an already-parsed RPC message or batch in the named dialect. */
export function encodeMessage(message, protocol) {
    const translated = translateDocument(message, protocol);
    return protocol === 'jsonrpc'
        ? JSON.stringify(translated)
        : encode(translated);
}
/** Decode a framed message into the JSON-RPC-compatible object shape. */
export function decodeMessage(frame) {
    const { protocol, cachedJson } = detect(frame);
    const raw = protocol === 'jsonrpc' ? cachedJson.value : decode(frame);
    return { message: translateDocument(raw, 'jsonrpc'), protocol };
}
function translateDocument(value, protocol) {
    const snapshot = snapshotCoreValue(value);
    if (snapshot === undefined)
        throw new TypeError('RPC message is not a core value');
    const translate = (entry) => {
        if (!isObject(entry))
            throw new TypeError('RPC message entries must be objects');
        return translateEntry(entry, protocol);
    };
    return Array.isArray(snapshot) ? snapshot.map(translate) : translate(snapshot);
}
//# sourceMappingURL=index.js.map