/**
 * Renders the canonical decode event stream as JSON text, one piece at a time,
 * with no buffering of fields on the strict path. Mirrors the upstream
 * `@toon-format/cli` writer, including its `indent: 0` compact form.
 */
/**
 * In tolerant mode each open object owns its fields until it closes.
 * Map.set replaces the value in the first key's position, including numeric
 * names. Root arrays still stream one row at a time.
 */
export async function* lastValuePerKey(events) {
    const objects = [];
    let field;
    for await (const event of events) {
        if (event.type === 'key') {
            field = [];
            objects.at(-1).fields.set(event.key, field);
        }
        else if (event.type === 'endObject') {
            const object = objects.pop();
            field = object.parent;
            for (const value of object.fields.values()) {
                if (field) {
                    for (const item of value)
                        field.push(item);
                }
                else {
                    yield* value;
                }
            }
        }
        if (field)
            field.push(event);
        else
            yield event;
        if (event.type === 'startObject') {
            objects.push({ fields: new Map(), parent: field });
            field = undefined;
        }
    }
}
export async function* jsonStreamFromEvents(events, indent = 2) {
    const stack = [];
    for await (const event of events) {
        const parent = stack.at(-1);
        if (event.type === 'endObject' || event.type === 'endArray') {
            const object = event.type === 'endObject';
            if (stack.pop()?.type !== (object ? 'object' : 'array')) {
                throw new Error(`Mismatched ${event.type} event`);
            }
            if (indent > 0 && parent.needsComma) {
                yield '\n';
                yield ' '.repeat(stack.length * indent);
            }
            yield object ? '}' : ']';
            continue;
        }
        if (event.type === 'key' && parent?.type !== 'object') {
            throw new Error('Key event outside of object context');
        }
        if (event.type === 'primitive' && parent?.type === 'object' && !parent.expectValue) {
            throw new Error('Primitive event without preceding key in object');
        }
        if (event.type === 'key' || parent?.type === 'array') {
            if (parent.needsComma)
                yield ',';
            if (indent > 0) {
                yield '\n';
                yield ' '.repeat(stack.length * indent);
            }
        }
        if (parent) {
            parent.needsComma = true;
            parent.expectValue = event.type === 'key';
        }
        switch (event.type) {
            case 'key':
                yield JSON.stringify(event.key);
                yield indent > 0 ? ': ' : ':';
                break;
            case 'primitive':
                yield JSON.stringify(event.value);
                break;
            case 'startObject':
                yield '{';
                stack.push({ type: 'object', needsComma: false });
                break;
            case 'startArray':
                yield '[';
                stack.push({ type: 'array', needsComma: false });
                break;
        }
    }
    if (stack.length !== 0) {
        throw new Error('Incomplete event stream: unclosed objects or arrays');
    }
}
