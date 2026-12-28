/**
 * TOONL v0.2 — the unified v0.1/v0.2 append-only streaming contract for TOON.
 * Semantics follow `docs/toonl-reddb-spec.md`: a stream is a sequence of segments,
 * each opened by a `[<delim?>]{fields}:` header, filled with one row per line,
 * and optionally closed by a `[=N]` trailer that asserts the row count.
 */
import { ToonlCursorInvalidationError, asToonlError, toonlError } from './errors.js';
import { decodeValue } from './decode/build.js';
import { encode } from './encode/serialize.js';
import { DOCUMENT_DELIMITER, canonicalKey, isPrimitive, parseToonlKey, parseToonlScalar, primitiveText, setKey, splitDelimited, splitLines, } from './lexical.js';
const DELIMITERS = [DOCUMENT_DELIMITER, '|', '\t'];
const CURSOR_ANCHOR_LIMIT = 64;
const TAGGED_LANE_LIMIT = 8;
const TAG_PATTERN = /^[A-Za-z0-9_-]+$/;
const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder('utf-8', { ignoreBOM: true });
function requireTransformStream() {
    if (typeof TransformStream === 'undefined') {
        throw toonlError(0, 'Web Streams API is not available in this runtime');
    }
    return TransformStream;
}
// ---------------------------------------------------------------------------
// Line grammar
// ---------------------------------------------------------------------------
/** `[=N]` → N; `null` when the line is not a trailer. */
function trailerCount(line, lineNumber) {
    if (!(line.startsWith('[=') && line.endsWith(']'))) {
        return null;
    }
    const digits = line.slice(2, -1);
    if (!/^[0-9]+$/.test(digits)) {
        throw toonlError(lineNumber, 'invalid trailer count');
    }
    return Number.parseInt(digits, 10);
}
function validateTag(tag, lineNumber) {
    if (!TAG_PATTERN.test(tag)) {
        throw toonlError(lineNumber, 'invalid tag');
    }
}
function taggedRowPrefix(line, lineNumber) {
    const colon = line.indexOf(':');
    if (colon <= 0) {
        return null;
    }
    const tag = line.slice(0, colon);
    if (!TAG_PATTERN.test(tag)) {
        if (/^[A-Za-z0-9_-]/.test(tag) && /^[^,[\]|{}:\t ]+$/.test(tag)) {
            throw toonlError(lineNumber, 'invalid tag');
        }
        return null;
    }
    return { tag, cellsText: line.slice(colon + 1) };
}
/** `[<delim?>]{fields}:` or `[]<tag>{fields}:` → header; `null` when not a header. */
function parseHeaderLine(line, lineNumber) {
    if (!line.startsWith('[')) {
        return null;
    }
    const rest = line.slice(1);
    const close = rest.indexOf(']');
    if (close === -1) {
        throw toonlError(lineNumber, 'invalid header');
    }
    const bracket = rest.slice(0, close);
    const continuation = bracket.startsWith('~');
    const delimiterText = continuation ? bracket.slice(1) : bracket;
    if (!continuation && delimiterText.startsWith('=')) {
        return null;
    }
    if (!DELIMITERS.includes(delimiterText) && delimiterText !== '') {
        throw toonlError(lineNumber, 'invalid header delimiter');
    }
    const delimiter = delimiterText === '' ? DOCUMENT_DELIMITER : delimiterText;
    let suffix = rest.slice(close + 1);
    let tag = null;
    if (!continuation && suffix.startsWith('<')) {
        const tagEnd = suffix.indexOf('>');
        if (tagEnd === -1) {
            throw toonlError(lineNumber, 'invalid tag');
        }
        tag = suffix.slice(1, tagEnd);
        validateTag(tag, lineNumber);
        if (delimiterText !== '') {
            throw toonlError(lineNumber, 'invalid header delimiter');
        }
        suffix = suffix.slice(tagEnd + 1);
    }
    if (!suffix.startsWith('{') || !suffix.endsWith('}:')) {
        throw toonlError(lineNumber, 'invalid header');
    }
    const fieldText = suffix.slice(1, -2);
    let fields;
    try {
        fields = splitDelimited(fieldText, delimiter, lineNumber).map((field) => parseToonlKey(field, lineNumber));
    }
    catch (error) {
        throw asToonlError(error);
    }
    if (fields.length === 0 || fields.some((field) => field === '')) {
        throw toonlError(lineNumber, 'invalid header fields');
    }
    return { delimiter, fields, fieldText, continuation, tag };
}
function assertContinuation(open, header, lineNumber) {
    if (open === null || open.delimiter === undefined) {
        throw toonlError(lineNumber, 'continuation header before header');
    }
    if (open.delimiter !== header.delimiter || open.fieldText !== header.fieldText) {
        throw toonlError(lineNumber, 'continuation header mismatch');
    }
}
function parseRow(line, segment, lineNumber, records) {
    try {
        const cells = splitDelimited(line, segment.delimiter, lineNumber);
        if (cells.length !== segment.fields.length) {
            throw toonlError(lineNumber, 'row arity mismatch');
        }
        const record = records ? {} : null;
        for (let i = 0; i < cells.length; i++) {
            const value = parseToonlScalar(cells[i], lineNumber);
            if (record !== null)
                setKey(record, segment.fields[i], value);
        }
        return record ?? cells;
    }
    catch (error) {
        throw asToonlError(error);
    }
}
/**
 * Classifies one non-blank line against the open segment. Returns the segment
 * transition so both the buffered and the streaming decoder share one grammar.
 */
