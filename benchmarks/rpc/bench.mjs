import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { encodeFrame, FrameDecoder, Server } from '../../packages/toon-rpc/dist/index.js';

const request = Buffer.from('toonrpc: "1.0"\nmethod: tools/call\nparams:\n  name: lookup\n  key: record-12\nid: 42');

async function measure(name, run) {
  const samples = [];
  for (let i = 0; i < 11; i++) {
    const start = performance.now();
    let count = 0;
    do {
      const response = run();
      if (response) await response;
      count++;
    } while (performance.now() - start < 30);
    samples.push((performance.now() - start) * 1e3 / count);
  }
  console.log(name + ': ' + samples.sort((a, b) => a - b)[5].toFixed(2) + ' us per iteration');
}

for (const size of [1, 96, 1024]) {
  const chunk = Buffer.concat(Array(size).fill(encodeFrame(request)));
  await measure('unpack ' + size + ' frames', () => {
    const decoder = new FrameDecoder();
    assert.equal(decoder.push(chunk).length, size);
    decoder.finish();
  });
}

const response = Buffer.from('toonrpc: "1.0"\nresult: ' + 'x'.repeat(256 * 1024) + '\nid: 42');
const frame = encodeFrame(response);
await measure('unpack 256 KiB in 1 KiB chunks', () => {
  const decoder = new FrameDecoder();
  let bytes = 0;
  for (let offset = 0; offset < frame.length; offset += 1024) {
    for (const doc of decoder.push(frame.subarray(offset, offset + 1024))) bytes += doc.length;
  }
  decoder.finish();
  assert.equal(bytes, response.length);
});

const server = new Server();
server.register('tools/call', async () => ({ key: 'record-12', text: 'x'.repeat(4096) }));
const expected = await server.handle(request);
assert.ok(expected.length > 4096);
await measure('dispatch one call with a 4 KiB result', async () => {
  assert.equal((await server.handle(request)).length, expected.length);
});
