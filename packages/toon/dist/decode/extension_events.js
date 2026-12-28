/** Event emitters for the reddb array-column extensions. */
import { toonError } from '../errors.js';
import { isTabularRow, parseScalar, splitCells } from '../lexical.js';
/** Decode a buffered tabular span and expose only JSON-semantic events. */
export function* emitExtensionRows(fields, lines, length, delimiter, rowDepth, headerLine, options) {
    const reader = new ExtensionReader(lines, delimiter, options);
    yield* reader.rows(fields, length, 0, rowDepth, headerLine, true);
}
class ExtensionReader {
    lines;
    delimiter;
    options;
    constructor(lines, delimiter, options) {
        this.lines = lines;
        this.delimiter = delimiter;
        this.options = options;
    }
    *rows(fields, length, index, depth, fallbackLine, root = false) {
        const layout = fields.some(field => field.children)
            ? this.inferLayout(fields, length, index, depth)?.fields
            : new Set();
        const flatWidth = rowWidth(fields);
        for (let row = 0; row < length; row++) {
            const source = this.lines[index];
            if (!source || source.depth < depth)
                throw this.lengthMismatch(index, fallbackLine);
            const { number: line, content } = source;
            if (source.depth > depth)
                throw toonError(line, 'invalid indentation');
            if (source.blankBefore && this.options.strict)
                throw toonError(source.blankLine, 'blank line inside array');
            if (!isTabularRow(content, this.delimiter))
                throw this.lengthMismatch(index, fallbackLine);
            const cells = splitCells(content, this.delimiter);
            const state = {
                line, cells, cellIndex: 0, nextIndex: index + 1, childDepth: depth + 1,
                flatWidth, childTableFields: layout,
            };
            if (root && fields.length === 1 && fields[0].fixedLength !== undefined) {
                yield* emitList(fields[0], state);
            }
            else {
                yield* this.object(fields, state);
            }
            if (state.cellIndex !== cells.length)
                throw toonError(line, 'array row length mismatch');
            index = state.nextIndex;
        }
        if (this.hasExtraRow(index, depth))
            throw toonError(this.lines[index].number, 'array length mismatch');
        return index;
    }
    *object(fields, state) {
        const { line, cells, childDepth } = state;
        yield { type: 'startObject', line };
        for (let i = 0; i < fields.length; i++) {
            const field = fields[i];
            yield { type: 'key', key: field.name, line };
            if (field.fixedLength !== undefined || field.listDelimiter !== undefined) {
                yield* emitList(field, state);
            }
            else if (!field.children) {
                yield { type: 'primitive', value: parseScalar(takeCell(state), line), line };
            }
            else {
                const count = parseChildCount(cells[state.cellIndex]);
                const childTable = state.childTableFields?.has(field) ?? (count !== undefined && (this.lines[state.nextIndex]?.depth === childDepth || (cells.length !== state.flatWidth &&
                    cells.length - state.cellIndex - 1 < rowWidth(field.children) + rowWidth(fields.slice(i + 1), true))));
                if (!childTable) {
                    yield* this.object(field.children, state);
                    continue;
                }
                if (!this.options.objectArrayColumns || count === undefined) {
                    throw toonError(line, 'array row length mismatch');
                }
                state.cellIndex++;
                yield { type: 'startArray', length: count, line };
                state.nextIndex = yield* this.rows(field.children, count, state.nextIndex, childDepth, line);
                yield { type: 'endArray', line: this.lines[state.nextIndex - 1]?.number ?? line };
            }
        }
        yield { type: 'endObject', line };
    }
    inferLayout(fields, length, start, depth) {
        const candidates = fields.filter(field => field.children !== undefined);
        if (candidates.length > 12)
            return undefined;
        let best;
        for (let mask = 0; mask < 1 << candidates.length; mask++) {
            const selected = new Set(candidates.filter((_, index) => mask & (1 << index)));
            const nextIndex = this.validateRows(fields, selected, length, start, depth);
            if (nextIndex === undefined)
                continue;
            if (!best || nextIndex > best.nextIndex || (nextIndex === best.nextIndex && selected.size < best.fields.size)) {
                best = { fields: selected, nextIndex };
            }
        }
        return best;
    }
    validateRows(fields, tables, length, index, depth) {
        try {
            for (let row = 0; row < length; row++) {
                const line = this.lines[index++];
                if (!line || line.depth !== depth || (line.blankBefore && this.options.strict) ||
                    !isTabularRow(line.content, this.delimiter))
                    return undefined;
                const cells = splitCells(line.content, this.delimiter);
                let cell = 0;
                for (const field of fields) {
                    if (tables.has(field)) {
                        const count = parseChildCount(cells[cell++]);
                        if (count === undefined)
                            return undefined;
                        const nested = this.inferLayout(field.children, count, index, depth + 1);
                        if (!nested)
                            return undefined;
                        index = nested.nextIndex;
                    }
                    else {
                        cell += fieldWidth(field);
                    }
                    if (cell > cells.length)
                        return undefined;
                }
                if (cell !== cells.length || this.lines[index]?.depth > depth)
                    return undefined;
            }
            return this.hasExtraRow(index, depth) ? undefined : index;
        }
        catch {
            return undefined;
        }
    }
    hasExtraRow(index, depth) {
        const next = this.lines[index];
        return next !== undefined && next.depth >= depth && isTabularRow(next.content, this.delimiter);
    }
    lengthMismatch(index, fallback) {
        const line = this.lines[index]?.number ?? this.lines.at(-1)?.number ?? fallback;
        return toonError(line, 'array length mismatch');
    }
}
function takeCell(state) {
    const cell = state.cells[state.cellIndex++];
    if (cell === undefined)
        throw toonError(state.line, 'array row length mismatch');
    return cell;
}
function* emitList(field, state) {
    const { line, cells, cellIndex } = state;
    let values;
    if (field.fixedLength === undefined) {
        values = splitCells(takeCell(state), field.listDelimiter);
    }
    else {
        state.cellIndex += field.fixedLength;
        if (state.cellIndex > cells.length)
            throw toonError(line, 'array row length mismatch');
        values = cells.slice(cellIndex, state.cellIndex);
    }
    yield { type: 'startArray', length: values.length, line };
    for (const cell of values)
        yield { type: 'primitive', value: parseScalar(cell, line), line };
    yield { type: 'endArray', line };
}
function parseChildCount(value) {
    return value !== undefined && /^(0|[1-9][0-9]*)$/.test(value) ? Number(value) : undefined;
}
function rowWidth(fields, minimum = false) {
    return fields.reduce((width, field) => width + (minimum && field.children ? 1 : fieldWidth(field)), 0);
}
function fieldWidth(field) {
    return field.fixedLength ?? (field.children ? rowWidth(field.children) : 1);
}