function classifyLine(line, lineNumber, open, taggedLanes, records) {
    if (line.startsWith('- ')) {
        throw toonlError(lineNumber, 'reserved line prefix');
    }
    const count = trailerCount(line, lineNumber);
    if (count !== null) {
        if (open === null || open.delimiter === undefined) {
            throw toonlError(lineNumber, 'trailer without header');
        }
        if (open.rowCount !== count) {
            throw toonlError(lineNumber, 'trailer count mismatch');
        }
        return { kind: 'trailer' };
    }
    const header = parseHeaderLine(line, lineNumber);
    if (header !== null) {
        if (header.continuation) {
            assertContinuation(open, header, lineNumber);
            return { kind: 'continuation' };
        }
        if (header.tag !== null) {
            return { kind: 'tag-header', header };
        }
        return { kind: 'header', header };
    }
    const tagged = taggedRowPrefix(line, lineNumber);
    if (tagged !== null) {
        const lane = taggedLanes.get(tagged.tag);
        if (lane === undefined) {
            throw toonlError(lineNumber, 'unknown tag');
        }
        return {
            kind: 'tagged-row',
            tag: tagged.tag,
            row: parseRow(tagged.cellsText, lane, lineNumber, records),
        };
    }
    if (open === null || open.delimiter === undefined) {
        throw toonlError(lineNumber, 'row before header');
    }
    return {
        kind: 'row',
        row: parseRow(line, open, lineNumber, records),
    };
}
// ---------------------------------------------------------------------------
// Buffered decoding
// ---------------------------------------------------------------------------
/**
 * Parses a whole TOONL stream into its segments, each keeping its raw cells.
 * A segment left open at EOF is still returned — TOONL is append-only, and an
 * unterminated tail is the normal shape of a stream someone is still writing.
 */
