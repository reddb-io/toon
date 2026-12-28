import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker, parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { Client, RpcError, Server } from '../../packages/toon-rpc/dist/index.js';
import { serveTcp } from '../../packages/toon-rpc/dist/serve.js';
import { TcpTransport } from '../../packages/toon-rpc/dist/tcp.js';

const single = process.argv.includes('--single');
const workers = Number(process.argv.find((arg) => arg.startsWith('--workers='))?.slice(10) ?? 0);
assert.ok([0, 1, 2, 4, 8, 16].includes(workers) && !(workers && single));
const width = single ? 1 : 256 / (workers || 4);
const connections = single ? 1 : workers || 4;
const rounds = single ? 4096 : 40;
const diagnostics = [];
const big = 'récit\n🦀'.repeat(8192);
const record = (key) => ({ key, text: !single && key % 127 === 0 ? big : 'récit\n🦀' });
const server = new Server();
server.register('tools/call', async ({ name, arguments: { key } }) => {
  assert.equal(name, 'lookup');
  if (!single && key % 17 === 0) throw new RpcError(-32001, 'missing', { key });
  return record(key);
});
const pool = !parentPort ? Array.from({ length: workers }, () =>
  new Worker(new URL(import.meta.url), { argv: process.argv.slice(2) })
) : [];
const listener = pool.length ? undefined : await serveTcp(server);
const clients = Array.from({ length: parentPort ? 1 : pool.length ? 0 : connections }, () =>
  new Client(new TcpTransport({ host: '127.0.0.1', port: listener.address.port }), {
    requestTimeoutMs: 30000,
    onDiagnostic: (d) => diagnostics.push(d),
  })
);

async function lookup(client, key, submitted) {
  const start = performance.now();
  const request = client.call('tools/call', { name: 'lookup', arguments: { key } }, {
    id: key % 2 ? String(key) : key,
  });
  if (!single && key % 17 === 0) {
    await assert.rejects(request, (error) =>
      error instanceof RpcError && error.code === -32001 && error.data?.key === key
    );
  } else {
    assert.deepEqual(await request, record(key));
  }
  const end = performance.now();
  return [end - start, end - submitted];
}

async function burst(client, offset, submitted) {
  const pending = Array.from({ length: width }, (_, i) => lookup(client, offset + i, submitted));
  const samples = await Promise.all(pending);
  assert.equal(client.pendingCallCount, 0);
  return samples;
}

async function round(offset) {
  const submitted = performance.now();
  if (pool.length) {
    return Promise.all(pool.map(async (worker, i) => {
      const response = once(worker, 'message');
      worker.postMessage({ offset: offset + i * width, submitted });
      return (await response)[0];
    }));
  }
  return Promise.all(clients.map((client, i) => burst(client, offset + i * width, submitted)));
}

async function measure() {
  const cap = connections * width;
  const warmup = single ? 512 : workers ? 16 : 1;
  for (let i = 0; i < warmup; i++) await round(i * cap);
  const start = performance.now();
  const samples = [];
  for (let i = 0; i < rounds; i++) samples.push(...(await round(i * cap)).flat());
  const elapsed = performance.now() - start;
  assert.equal(samples.length, rounds * cap);
  const sorted = (index) => samples.map((sample) => sample[index]).sort((a, b) => a - b);
  const byCall = sorted(0);
  const byBurst = sorted(1);
  const q = (p, values = byCall) => +values[Math.ceil(values.length * p / 100) - 1].toFixed(3);
  console.log(JSON.stringify({
    workers, concurrent: cap, count: samples.length, errors: single ? 0 : Math.ceil(samples.length / 17),
    rate: Math.round(samples.length * 1000 / elapsed),
    p50: q(50), p95: q(95), p99: q(99), burstP99: q(99, byBurst),
  }));
}

try {
  if (parentPort) {
    parentPort.postMessage('ready');
    for (;;) {
      const [job] = await once(parentPort, 'message');
      if (!job) break;
      const results = await burst(clients[0], job.offset, job.submitted);
      assert.deepEqual(diagnostics, []);
      parentPort.postMessage(results);
    }
  } else {
    await Promise.all(pool.map((worker) => once(worker, 'message')));
    await measure();
  }
  assert.deepEqual(diagnostics, []);
} finally {
  await Promise.all(clients.map((client) => client.close()));
  await listener?.close();
  await Promise.all(pool.map(async (worker) => {
    if (worker.threadId === -1) return;
    const exit = once(worker, 'exit');
    worker.postMessage(null);
    assert.equal((await exit)[0], 0);
  }));
}
