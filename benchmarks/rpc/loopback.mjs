import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Client, RpcError, Server } from '../../packages/toon-rpc/dist/index.js';
import { serveTcp } from '../../packages/toon-rpc/dist/serve.js';
import { TcpTransport } from '../../packages/toon-rpc/dist/tcp.js';

const width = 64;
const rounds = 40;
const diagnostics = [];
const big = 'récit\n🦀'.repeat(8192);
const record = (key) => ({ key, text: key % 127 === 0 ? big : 'récit\n🦀' });
const server = new Server();
server.register('tools/call', async ({ name, arguments: { key } }) => {
  assert.equal(name, 'lookup');
  if (key % 17 === 0) throw new RpcError(-32001, 'missing', { key });
  return record(key);
});
const listener = await serveTcp(server);
const clients = Array.from({ length: 4 }, () =>
  new Client(new TcpTransport({ host: '127.0.0.1', port: listener.address.port }), {
    requestTimeoutMs: 30000,
    onDiagnostic: (d) => diagnostics.push(d),
  })
);

async function lookup(client, key) {
  const start = performance.now();
  const request = client.call('tools/call', { name: 'lookup', arguments: { key } }, {
    id: key % 2 ? String(key) : key,
  });
  if (key % 17 === 0) {
    await assert.rejects(request, (error) =>
      error instanceof RpcError && error.code === -32001 && error.data?.key === key
    );
  } else {
    assert.deepEqual(await request, record(key));
  }
  return performance.now() - start;
}

async function burst(client, offset) {
  const pending = Array.from({ length: width }, (_, i) => lookup(client, offset + i));
  const samples = await Promise.all(pending);
  assert.equal(client.pendingCallCount, 0);
  return samples;
}

try {
  await Promise.all(clients.map((client, i) => burst(client, i * width)));
  const start = performance.now();
  const samples = [];
  for (let round = 0; round < rounds; round++) {
    const replies = await Promise.all(clients.map((client, i) =>
      burst(client, (round * clients.length + i) * width)
    ));
    samples.push(...replies.flat());
  }
  const elapsed = performance.now() - start;
  assert.deepEqual(diagnostics, []);
  samples.sort((a, b) => a - b);
  const percentile = (p) => samples[Math.ceil(samples.length * p / 100) - 1].toFixed(2);
  console.log(`${samples.length} checked calls, ${Math.ceil(samples.length / 17)} expected errors, ${Math.round(samples.length * 1000 / elapsed)} calls/s`);
  console.log([50, 95, 99].map((p) => `p${p} ${percentile(p)} ms`).join(', '));
} finally {
  await Promise.all(clients.map((client) => client.close()));
  await listener.close();
}