function parseStreamInternal(input, options = {}) {
    const segmentsByLane = new Map();
    const lanes = new Map();
    const runs = [];
    let anonymous = null;
    splitLines(input).forEach((line, index) => {
        if (line === '')
            return;
        const lineNumber = index + 1;
        const step = classifyLine(line, lineNumber, anonymous, lanes, options.records);
        if (step.kind === 'trailer') {
            anonymous = null;
            return;
        }
        if (step.kind === 'continuation')
            return;
        if (step.kind === 'header' || step.kind === 'tag-header') {
            const { tag, delimiter, fields, fieldText } = step.header;
            if (tag !== null && !lanes.has(tag) && lanes.size >= TAGGED_LANE_LIMIT) {
                throw toonlError(lineNumber, 'too many tagged lanes');
            }
            const segment = { lane: tag, delimiter, fields, fieldText, rows: [], rowCount: 0 };
            if (!segmentsByLane.has(tag))
                segmentsByLane.set(tag, []);
            segmentsByLane.get(tag).push(segment);
            if (tag === null)
                anonymous = segment;
            else
                lanes.set(tag, segment);
            return;
        }
        const segment = step.kind === 'tagged-row' ? lanes.get(step.tag) : anonymous;
        segment.rows.push(step.row);
        segment.rowCount++;
        if (!options.preserveInterleaving)
            return;
        const last = runs.at(-1);
        if (last && last.lane === segment.lane && last.delimiter === segment.delimiter &&
            last.fieldText === segment.fieldText) {
            last.rows.push(step.row);
        }
        else {
            runs.push({ ...segment, rows: [step.row] });
        }
    });
    if (options.preserveInterleaving && lanes.size > 0)
        return runs;
    return Array.from(segmentsByLane.values()).flat();
}
export function parseStream(input) {
    return parseStreamInternal(input).map(({ delimiter, fields, rows }) => ({ delimiter, fields, rows }));
}
/** Every row of every segment, decoded into records. */
export function parseRecords(input) {
    return parseStreamInternal(input, { records: true }).flatMap((segment) => segment.rows);
}
/**
 * Closes the stream: each segment becomes one canonical TOON document, so a
 * length-free append-only stream turns into length-bearing TOON (§ close
 * transform). Cells are already canonical, so they are re-emitted verbatim.
 */
export function closeTransform(input) {
    return parseStreamInternal(input).map(closeSegment);
}
export function closeTransformInterleaved(input) {
    return parseStreamInternal(input, { preserveInterleaving: true }).map(closeSegment);
}
function closeSegment({ delimiter, fields, rows }) {
    const bracket = delimiter === DOCUMENT_DELIMITER ? '' : delimiter;
    const body = rows.map((row) => `  ${row.join(delimiter)}\n`).join('');
    return `[${rows.length}${bracket}]{${headerFieldText(delimiter, fields)}}:\n${body}`;
}
// ---------------------------------------------------------------------------
// Streaming decode
// ---------------------------------------------------------------------------
async function* decodedChunks(source) {
    if (typeof source === 'string') {
        yield source;
        return;
    }
    if (source instanceof Uint8Array) {
        yield TEXT_DECODER.decode(source);
        return;
    }
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    for await (const chunk of source) {
        yield chunkText(decoder, chunk, true);
    }
    const tail = decoder.decode();
    if (tail)
        yield tail;
}
/**
 * Decodes a TOONL stream record by record, without ever holding the stream in
 * memory. Schema rotation is followed automatically, blank lines are skipped,
 * and each `[=N]` trailer is checked against the rows actually seen.
 *
 * `source` is a string, or an (async) iterable of string/Uint8Array chunks.
 */
