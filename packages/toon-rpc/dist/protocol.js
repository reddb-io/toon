export const TOONRPC_VERSION = '1.0';
const arrayIsArray = Array.isArray;
const defineProperty = Object.defineProperty;
const getOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
const getPrototypeOf = Object.getPrototypeOf;
const hasOwn = Object.hasOwn;
const ownKeys = Reflect.ownKeys;
const objectPrototype = Object.prototype;
const objectPrototypeKeys = ownKeys(objectPrototype);
// Configurable limits are part of the later protocol-limits slice.
const MAX_SNAPSHOT_NODES = 25_000;
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
const isWellFormed = String.prototype.isWellFormed;
export function isUnicodeScalarString(value) {
    return typeof isWellFormed === 'function' && typeof value === 'string'
        ? isWellFormed.call(value)
        : !unpairedSurrogate.test(value);
}
function isCoreNumber(value) {
    return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}
function isPlainContainer(value, array) {
    let prototype = getPrototypeOf(value);
    if (array) {
        if (!arrayIsArray(prototype))
            return false;
        prototype = getPrototypeOf(prototype);
    }
    if (prototype === null)
        return !array;
    if (getPrototypeOf(prototype) !== null)
        return false;
    const keys = ownKeys(prototype);
    if (keys.length !== objectPrototypeKeys.length)
        return false;
    for (let i = 0; i < keys.length; i++) {
        const key = objectPrototypeKeys[i];
        if (keys[i] !== key && !keys.includes(key))
            return false;
    }
    return true;
}
function inspectContainer(source, omitUndefinedProperties, budget) {
    const array = arrayIsArray(source);
    if (!isPlainContainer(source, array))
        return undefined;
    // A single ownKeys trap is atomic; budgeting can only bound work after it returns.
    const keys = ownKeys(source);
    const children = [];
    let length = 0;
    let ordered = true;
    if (array) {
        const descriptor = getOwnPropertyDescriptor(source, 'length');
        if (!descriptor || !('value' in descriptor) || typeof descriptor.value !== 'number')
            return undefined;
        length = descriptor.value;
    }
    for (const key of keys) {
        if (typeof key !== 'string')
            return undefined;
        let property = key;
        if (array) {
            if (key === 'length')
                continue;
            if (!/^(0|[1-9]\d*)$/.test(key))
                return undefined;
            property = Number(key);
            if (!Number.isSafeInteger(property) || property >= length)
                return undefined;
            if (property !== children.length)
                ordered = false;
        }
        else if (!isUnicodeScalarString(key))
            return undefined;
        if (budget.remaining-- === 0)
            return undefined;
        const descriptor = getOwnPropertyDescriptor(source, key);
        if (!descriptor?.enumerable || !('value' in descriptor))
            return undefined;
        if (!array && omitUndefinedProperties && descriptor.value === undefined)
            continue;
        children.push([property, descriptor.value]);
    }
    if (array) {
        if (children.length !== length)
            return undefined;
        if (!ordered) {
            children.sort(([a], [b]) => Number(a) - Number(b));
            if (children.some(([key], index) => key !== index))
                return undefined;
        }
    }
    return { target: array ? new Array(length) : {}, children };
}
function snapshotCoreValueInternal(value, omitUndefinedProperties) {
    let result;
    const active = new WeakSet();
    const budget = { remaining: MAX_SNAPSHOT_NODES - 1 };
    const tasks = [{ kind: 'root', value }];
    try {
        while (tasks.length > 0) {
            const task = tasks.pop();
            if (task.kind === 'leave') {
                active.delete(task.value);
                continue;
            }
            const current = task.value;
            let copy;
            if (current === null ||
                typeof current === 'boolean' ||
                (typeof current === 'string' && isUnicodeScalarString(current)) ||
                (typeof current === 'number' && isCoreNumber(current))) {
                copy = current;
            }
            else if (typeof current === 'object') {
                if (active.has(current))
                    return undefined;
                active.add(current);
                const inspected = inspectContainer(current, omitUndefinedProperties, budget);
                if (!inspected)
                    return undefined;
                const { target, children } = inspected;
                copy = target;
                tasks.push({ kind: 'leave', value: current });
                for (let index = children.length - 1; index >= 0; index -= 1) {
                    const [key, child] = children[index];
                    tasks.push({ kind: 'value', value: child, target, key });
                }
            }
            else {
                return undefined;
            }
            if (task.kind === 'root')
                result = copy;
            else if (typeof task.key === 'string' && !hasOwn(objectPrototype, task.key)) {
                task.target[task.key] = copy;
            }
            else
                defineProperty(task.target, task.key, {
                    value: copy,
                    writable: true,
                    enumerable: true,
                    configurable: true,
                });
        }
    }
    catch {
        return undefined;
    }
    return result;
}
/** Validate and copy a core value without getters or later reads from the source. */
export function snapshotCoreValue(value) {
    return snapshotCoreValueInternal(value, false);
}
/** MCP boundary helper: omit undefined object properties but never array elements. */
export function snapshotCoreValueOmittingUndefinedProperties(value) {
    return snapshotCoreValueInternal(value, true);
}
export function snapshotParams(value) {
    const snapshot = snapshotCoreValue(value);
    return snapshot !== undefined && snapshot !== null && typeof snapshot === 'object'
        ? snapshot
        : undefined;
}
function snapshotObject(value) {
    const copy = snapshotCoreValue(value);
    return copy !== null && typeof copy === 'object' && !arrayIsArray(copy) ? copy : undefined;
}
export function snapshotRequestObject(value) {
    const record = snapshotObject(value);
    if (!record)
        return undefined;
    if (!hasOwn(record, 'toonrpc') || record.toonrpc !== TOONRPC_VERSION)
        return undefined;
    if (!hasOwn(record, 'method') || typeof record.method !== 'string' || record.method.length === 0) {
        return undefined;
    }
    if (hasOwn(record, 'params') && (record.params === null || typeof record.params !== 'object')) {
        return undefined;
    }
    if (hasOwn(record, 'id') && !isId(record.id))
        return undefined;
    const envelope = {
        toonrpc: TOONRPC_VERSION,
        method: record.method,
        ...(hasOwn(record, 'params') ? { params: record.params } : {}),
        ...(hasOwn(record, 'id') ? { id: record.id } : {}),
    };
    return envelope;
}
export function snapshotErrorObject(value) {
    const record = snapshotObject(value);
    if (!record)
        return undefined;
    if (!hasOwn(record, 'code') || !hasOwn(record, 'message'))
        return undefined;
    if (typeof record.code !== 'number' ||
        !Number.isInteger(record.code) ||
        record.code < -2147483648 ||
        record.code > 2147483647 ||
        typeof record.message !== 'string') {
        return undefined;
    }
    return {
        code: record.code,
        message: record.message,
        ...(hasOwn(record, 'data') ? { data: record.data } : {}),
    };
}
export function snapshotResponse(value) {
    const record = snapshotObject(value);
    if (!record)
        return undefined;
    if (!hasOwn(record, 'toonrpc') || record.toonrpc !== TOONRPC_VERSION)
        return undefined;
    if (!hasOwn(record, 'id') || !isId(record.id))
        return undefined;
    const hasResult = hasOwn(record, 'result');
    const hasError = hasOwn(record, 'error');
    if (hasResult === hasError)
        return undefined;
    if (hasResult) {
        return { toonrpc: TOONRPC_VERSION, result: record.result, id: record.id };
    }
    const error = snapshotErrorObject(record.error);
    return error ? { toonrpc: TOONRPC_VERSION, error, id: record.id } : undefined;
}
export function isCoreValue(value) {
    return snapshotCoreValue(value) !== undefined;
}
export function isId(value) {
    return (value === null ||
        (typeof value === 'string' && isUnicodeScalarString(value)) ||
        (typeof value === 'number' && Number.isSafeInteger(value)));
}
export function isParams(value) {
    return snapshotParams(value) !== undefined;
}
export function isRequestObject(value) {
    return snapshotRequestObject(value) !== undefined;
}
export function isNotification(value) {
    try {
        return !hasOwn(value, 'id');
    }
    catch {
        return false;
    }
}
export function isErrorObject(value) {
    return snapshotErrorObject(value) !== undefined;
}
export function isResponse(value) {
    return snapshotResponse(value) !== undefined;
}
//# sourceMappingURL=protocol.js.map