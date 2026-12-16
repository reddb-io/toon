/**
 * Renders the canonical decode event stream as JSON text, one piece at a time,
 * with no buffering of fields on the strict path. Mirrors the upstream
 * `@toon-format/cli` writer, including its `indent: 0` compact form.
 */
import type { ToonEvent } from '../events.js';
/**
 * In tolerant mode each open object owns its fields until it closes.
 * Map.set replaces the value in the first key's position, including numeric
 * names. Root arrays still stream one row at a time.
 */
export declare function lastValuePerKey(events: AsyncIterable<ToonEvent>): AsyncIterable<ToonEvent>;
export declare function jsonStreamFromEvents(events: AsyncIterable<ToonEvent>, indent?: number): AsyncIterable<string>;