export async function* decodeLines(source) {
    yield* new ToonlReader(source);
}
function createDecodeState(cursor = null) {
    return {
        open: cursor
            ? parseCursorHeader(cursor)
            : null,
        lineNumber: 0,
        byteOffset: cursor ? cursor.byteOffset : 0,
        activeHeaderLine: cursor ? cursor.activeHeaderLine : null,
        rowsSinceHeader: cursor ? cursor.rowsSinceHeader : 0,
        anchor: cursor?.anchor ?? null,
        lastLine: null,
        taggedLanes: new Map(),
    };
}
function normalizeHeaderLine(header) {
    return headerText(header.delimiter, header.fieldText, false);
}
function parseCursorHeader(cursor) {
    if (!Number.isSafeInteger(cursor?.byteOffset) || cursor.byteOffset < 0) {
        throw toonlError(0, 'invalid cursor byteOffset');
    }
    if (!Number.isSafeInteger(cursor?.rowsSinceHeader) || cursor.rowsSinceHeader < 0) {
        throw toonlError(0, 'invalid cursor rowsSinceHeader');
    }
    if (typeof cursor.activeHeaderLine !== 'string' || cursor.activeHeaderLine === '') {
        throw toonlError(0, 'invalid cursor activeHeaderLine');
    }
    const header = parseHeaderLine(cursor.activeHeaderLine.replace(/\r\n?$|\n$/, '').replace(/ +$/, ''), 0);
    if (header === null || header.continuation || header.tag !== null) {
        throw toonlError(0, 'invalid cursor activeHeaderLine');
    }
    return {
        delimiter: header.delimiter,
        fields: header.fields,
        fieldText: header.fieldText,
        rowCount: cursor.rowsSinceHeader,
    };
}
function bytesOf(text) {
    return TEXT_ENCODER.encode(text);
}
function byteLength(text) {
    return /[^\x00-\x7f]/.test(text) ? bytesOf(text).length : text.length;
}
function cursorAnchor(state) {
    if (state.lastLine === null)
        return state.anchor;
    const bytes = bytesOf(state.lastLine);
    let start = Math.max(0, bytes.length - CURSOR_ANCHOR_LIMIT);
    while ((bytes[start] & 0xc0) === 0x80)
        start++;
    return {
        byteOffset: state.byteOffset - bytes.length + start,
        bytes: TEXT_DECODER.decode(bytes.subarray(start)),
    };
}
function currentCursor(state) {
    if (state.activeHeaderLine === null)
        return null;
    const anchor = cursorAnchor(state);
    return {
        byteOffset: state.byteOffset,
        activeHeaderLine: state.activeHeaderLine,
        rowsSinceHeader: state.rowsSinceHeader,
        ...(anchor === null ? {} : { anchor: { ...anchor } }),
    };
}
function validateResumeBytes(bytes, cursor) {
    if (bytes.length < cursor.byteOffset) {
        throw new ToonlCursorInvalidationError('truncated', 'TOONL cursor invalidated by truncation', {
            byteOffset: cursor.byteOffset,
            fileSize: bytes.length,
        });
    }
    if (cursor.anchor !== undefined) {
        const { byteOffset, bytes: expected } = cursor.anchor;
        const expectedBytes = bytesOf(String(expected));
        const actual = bytes.slice(byteOffset, byteOffset + expectedBytes.length);
        if (actual.length !== expectedBytes.length || TEXT_DECODER.decode(actual) !== expected) {
            throw new ToonlCursorInvalidationError('anchor-mismatch', 'TOONL cursor invalidated by anchor mismatch', { byteOffset });
        }
    }
}
function sourceBytesForResume(source) {
    if (typeof source === 'string') {
        return bytesOf(source);
    }
    if (source instanceof Uint8Array) {
        return source;
    }
    return null;
}
function openTaggedLane(state, header) {
    const { tag, delimiter, fields, fieldText } = header;
    if (!state.taggedLanes.has(tag) && state.taggedLanes.size >= TAGGED_LANE_LIMIT) {
        throw toonlError(state.lineNumber, 'too many tagged lanes');
    }
    state.taggedLanes.set(tag, { delimiter, fields, fieldText, rowCount: 0 });
}
function restoreTaggedLanes(state, prefix) {
    const first = prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ? 3 : 0;
    for (let i = prefix.indexOf(0x5b, first); i !== -1; i = prefix.indexOf(0x5b, i + 1)) {
        if ((i !== first && prefix[i - 1] !== 10) || prefix[i + 1] !== 0x5d || prefix[i + 2] !== 0x3c)
            continue;
        const newline = prefix.indexOf(10, i);
        const line = TEXT_DECODER.decode(prefix.subarray(i, newline === -1 ? prefix.length : newline));
        openTaggedLane(state, parseHeaderLine(line.replace(/\r$/, ''), 0));
    }
}
function consumeDecodeLine(state, line, rawLine = undefined) {
    state.lineNumber += 1;
    if (rawLine !== undefined) {
        state.lastLine = rawLine;
        if (state.byteOffset === 0 && rawLine.startsWith('\uFEFF')) {
            line = line.slice(1);
            rawLine = rawLine.slice(1);
        }
        state.byteOffset += byteLength(state.lastLine);
    }
    if (line === '')
        return undefined;
    const step = classifyLine(line, state.lineNumber, state.open, state.taggedLanes, true);
    if (step.kind === 'trailer') {
        state.open = null;
        return undefined;
    }
    if (step.kind === 'continuation') {
        return undefined;
    }
    if (step.kind === 'header') {
        state.activeHeaderLine = rawLine ?? normalizeHeaderLine(step.header);
        state.rowsSinceHeader = 0;
        state.open = {
            delimiter: step.header.delimiter,
            fields: step.header.fields,
            fieldText: step.header.fieldText,
            rowCount: 0,
        };
        return undefined;
    }
    if (step.kind === 'tag-header') {
        openTaggedLane(state, step.header);
        return undefined;
    }
    if (step.kind === 'tagged-row') {
        state.taggedLanes.get(step.tag).rowCount += 1;
    }
    else {
        state.open.rowCount += 1;
        state.rowsSinceHeader += 1;
    }
    return step.row;
}
export class ToonlReader {
    #source;
    #cursor;
    #state;
    constructor(source, options = {}) {
        this.#source = source;
        this.#cursor = options.cursor ?? null;
        this.#state = createDecodeState(this.#cursor);
    }
    get cursor() {
        return currentCursor(this.#state);
    }
    async *[Symbol.asyncIterator]() {
        let source = this.#source;
        if (this.#cursor !== null) {
            const bytes = sourceBytesForResume(source);
            if (bytes === null) {
                throw toonlError(0, 'cursor resume requires a string or Uint8Array source');
            }
            validateResumeBytes(bytes, this.#cursor);
            const offset = this.#cursor.byteOffset;
            const suffix = bytes.subarray(offset);
            if (suffix.length >= offset || suffix.includes(0x3a)) {
                restoreTaggedLanes(this.#state, bytes.subarray(0, offset));
            }
            source = TEXT_DECODER.decode(suffix);
        }
        let partial = '';
        for await (const chunk of decodedChunks(source)) {
            let start = 0;
            let newline;
            while ((newline = chunk.indexOf('\n', start)) !== -1) {
                const raw = partial + chunk.slice(start, newline + 1);
                partial = '';
                start = newline + 1;
                const line = raw.slice(0, raw.endsWith('\r\n') ? -2 : -1);
                const record = consumeDecodeLine(this.#state, line, raw);
                if (record !== undefined)
                    yield record;
            }
            partial += chunk.slice(start);
        }
        if (partial !== '') {
            const line = partial.endsWith('\r') ? partial.slice(0, -1) : partial;
            const record = consumeDecodeLine(this.#state, line, partial);
            if (record !== undefined)
                yield record;
        }
    }
}
function chunkText(decoder, chunk, stream) {
    return typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream });
}
function lineTransform(WebTransformStream, convert, end = undefined) {
    const decoder = new TextDecoder();
    let pending = '';
    function consume(text, controller) {
        const chunk = pending ? pending + text : text;
        let start = 0;
        let newline;
        while ((newline = chunk.indexOf('\n', start)) !== -1) {
            const end = chunk.charCodeAt(newline - 1) === 13 ? newline - 1 : newline;
            const output = convert(chunk.slice(start, end));
            if (output)
                controller.enqueue(output);
            start = newline + 1;
        }
        pending = chunk.slice(start);
    }
    return new WebTransformStream({
        transform(chunk, controller) {
            consume(chunkText(decoder, chunk, true), controller);
        },
        flush(controller) {
            const tail = decoder.decode();
            if (pending || tail)
                consume(tail + '\n', controller);
            const output = end?.();
            if (output)
                controller.enqueue(output);
        },
    });
}
function encodeTransform(options, map = undefined) {
    const WebTransformStream = requireTransformStream();
    const emitter = encodeToonlLines(options);
    return new WebTransformStream({
        transform(record, controller) {
            const next = map ? map(record) : record;
            if (map && next == null)
                return;
            const output = emitter.push(next);
            if (output)
                controller.enqueue(output);
        },
        flush(controller) {
            const output = emitter.end();
            if (output)
                controller.enqueue(output);
        },
    });
}
/**
 * Web Streams decoder: TOONL `string | Uint8Array` chunks in, records out.
 * It shares the same line grammar and trailer checks as `decodeLines`.
 */
export function ToonlDecodeStream() {
    const state = createDecodeState();
    return lineTransform(requireTransformStream(), line => consumeDecodeLine(state, line));
}
/** Web Streams encoder: records in, TOONL text chunks out. */
export function ToonlEncodeStream(options) {
    return encodeTransform(options);
}
/** JSONL text chunks in, TOONL text chunks out. */
export function JsonlToToonl(options) {
    const WebTransformStream = requireTransformStream();
    const emitter = encodeToonlLines(options);
    return lineTransform(WebTransformStream, line => line === '' ? undefined : emitter.push(JSON.parse(line)), emitter.end);
}
/** TOONL text chunks in, JSONL text chunks out. */
export function ToonlToJsonl() {
    const state = createDecodeState();
    return lineTransform(requireTransformStream(), line => {
        const record = consumeDecodeLine(state, line);
        if (record !== undefined)
            return `${JSON.stringify(record)}\n`;
    });
}
/**
 * Maps or filters record streams and emits TOONL. Return `undefined` or `null`
 * to drop a record; schema rotation is handled by the output encoder.
 */
export function recordTransform(fn, options) {
    if (typeof fn !== 'function') {
        throw toonlError(0, 'recordTransform requires a function');
    }
    return encodeTransform(options, fn);
}
/** Converts a whole JSON document string to TOON. */
export function jsonToToon(input, options) {
    return encode(JSON.parse(input), options);
}
/** Converts a whole TOON document string to compact JSON. */
export function toonToJson(input, options) {
    return JSON.stringify(decodeValue(input, options));
}
// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------
function validateDelimiter(delimiter) {
    if (!DELIMITERS.includes(delimiter)) {
        throw toonlError(0, 'invalid header delimiter');
    }
}
function headerText(delimiter, fieldText, continuation = false) {
    const bracket = `${continuation ? '~' : ''}${delimiter === DOCUMENT_DELIMITER ? '' : delimiter}`;
    return `[${bracket}]{${fieldText}}:\n`;
}
function taggedHeaderText(tag, fieldText) {
    return `[]<${tag}>{${fieldText}}:\n`;
}
function headerFieldText(delimiter, fields) {
    return fields.map(canonicalKey).join(delimiter);
}
function normalizeHeaderFields(fields) {
    if (!Array.isArray(fields) || fields.length === 0) {
        throw toonlError(0, 'TOONL header requires fields');
    }
    return fields.map((field) => {
        let name;
        try {
            name = parseToonlKey(String(field), 0);
        }
        catch (error) {
            throw asToonlError(error);
        }
        if (name === '') {
            throw toonlError(0, 'TOONL header requires fields');
        }
        return name;
    });
}
function sameFields(left, right) {
    return left !== null && left.length === right.length && left.every((field, index) => field === right[index]);
}
function validateCadence(cadence) {
    if (cadence !== undefined && (!Number.isInteger(cadence) || cadence <= 0)) {
        throw toonlError(0, 'TOONL continuation cadence must be positive');
    }
}
function continuationDue(options, rowsSinceContinuation, bytesSinceContinuation) {
    return ((options.continuationEveryRows !== undefined &&
        rowsSinceContinuation >= options.continuationEveryRows) ||
        (options.continuationEveryBytes !== undefined &&
            bytesSinceContinuation >= options.continuationEveryBytes));
}
/** Field list of a record, rejecting anything TOONL cannot put in a flat row. */
function recordFields(record) {
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        throw toonlError(0, 'TOONL output requires object rows');
    }
    const fields = Object.keys(record);
    if (fields.length === 0) {
        throw toonlError(0, 'TOONL output requires object rows');
    }
    if (fields.some((field) => !isPrimitive(record[field]))) {
        throw toonlError(0, 'TOONL rows must be flat objects');
    }
    return fields;
}
function shapeKey(fields) {
    return JSON.stringify([...fields].sort());
}
function canonicalFieldsForShape(fields, fieldsByShape, previous) {
    if (sameFields(previous, fields))
        return previous;
    const key = shapeKey(fields);
    const canonical = fieldsByShape.get(key);
    if (canonical !== undefined) {
        return canonical;
    }
    fieldsByShape.set(key, fields);
    return fields;
}
/** A single TOONL segment: fixed schema, rows appended, closed by a trailer. */
export class ToonlEncoder {
    #delimiter;
    #fields;
    #fieldText;
    #chunks;
    #rowCount = 0;
    #rowsSinceContinuation = 0;
    #bytesSinceContinuation = 0;
    #options;
    constructor(delimiter, fields, options = {}) {
        validateDelimiter(delimiter);
        validateCadence(options.continuationEveryRows);
        validateCadence(options.continuationEveryBytes);
        const names = normalizeHeaderFields(fields);
        this.#delimiter = delimiter;
        this.#fields = names;
        this.#fieldText = headerFieldText(delimiter, names);
        this.#chunks = [headerText(delimiter, this.#fieldText)];
        this.#options = { ...options };
    }
    get fields() {
        return [...this.#fields];
    }
    get rowCount() {
        return this.#rowCount;
    }
    setContinuationEveryRows(rows) {
        validateCadence(rows);
        this.#options.continuationEveryRows = rows;
    }
    setContinuationEveryBytes(bytes) {
        validateCadence(bytes);
        this.#options.continuationEveryBytes = bytes;
    }
    /** Appends already-encoded cells, validating arity and each scalar. */
    pushRawRow(cells) {
        if (!Array.isArray(cells) || cells.length !== this.#fields.length) {
            throw toonlError(0, 'row arity mismatch');
        }
        for (const cell of cells) {
            try {
                parseToonlScalar(cell, 0);
            }
            catch (error) {
                throw asToonlError(error);
            }
        }
        this.#pushContinuationIfDue();
        const row = `${cells.join(this.#delimiter)}\n`;
        this.#chunks.push(row);
        this.#rowCount += 1;
        this.#rowsSinceContinuation += 1;
        this.#bytesSinceContinuation += byteLength(row);
    }
    /** Appends a record, which must carry exactly this segment's fields. */
    pushRow(record) {
        const cells = this.#fields.map((field) => {
            if (!Object.prototype.hasOwnProperty.call(record ?? {}, field)) {
                throw toonlError(0, 'TOONL output schema changed');
            }
            if (!isPrimitive(record[field])) {
                throw toonlError(0, 'TOONL rows must be flat objects');
            }
            return primitiveText(record[field], this.#delimiter);
        });
        this.pushRawRow(cells);
    }
    /** Closes the segment with its `[=N]` trailer and returns the whole text. */
    finish() {
        return `${this.#chunks.join('')}[=${this.#rowCount}]\n`;
    }
    /** The segment text so far, header included, without a trailer. */
    toString() {
        return this.#chunks.join('');
    }
    #pushContinuationIfDue() {
        if (!continuationDue(this.#options, this.#rowsSinceContinuation, this.#bytesSinceContinuation)) {
            return;
        }
        this.#chunks.push(headerText(this.#delimiter, this.#fieldText, true));
        this.#rowsSinceContinuation = 0;
        this.#bytesSinceContinuation = 0;
    }
}
/**
 * Incremental TOONL emitter. The header is written lazily with the first record,
 * a schema change rotates the segment automatically, and `end()` closes the last
 * one. Each call returns the text to append — nothing is buffered across calls.
 * Field order is canonicalized per record shape using the first order seen for
 * that shape, so later records with the same field set do not rotate solely
 * because their object keys arrived in a different order.
 *
 * `trailer` (default `true`) writes the `[=N]` trailer when a segment closes.
 */
export function encodeToonlLines({ delimiter = DOCUMENT_DELIMITER, trailer = true, continuationEveryRows, continuationEveryBytes, } = {}) {
    validateDelimiter(delimiter);
    validateCadence(continuationEveryRows);
    validateCadence(continuationEveryBytes);
    let fields = null;
    let fieldText = '';
    const fieldsByShape = new Map();
    let rowCount = 0;
    let rowsSinceContinuation = 0;
    let bytesSinceContinuation = 0;
    const taggedLanes = new Map();
    let ended = false;
    const continuationOptions = { continuationEveryRows, continuationEveryBytes };
    const closeSegment = () => {
        if (fields === null || !trailer) {
            return '';
        }
        return `[=${rowCount}]\n`;
    };
    const continuationHeader = () => {
        if (!continuationDue(continuationOptions, rowsSinceContinuation, bytesSinceContinuation)) {
            return '';
        }
        rowsSinceContinuation = 0;
        bytesSinceContinuation = 0;
        return headerText(delimiter, fieldText, true);
    };
    const ensureTaggedLane = (tag) => {
        validateTag(tag, 0);
        let lane = taggedLanes.get(tag);
        if (lane === undefined) {
            if (taggedLanes.size >= TAGGED_LANE_LIMIT) {
                throw toonlError(0, 'too many tagged lanes');
            }
            lane = { fields: null, lastFields: null, fieldsByShape: new Map() };
            taggedLanes.set(tag, lane);
        }
        return lane;
    };
    return {
        push(record) {
            if (ended) {
                throw toonlError(0, 'TOONL encoder is closed');
            }
            const next = canonicalFieldsForShape(recordFields(record), fieldsByShape, fields);
            let output = '';
            if (fields !== next) {
                output += closeSegment();
                fields = next;
                fieldText = headerFieldText(delimiter, fields);
                rowCount = 0;
                rowsSinceContinuation = 0;
                bytesSinceContinuation = 0;
                output += headerText(delimiter, fieldText);
            }
            const cells = fields.map((field) => primitiveText(record[field], delimiter));
            output += continuationHeader();
            const row = `${cells.join(delimiter)}\n`;
            output += row;
            rowCount += 1;
            rowsSinceContinuation += 1;
            if (continuationEveryBytes !== undefined)
                bytesSinceContinuation += byteLength(row);
            return output;
        },
        declareLane(tag, declaredFields) {
            if (ended) {
                throw toonlError(0, 'TOONL encoder is closed');
            }
            const names = normalizeHeaderFields(declaredFields);
            const fieldText = headerFieldText(DOCUMENT_DELIMITER, names);
            const lane = ensureTaggedLane(tag);
            if (sameFields(lane.fields, names)) {
                return '';
            }
            lane.fields = names;
            return taggedHeaderText(tag, fieldText);
        },
        pushTagged(tag, record) {
            if (ended) {
                throw toonlError(0, 'TOONL encoder is closed');
            }
            const lane = ensureTaggedLane(tag);
            const next = canonicalFieldsForShape(recordFields(record), lane.fieldsByShape, lane.lastFields);
            lane.lastFields = next;
            const cells = next.map((field) => primitiveText(record[field], DOCUMENT_DELIMITER));
            let output = '';
            if (!sameFields(lane.fields, next)) {
                lane.fields = next;
                const fieldText = headerFieldText(DOCUMENT_DELIMITER, next);
                output += taggedHeaderText(tag, fieldText);
            }
            return `${output}${tag}:${cells.join(DOCUMENT_DELIMITER)}\n`;
        },
        end() {
            if (ended) {
                return '';
            }
            ended = true;
            return closeSegment();
        },
    };
}
/**
 * Convenience: encodes records to one TOONL string, rotating on schema change.
 * Uses the same first-seen per-shape field order as `encodeToonlLines`.
 */
export function encodeRecords(records, options) {
    const emitter = encodeToonlLines(options);
    let output = '';
    for (const record of records) {
        output += emitter.push(record);
    }
    return output + emitter.end();
}
