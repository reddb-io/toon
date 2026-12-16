import { type ToonProfile } from '../profile.js';
import { type EncodeReplacer } from './replacer.js';
export interface EncodeOptions {
    /** 'canonical' suppresses all RedDB extensions, even if requested. */
    profile?: ToonProfile;
    delimiter?: ',' | '|' | '\t';
    /** Positive integer spaces per nesting level. Defaults to 2. */
    indentSize?: number;
    /** @deprecated Use indentSize. */
    indent?: number;
    replacer?: EncodeReplacer;
    cyclicDiscriminatedArrays?: boolean;
    primitiveArrayColumns?: boolean;
    objectArrayColumns?: boolean;
    maxDepth?: number;
}
/** Encodes normalized JSON using the canonical v4.1 forms. */
export declare function encode(input: unknown, options?: EncodeOptions): string;
/** Encodes normalized JSON as TOON lines without trailing newlines. */
export declare function encodeLines(input: unknown, options?: EncodeOptions): Iterable<string>;
