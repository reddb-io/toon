/**
 * Scalars, quoted strings, keys, delimiters and numbers — the lexical layer
 * TOON (§4, §7, §11) and TOONL both build on.
 */
/** The document delimiter of the default profile (spec §11.1). */
export declare const DOCUMENT_DELIMITER = ",";
/**
 * Splits like Rust's `str::lines`: on `\n`, dropping the trailing empty piece a
 * final newline would otherwise produce, and stripping a `\r` before each `\n`.
 */
export declare function splitLines(input: any): any;
/** Iterates string lines without allocating a whole-document line array. */
export declare function linesFromString(input: string): Generator<string>;
/** A quoted token with no closing quote, worded like the upstream reference. */
export declare function unterminatedString(line: any): import("./errors.js").ToonError;
/** Decodes a scalar token (spec §4): quoted string, literal, number, or bare string. */
export declare function parseScalar(value: any, line: any): any;
/** Token trimming is exactly U+0020 (§12); NBSP, HTAB and other whitespace are content. */
export declare function trimSpaces(text: any): any;
export declare function parseToonlScalar(value: any, line: any): any;
export declare function parseToonlKey(value: any, line: any): any;
export declare function parseQuotedString(value: any, line: any): string;
/**
 * Splits on the active delimiter, quote-aware, preserving empty tokens and
 * trimming exactly U+0020 around each token (§11.2). Content that trims to
 * nothing is zero cells.
 */
export declare function splitCells(content: string, delimiter: string): string[];
/** Row/key-value disambiguation at row depth (§9.3). */
export declare function isTabularRow(content: string, delimiter: string): boolean;
/** TOONL always requires balanced quotes, including in a row under construction. */
export declare function splitDelimited(value: any, delimiter: any, line: any): any[];
/** §5.2: a span without a closing quote protects the rest of this line.
 * Only token decoding determines whether the opening quote was structural. */
export declare function findUnquoted(value: any, needle: any): any;
export declare function isKeyValueContent(content: string, line: number): boolean;
/**
 * A decoder-visible number: `-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?`.
 * Leading zeros in the integer part make the token a string (§4).
 */
export declare function isNumberToken(value: any): boolean;
/**
 * The §7.2 "numeric-like" test used for quoting: unlike {@link isNumberToken} it
 * also matches leading-zero forms such as `05`, which decode as strings but must
 * still be quoted so they never decode as numbers.
 */
export declare function isNumericLike(value: any): boolean;
/** Canonical decimal form per §2. JS already prints the shortest round-trip form. */
export declare function numberText(value: any): string;
export declare function isPrimitive(value: any): boolean;
export declare function primitiveText(value: any, delimiter: any): any;
/** Unquoted keys must match `^[A-Za-z_][A-Za-z0-9_.]*$` (§7.3). */
export declare function isBareKey(value: any): boolean;
export declare function canonicalKey(value: any): any;
export declare function canonicalString(value: any, delimiter: any): any;
/** The §7.2 quoting checklist. */
export declare function needsQuotes(value: any, delimiter: any): any;
export declare function hasLoneSurrogate(value: string): boolean;
export declare function quoteString(value: any): string;
/** Escapes a string for use inside a quoted TOON token. */
export declare function escapeString(value: any): string;
/**
 * Sets an own enumerable property, even when the key is `__proto__`, which a
 * plain assignment would silently route to the prototype instead of the object.
 * Every other key takes a plain assignment: `defineProperty` on each key cost
 * about three times as much on large documents.
 */
export declare function setKey(object: any, key: any, value: any): void;
