import { ToonDecodeError, ToonError } from '../errors.js';
import { decodeFromLines } from './stream.js';
import { linesFromString } from '../lexical.js';
/** Reports incomplete v4.4 TOON and TOONL without weakening fail-fast decode. */
export function detectTruncation(input, options = {}) {
    const format = options.format ?? 'toon';
    if (format === 'toonl')
        return detectToonlTruncation(input);
    if (format !== 'toon')
        throw new TypeError('detectTruncation format must be "toon" or "toonl"');
    try {
        for (const _event of decodeFromLines(linesFromString(input), options)) {
            // Exhausting the event decoder is the acceptance verdict.
        }
        return completeReport();
    }
    catch (error) {
        if (!(error instanceof ToonDecodeError || error instanceof ToonError)) {
            const message = error instanceof Error ? error.message : String(error);
            return truncatedReport('invalid', 1, null, null, message);
        }
        const line = error.line ?? 1;
        const match = /^expected (\d+) (inline-form values|list items|tabular rows|entry rows), but got (\d+)$/.exec(error.reason);
        if (!match)
            return truncatedReport('invalid', line, null, null, `line ${line}: ${error.reason}`);
        const declared = Number(match[1]);
        const actual = Number(match[3]);
        const unit = match[2] === 'inline-form values' ? 'items' : 'rows';
        return truncatedReport('array_length_mismatch', line, declared, actual, `declared ${declared} ${unit} but received ${actual}`);
    }
}
function detectToonlTruncation(input) {
    let open;
    for (const [offset, raw] of input.split(/\n/).entries()) {
        const lineNumber = offset + 1;
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        if (line === '')
            continue;
        if (line.startsWith('[=') && line.endsWith(']')) {
            const text = line.slice(2, -1);
            const declared = /^\d+$/.test(text) ? Number(text) : null;
            if (open === undefined) {
                return truncatedReport('invalid', lineNumber, declared, null, 'trailer without header');
            }
            if (declared !== open.actual) {
                return truncatedReport('toonl_trailer_count_mismatch', lineNumber, declared, open.actual, `trailer declared ${declared ?? 'invalid'} rows but received ${open.actual}`);
            }
            open = undefined;
        }
        else if (line.startsWith('[') && line.endsWith(':') && open === undefined) {
            open = { line: lineNumber, actual: 0 };
        }
        else if (open !== undefined) {
            open.actual++;
        }
    }
    return open === undefined
        ? completeReport()
        : truncatedReport('toonl_missing_trailer', open.line, null, open.actual, `stream ended without a trailer after ${open.actual} rows`);
}
function truncatedReport(kind, line, declared, actual, message) {
    return { complete: false, kind, line, declared, actual, message };
}
function completeReport() {
    return {
        complete: true,
        kind: 'complete',
        line: null,
        declared: null,
        actual: null,
        message: null,
    };
}
