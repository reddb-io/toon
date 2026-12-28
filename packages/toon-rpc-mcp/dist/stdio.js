/**
 * The MCP stdio transport: newline-delimited JSON-RPC messages on stdin and
 * stdout, one message per line with no embedded newlines. Anything else the
 * server prints must go to stderr.
 *
 * Requests are answered concurrently, as MCP allows, with at most
 * `maxPendingCalls` in flight; past that, and past a line longer than
 * `maxFrameBytes`, the stream is ended with a JSON-RPC error.
 */
import { DEFAULT_LIMITS } from '@reddb-io/toon-rpc';
import { McpServer } from './index.js';
/** Serve one MCP session over stdio; resolves once input ends and every answer is written. */
export function serveStdio(service, options = {}) {
    const input = options.input ?? process.stdin;
    const output = options.output ?? process.stdout;
    const maxLine = options.limits?.maxFrameBytes ?? DEFAULT_LIMITS.maxFrameBytes;
    const maxInFlight = options.limits?.maxPendingCalls ?? DEFAULT_LIMITS.maxPendingCalls;
    const server = new McpServer(service);
    const inFlight = new Set();
    let buffer = '';
    let bufferedBytes = 0;
    let stopped = false;
    const write = (line) => {
        if (!output.writableEnded)
            output.write(`${line}\n`);
    };
    return new Promise((resolve) => {
        let finishing;
        const finish = () => (finishing ??= (async () => {
            while (inFlight.size > 0)
                await Promise.all(inFlight);
            output.end(resolve);
        })());
        const stop = (message) => {
            stopped = true;
            write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message } }));
            input.destroy();
            void finish();
        };
        const answer = (line) => {
            if (inFlight.size >= maxInFlight)
                return stop('Too many requests in flight');
            const pending = server.handleLine(line).then((response) => {
                if (response !== undefined)
                    write(response);
            });
            inFlight.add(pending);
            void pending.finally(() => inFlight.delete(pending));
        };
        let trailingHigh = false;
        input.setEncoding('utf8');
        input.on('data', (chunk) => {
            if (stopped)
                return;
            let start = 0;
            while (start < chunk.length) {
                const end = chunk.indexOf('\n', start);
                const part = chunk.slice(start, end < 0 ? chunk.length : end);
                if (trailingHigh && /^[\uDC00-\uDFFF]/.test(part))
                    bufferedBytes -= 2;
                bufferedBytes += Buffer.byteLength(part);
                trailingHigh = end < 0 && /[\uD800-\uDBFF]$/.test(part);
                if (bufferedBytes > maxLine)
                    return stop('Message exceeds the size limit');
                buffer += part;
                if (end < 0)
                    return;
                const line = buffer.replace(/\r$/, '');
                buffer = '';
                bufferedBytes = 0;
                start = end + 1;
                if (line.trim() !== '')
                    answer(line);
                if (stopped)
                    return;
            }
        });
        input.on('end', () => {
            if (!stopped && buffer.trim() !== '')
                answer(buffer);
            void finish();
        });
        input.on('close', () => void finish());
    });
}
//# sourceMappingURL=stdio.js.map