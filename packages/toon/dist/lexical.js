/**
 * Scalars, quoted strings, keys, delimiters and numbers — the lexical layer
 * TOON (§4, §7, §11) and TOONL both build on.
 */
import { toonError } from './errors.js';
import { isRawString } from './encode/raw-string.js';
/** The document delimiter of the default profile (spec §11.1). */
export const DOCUMENT_DELIMITER = ',';
/**
 * Splits like Rust's `str::lines`: on `\n`, dropping the trailing empty piece a
 * final newline would otherwise produce, and stripping a `\r` before each `\n`.
 */
export function splitLines(input) {
    const lines = input.split('\n');
    if (lines.length > 0 && lines[lines.length - 1] === '') {
        lines.pop();
    }
    return lines.map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
}
/** Iterates string lines without allocating a whole-document line array. */
export function* linesFromString(input) {
    let start = 0;
    while (true) {
        const end = input.indexOf('\n', start);
        if (end === -1) {
            yield input.slice(start);
            return;
        }
        yield input.slice(start, end);
        start = end + 1;
    }
}
function invalidQuotedString(line) {
    return toonError(line, 'invalid quoted string');
}
/** A quoted token with no closing quote, worded like the upstream reference. */
export function unterminatedString(line) {
    return toonError(line, 'unterminated string: missing closing quote');
}
/** Decodes a scalar token (spec §4): quoted string, literal, number, or bare string. */
export function parseScalar(value, line) {
    if (value === '') {
        return '';
    }
    if (value.startsWith('"')) {
        return parseQuotedString(value, line);
    }
    // Embedded quotes shield structural characters, but stay in a bare token.
    if (value === 'true')
        return true;
    if (value === 'false')
        return false;
    if (value === 'null')
        return null;
    if (isNumberToken(value)) {
        const number = Number(value);
        return Object.is(number, -0) ? 0 : number;
    }
    return value;
}
/** Token trimming is exactly U+0020 (§12); NBSP, HTAB and other whitespace are content. */
export function trimSpaces(text) {
    let start = 0;
    let end = text.length;
    while (start < end && text[start] === ' ')
        start++;
    while (end > start && text[end - 1] === ' ')
        end--;
    return text.slice(start, end);
}
// TOONL v0.1/v0.2 keep their v4.1 cell and field grammar.
function parseToonlQuotedString(value, line) {
    if (/[\u0000-\u0008\u000a-\u001f]/.test(value))
        throw invalidQuotedString(line);
    return parseQuotedString(value, line);
}
export function parseToonlScalar(value, line) {
    if (value.startsWith('"'))
        return parseToonlQuotedString(value, line);
    if (value.includes('"'))
        throw invalidQuotedString(line);
    return parseScalar(value, line);
}
export function parseToonlKey(value, line) {
    const trimmed = trimSpaces(value);
    if (trimmed.startsWith('"')) {
        return parseToonlQuotedString(trimmed, line);
    }
    if (trimmed.includes('"') || /\s/.test(trimmed)) {
        throw toonError(line, 'expected non-empty field name');
    }
    return trimmed;
}
// §7.1 permits literal controls except LF, which separates physical lines.
const QUOTED_STRING_SPECIAL = /["\\\n]/g;
export function parseQuotedString(value, line) {
    if (value.charCodeAt(0) !== 0x22) {
        throw invalidQuotedString(line);
    }
    if (value.endsWith('"') && value.length > 1) {
        if (!value.includes('\\') && value.indexOf('"', 1) === value.length - 1 && !value.includes('\n')) {
            return value.slice(1, -1);
        }
        if (value.length >= 64 && !/\\[bfu/]|[\u0000-\u001f]/.test(value)) {
            try {
                return JSON.parse(value);
            }
            catch { }
        }
    }
    let output = '';
    let index = 1;
    while (index < value.length) {
        QUOTED_STRING_SPECIAL.lastIndex = index;
        const match = QUOTED_STRING_SPECIAL.exec(value);
        if (match === null) {
            break;
        }
        if (match[0] === '"') {
            // The closing quote must end the token; only trailing spaces may follow (§12).
            if (trimSpaces(value.slice(match.index + 1)) === '') {
                return output + value.slice(index, match.index);
            }
            throw invalidQuotedString(line);
        }
        if (match[0] === '\n')
            throw invalidQuotedString(line);
        output += value.slice(index, match.index);
        const escaped = value[match.index + 1];
        if (escaped === undefined)
            throw unterminatedString(line);
        index = match.index + 2;
        switch (escaped) {
            case '"':
                output += '"';
                break;
            case '\\':
                output += '\\';
                break;
            case 'n':
                output += '\n';
                break;
            case 'r':
                output += '\r';
                break;
            case 't':
                output += '\t';
                break;
            case 'u': {
                const digits = value.slice(index, index + 4);
                if (!/^[0-9a-fA-F]{4}$/.test(digits)) {
                    throw invalidQuotedString(line);
                }
                const code = Number.parseInt(digits, 16);
                // Lone surrogates are rejected, as §7.1 requires.
                if (code >= 0xd800 && code <= 0xdfff) {
                    throw invalidQuotedString(line);
                }
                output += String.fromCharCode(code);
                index += 4;
                break;
            }
            default:
                throw invalidQuotedString(line);
        }
    }
    throw unterminatedString(line);
}
const QUOTE_OR_LF = /["\n]/g;
function skipQuotedRun(value, index) {
    QUOTE_OR_LF.lastIndex = index;
    while (QUOTE_OR_LF.test(value)) {
        const end = QUOTE_OR_LF.lastIndex;
        let start = end - 1;
        while (start > index && value.charCodeAt(start - 1) === 0x5c)
            start--;
        if ((end - 1 - start) % 2 === 0)
            return value[end - 1] === '"' ? end : -1;
    }
    return -1;
}
/**
 * Splits on the active delimiter, quote-aware, preserving empty tokens and
 * trimming exactly U+0020 around each token (§11.2). Content that trims to
 * nothing is zero cells.
 */
export function splitCells(content, delimiter) {
    if (trimSpaces(content) === '')
        return [];
    const cells = [];
    let start = 0;
    let inQuotes = false;
    for (let i = 0; i < content.length; i++) {
        const ch = content[i];
        if (inQuotes) {
            if (ch === '\\')
                i++;
            else if (ch === '"')
                inQuotes = false;
            continue;
        }
        if (ch === '"')
            inQuotes = true;
        else if (ch === delimiter) {
            cells.push(trimSpaces(content.slice(start, i)));
            start = i + 1;
        }
    }
    cells.push(trimSpaces(content.slice(start)));
    return cells;
}
/** Row/key-value disambiguation at row depth (§9.3). */
export function isTabularRow(content, delimiter) {
    const colon = findUnquoted(content, ':');
    if (colon === -1)
        return true;
    const first = findUnquoted(content, delimiter);
    return first !== -1 && first < colon;
}
/** TOONL always requires balanced quotes, including in a row under construction. */
export function splitDelimited(value, delimiter, line) {
    if (value === '') {
        return [];
    }
    const values = [];
    let start = 0;
    let quote = value.indexOf('"');
    let delim = value.indexOf(delimiter);
    while (quote !== -1 || delim !== -1) {
        if (delim !== -1 && (quote === -1 || delim < quote)) {
            values.push(trimSpaces(value.slice(start, delim)));
            start = delim + 1;
            delim = value.indexOf(delimiter, start);
        }
        else {
            const next = skipQuotedRun(value, quote + 1);
            if (next === -1)
                throw unterminatedString(line);
            quote = value.indexOf('"', next);
            if (delim !== -1 && delim < next)
                delim = value.indexOf(delimiter, next);
        }
    }
    values.push(trimSpaces(value.slice(start)));
    return values;
}
/** §5.2: a span without a closing quote protects the rest of this line.
 * Only token decoding determines whether the opening quote was structural. */
export function findUnquoted(value, needle) {
    let index = 0;
    let found = value.indexOf(needle);
    while (found !== -1) {
        const quote = value.indexOf('"', index);
        if (quote === -1 || found < quote)
            return found;
        index = skipQuotedRun(value, quote + 1);
        if (index === -1)
            return -1;
        if (found < index)
            found = value.indexOf(needle, index);
    }
    return -1;
}
export function isKeyValueContent(content, line) {
    const colon = findUnquoted(content, ':');
    if (colon === -1)
        return false;
    // Keep the existing fail-before-events behavior for an unclosed first value.
    let i = colon + 1;
    while (content[i] === ' ')
        i++;
    if (content[i] === '"' && skipQuotedRun(content, i + 1) === -1)
        throw unterminatedString(line);
    return true;
}
/**
 * A decoder-visible number: `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`.
 * Leading zeros in the integer part make the token a string (§4).
 */
export function isNumberToken(value) {
    return /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(value);
}
/**
 * The §7.2 "numeric-like" test used for quoting: unlike {@link isNumberToken} it
 * also matches leading-zero forms such as `05`, which decode as strings but must
 * still be quoted so they never decode as numbers.
 */
export function isNumericLike(value) {
    return /^[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(value);
}
/** Canonical decimal form per §2. JS already prints the shortest round-trip form. */
export function numberText(value) {
    if (Object.is(value, -0)) {
        return '0';
    }
    if (!Number.isFinite(value)) {
        throw toonError(0, 'number is not representable in TOON');
    }
    return String(value);
}
export function isPrimitive(value) {
    return (value === null ||
        typeof value === 'boolean' ||
        typeof value === 'number' ||
        typeof value === 'string');
}
export function primitiveText(value, delimiter) {
    if (isRawString(value))
        return value.value;
    if (value === null)
        return 'null';
    if (typeof value === 'boolean')
        return value ? 'true' : 'false';
    if (typeof value === 'number')
        return numberText(value);
    if (typeof value === 'string')
        return canonicalString(value, delimiter);
    throw toonError(0, 'not a primitive');
}
/** Unquoted keys must match `^[A-Za-z_][A-Za-z0-9_.]*$` (§7.3). */
export function isBareKey(value) {
    return /^[A-Za-z_][A-Za-z0-9_.]*$/.test(value);
}
export function canonicalKey(value) {
    return isBareKey(value) ? value : quoteString(value);
}
export function canonicalString(value, delimiter) {
    return needsQuotes(value, delimiter) ? quoteString(value) : value;
}
/** The §7.2 quoting checklist. */
export function needsQuotes(value, delimiter) {
    return (value === '' ||
        value[0] === ' ' || value[value.length - 1] === ' ' ||
        value === 'true' ||
        value === 'false' ||
        value === 'null' ||
        isNumericLike(value) ||
        /[:"\\[\]{}\u0000-\u001f]/.test(value) ||
        value.includes(delimiter) ||
        value.startsWith('-') ||
        value.startsWith('#'));
}
const QUOTE_ESCAPED = /["\\\u0000-\u001f]/g;
const isWellFormed = String.prototype.isWellFormed;
export function hasLoneSurrogate(value) {
    return isWellFormed ? !isWellFormed.call(value) : /[\uD800-\uDFFF]/u.test(value);
}
export function quoteString(value) {
    if (value.length >= 64 && !value.includes('\b') && !value.includes('\f') && !hasLoneSurrogate(value)) {
        return JSON.stringify(value);
    }
    return `"${escapeString(value)}"`;
}
/** Escapes a string for use inside a quoted TOON token. */
export function escapeString(value) {
    // Jumps between characters that need escaping with a regex scan and copies
    // the plain runs in between with slice — appending one character at a time
    // thrashes the GC on large strings (e.g. HTML payloads).
    let output = '';
    let runStart = 0;
    QUOTE_ESCAPED.lastIndex = 0;
    let match;
    while ((match = QUOTE_ESCAPED.exec(value)) !== null) {
        const code = value.charCodeAt(match.index);
        let escape;
        if (code === 0x22) {
            escape = '\\"';
        }
        else if (code === 0x5c) {
            escape = '\\\\';
        }
        else if (code === 0x0a) {
            escape = '\\n';
        }
        else if (code === 0x0d) {
            escape = '\\r';
        }
        else if (code === 0x09) {
            escape = '\\t';
        }
        else {
            escape = `\\u${code.toString(16).padStart(4, '0')}`;
        }
        output += value.slice(runStart, match.index) + escape;
        runStart = match.index + 1;
    }
    return `${output}${value.slice(runStart)}`;
}
/**
 * Sets an own enumerable property, even when the key is `__proto__`, which a
 * plain assignment would silently route to the prototype instead of the object.
 * Every other key takes a plain assignment: `defineProperty` on each key cost
 * about three times as much on large documents.
 */
export function setKey(object, key, value) {
    if (key === '__proto__') {
        Object.defineProperty(object, key, {
            value,
            writable: true,
            enumerable: true,
            configurable: true,
        });
    }
    else {
        object[key] = value;
    }
}
