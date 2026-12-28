import assert from 'node:assert/strict';
import { gzipSync, gunzipSync } from 'node:zlib';
import { Server, TOONRPC_VERSION } from '../../packages/toon-rpc/dist/index.js';
import { encode } from '../../packages/toon/dist/index.js';

const utf8 = (value) => Buffer.from(encode(value));
const request = utf8({
  toonrpc: TOONRPC_VERSION, method: 'tools/call',
  params: { name: 'lookup', arguments: { key: 42 } }, id: 1,
});
const server = new Server();
const documents = new Map([['request', request]]);
for (const [name, result] of [
  ['small', { key: 42, text: 'r\u00e9cit\n\u{1f980}' }],
  ['table', Array.from({ length: 256 }, (_, key) => ({ key, score: (key * 7919) % 10000 }))],
  ['repeated', { key: 42, text: 'r\u00e9cit\n\u{1f980}'.repeat(8192) }],
]) {
  server.register('tools/call', async () => result);
  const reply = Buffer.from(await server.handle(request));
  assert.deepEqual(reply, utf8({ toonrpc: TOONRPC_VERSION, result, id: 1 }));
  documents.set(name, reply);
}

for (const [name, input] of documents) {
  for (const level of [1, 6, 9]) {
    const pack = () => gzipSync(input, { level });
    const packed = pack();
    const unpack = () => gunzipSync(packed, { maxOutputLength: input.length });
    assert.deepEqual(unpack(), input);
    const cpu = (operation, size) => {
      const n = Math.min(8192, Math.max(1024, Math.ceil(32_000_000 / input.length)));
      for (let i = 0; i < 32; i++) operation();
      const start = process.cpuUsage();
      let total = 0;
      for (let i = 0; i < n; i++) total += operation().length;
      const { user, system } = process.cpuUsage(start);
      assert.equal(total, n * size);
      return +((user + system) / n).toFixed(2);
    };
    console.log(JSON.stringify({
      name, bytes: input.length, level, gzipBytes: packed.length,
      compressCpuUs: cpu(pack, packed.length), decompressCpuUs: cpu(unpack, input.length),
    }));
  }
}
