/**
 * Client for this repository's legacy ACP-style REST contract.
 *
 * **Legacy and terminal.** This is not IBM/BeeAI's Agent Communication
 * Protocol and not Zed's Agent Client Protocol, and it does not interoperate
 * with either — the run envelope, the message-part model and the status
 * vocabulary were invented here. The wire shapes are pinned by
 * `docs/acp-legacy-openapi.yaml` and are frozen: only correctness, safety and
 * lifecycle fixes that keep them byte-identical land here.
 */
import { decode, encode } from '@reddb-io/toon';
export const ACP_API_VERSION = '0.1.0';
async function request(url, options, what, parts) {
    const type = options.toon ? 'application/toon' : 'application/json';
    const init = { headers: { Accept: type } };
    if (what === 'call') {
        const payload = { parts };
        init.method = 'POST';
        init.headers = { 'Content-Type': type, Accept: type };
        init.body = options.toon ? encode(payload) : JSON.stringify(payload);
    }
    const response = await acpFetch(url, init, options);
    if (!response.ok) {
        const detail = what === 'call' ? ` ${response.statusText}` : '';
        throw new Error(`ACP ${what} failed: ${response.status}${detail}`);
    }
    const text = await response.text();
    if (options.toon)
        return decode(text);
    try {
        return JSON.parse(text);
    }
    catch (cause) {
        throw new Error(`ACP ${what} returned invalid JSON`, { cause });
    }
}
/**
 * Run one fetch with an optional caller signal and an optional timeout, and
 * clean up the timer whichever way the request ends.
 */
async function acpFetch(url, init, options) {
    const { signal, timeoutMs } = options;
    if (timeoutMs === undefined) {
        return await fetch(url, signal ? { ...init, signal } : init);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted)
        onAbort();
    else
        signal?.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(new Error(`ACP request timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
        return await fetch(url, { ...init, signal: controller.signal });
    }
    finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}
export async function callAgent(baseUrl, agentName, parts, options = {}) {
    return request(`${baseUrl}/agents/${agentName}/runs`, options, 'call', parts);
}
export async function listAgents(baseUrl, options = {}) {
    return request(`${baseUrl}/agents`, options, 'list');
}
//# sourceMappingURL=index.js.map