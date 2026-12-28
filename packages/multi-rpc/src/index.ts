/**
 * Multi-protocol RPC: auto-detects JSON-RPC 2.0 vs TOON-RPC 1.0 on the wire
 * and answers in the same format the client used.
 */

import { decode, encode } from '@reddb-io/toon';
import type { JsonValue } from '@reddb-io/toon';
import { Server, TOONRPC_VERSION, snapshotCoreValue } from '@reddb-io/toon-rpc';
import type { CoreObject, CoreValue, Id, Params, Response } from '@reddb-io/toon-rpc';

export { Server } from '@reddb-io/toon-rpc';

export const JSONRPC_VERSION = '2.0';

/** Wire protocol variants the dispatcher can negotiate. */
export type Protocol = 'jsonrpc' | 'toonrpc';
export type Message = CoreObject;
export type MessageDocument = Message | readonly Message[];

/** MIME type for HTTP `Content-Type` / `Accept` negotiation. */
export function contentTypeFor(protocol: Protocol): string {
  return protocol === 'jsonrpc' ? 'application/json' : 'application/toon';
}

/** Detect the protocol from a content-type hint and/or raw bytes. */
export function detectProtocol(raw: Uint8Array | string, contentType?: string): Protocol {
  return detect(raw, contentType).protocol;
}

function detect(
  raw: Uint8Array | string,
  contentType?: string
): { protocol: Protocol; cachedJson?: { value: unknown } } {
  if (contentType !== undefined) {
    const mediaType = contentType.split(';', 1)[0]!.trim().toLowerCase();
    if (mediaType === 'application/json') return { protocol: 'jsonrpc' };
    if (mediaType === 'application/toon') return { protocol: 'toonrpc' };
  }

  let text: string;
  try {
    text = readText(raw);
  } catch {
    return { protocol: 'toonrpc' };
  }
  const trimmed = text.trimStart();

  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return { protocol: 'toonrpc' };
  try {
    const value: unknown = JSON.parse(trimmed);
    const isRpc = (entry: unknown) => isObject(entry) && Object.hasOwn(entry, 'jsonrpc');
    if (Array.isArray(value) ? value.some(isRpc) : isRpc(value)) {
      return { protocol: 'jsonrpc', cachedJson: { value } };
    }
  } catch {
    // TOON never opens with `{`, so a broken `{` body came from a JSON
    // client and gets a JSON-RPC Parse error. A broken `[` may be TOON.
    if (trimmed.startsWith('{')) return { protocol: 'jsonrpc' };
  }

  return { protocol: 'toonrpc' };
}

/** A single method registry behind JSON-RPC and TOON-RPC wire formats. */
export class MultiRpc {
  constructor(private server: Server) {}

  async handle(raw: Uint8Array | string, contentType?: string): Promise<Uint8Array> {
    const { body } = await this.handleWithProtocol(raw, contentType);
    return body;
  }

  async handleWithProtocol(
    raw: Uint8Array | string,
    contentType?: string
  ): Promise<{ protocol: Protocol; body: Uint8Array }> {
    const { protocol, cachedJson } = detect(raw, contentType);
    const body =
      protocol === 'jsonrpc'
        ? await this.handleJsonRpc(raw, cachedJson)
        : typeof raw === 'string'
          ? await this.server.handleText(raw)
          : await this.server.handle(raw);
    return { protocol, body };
  }

  private async handleJsonRpc(
    raw: Uint8Array | string,
    cached?: { value: unknown }
  ): Promise<Uint8Array> {
    let value: unknown;
    try {
      value = cached ? cached.value : JSON.parse(readText(raw));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Parse error';
      return jsonError(-32700, `Parse error: ${message}`);
    }

    const isBatch = Array.isArray(value);
    const entries: unknown[] = isBatch ? (value as unknown[]) : [value];
    if (entries.length === 0) return jsonError(-32600, 'Invalid Request: empty batch');
    if (entries.length > this.server.maxBatchLength) {
      return jsonError(-32600, 'Invalid Request: batch too large');
    }

    const responses: string[] = [];
    for (const entry of entries) {
      const snapshot = snapshotCoreValue(entry);
      const response = await this.server.dispatchEntry(toToonEntry(snapshot));
      if (response !== undefined) responses.push(preflightJsonResponse(response));
    }
    if (!responses.length) return new Uint8Array(0);
    return new TextEncoder().encode(isBatch ? `[${responses.join(',')}]` : responses[0]!);
  }
}

function readText(raw: Uint8Array | string): string {
  return typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true }).decode(raw);
}

function isObject(value: unknown): value is CoreObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function toToonEntry(entry: CoreValue | undefined): CoreValue | undefined {
  if (!isObject(entry)) return entry;
  const valid = Object.hasOwn(entry, 'jsonrpc') && entry.jsonrpc === JSONRPC_VERSION;
  return translateEntry(entry, valid ? 'toonrpc' : undefined);
}

function translateEntry(entry: Message, protocol?: Protocol): Message {
  const members: [string, CoreValue][] = [];
  if (protocol) {
    members.push(protocol === 'jsonrpc' ? ['jsonrpc', JSONRPC_VERSION] : ['toonrpc', TOONRPC_VERSION]);
  }
  for (const [key, value] of Object.entries(entry)) {
    if (key !== 'jsonrpc' && key !== 'toonrpc') members.push([key, value]);
  }
  return Object.fromEntries(members);
}

function preflightJsonResponse(response: Response): string {
  const { toonrpc: _, ...members } = response;
  try {
    return stringifyJson({ jsonrpc: JSONRPC_VERSION, ...members });
  } catch {
    return stringifyJson({
      jsonrpc: JSONRPC_VERSION,
      error: { code: -32603, message: 'Internal error' },
      id: response.id,
    });
  }
}

function jsonError(code: number, message: string): Uint8Array {
  const error = { jsonrpc: JSONRPC_VERSION, error: { code, message }, id: null };
  return new TextEncoder().encode(stringifyJson(error));
}

function stringifyJson(value: unknown): string {
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new TypeError('JSON value is not encodable');
  return encoded;
}

/** Re-encode an already-parsed RPC message or batch in the named dialect. */
export function encodeMessage(message: MessageDocument, protocol: Protocol): string {
  const translated = translateDocument(message, protocol);
  return protocol === 'jsonrpc'
    ? JSON.stringify(translated)
    : encode(translated as unknown as JsonValue);
}

/** Decode a framed message into the JSON-RPC-compatible object shape. */
export function decodeMessage(frame: string): {
  message: MessageDocument;
  protocol: Protocol;
} {
  const { protocol, cachedJson } = detect(frame);
  const raw: unknown = protocol === 'jsonrpc' ? cachedJson!.value : decode(frame);
  return { message: translateDocument(raw, 'jsonrpc'), protocol };
}

function translateDocument(value: unknown, protocol: Protocol): MessageDocument {
  const snapshot = snapshotCoreValue(value);
  if (snapshot === undefined) throw new TypeError('RPC message is not a core value');
  const translate = (entry: CoreValue): Message => {
    if (!isObject(entry)) throw new TypeError('RPC message entries must be objects');
    return translateEntry(entry, protocol);
  };
  return Array.isArray(snapshot) ? snapshot.map(translate) : translate(snapshot);
}

export type { Id, Params };
