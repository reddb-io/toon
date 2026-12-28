import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { decode } from '@reddb-io/toon';
import { CallToolResult, McpError, McpServer, textContent, toonContent } from '../dist/index.js';
import { serveStdio } from '../dist/stdio.js';

const fixture = JSON.parse(
  readFileSync(new URL('../../../tests/corpus/mcp/transcript.json', import.meta.url), 'utf8')
);
const STEP_COUNT = 26;

/** The service every session of the shared transcript runs against. */
function fixtureService() {
  return {
    serverInfo: { name: fixture.server.name, version: fixture.server.version },
    instructions: fixture.server.instructions,
    tools: {
      list: () => fixture.tools,
      call(name, args) {
        if (name === 'echo') return CallToolResult.text(String(args.text));
        if (name === 'fail') return CallToolResult.error('boom');
        throw McpError.unknownTool(name);
      },
    },
    resources: {
      list: () => fixture.resources,
      read(uri) {
        if (uri !== 'memo://hello') throw McpError.resourceNotFound(uri);
        return { contents: [{ uri, mimeType: 'text/plain', text: 'Hello' }] };
      },
    },
    prompts: {
      list: () => fixture.prompts,
      get(name, args) {
        if (name !== 'greet') throw McpError.invalidParams(`Unknown prompt: ${name}`);
        if (typeof args.name !== 'string') throw McpError.invalidParams('Missing argument: name');
        return {
          description: 'Greet someone.',
          messages: [{ role: 'user', content: textContent(`Hello, ${args.name}!`) }],
        };
      },
    },
  };
}

/** Exact match, except an error message is only compared when expected. */
function matches(actual, expected, path = '') {
  if (expected === null || typeof expected !== 'object') {
    assert.deepEqual(actual, expected, path);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected an array`);
    assert.equal(actual.length, expected.length, `${path}: length`);
    expected.forEach((entry, index) => matches(actual[index], entry, `${path}[${index}]`));
    return;
  }
  const keys = Object.keys(actual).filter(
    (key) => !(path.endsWith('.error') && key === 'message' && !('message' in expected))
  );
  assert.deepEqual(keys.sort(), Object.keys(expected).sort(), `${path}: members`);
  for (const key of Object.keys(expected)) matches(actual[key], expected[key], `${path}.${key}`);
}

test('the shared MCP transcript', async () => {
  assert.equal(fixture.schemaVersion, 'mcp-transcript-v1');
  assert.equal(fixture.protocolVersion, '2025-06-18');
  let steps = 0;
  for (const session of fixture.sessions) {
    const server = new McpServer(fixtureService());
    for (const [index, step] of session.steps.entries()) {
      steps += 1;
      const line = 'sendRaw' in step ? step.sendRaw : JSON.stringify(step.send);
      const answer = await server.handleLine(line);
      const where = `${session.name} step ${index}`;
      if (step.expect === null) {
        assert.equal(answer, undefined, `${where}: no response`);
      } else {
        assert.ok(!answer.includes('\n'), `${where}: one line`);
        matches(JSON.parse(answer), step.expect, where);
      }
    }
  }
  assert.equal(steps, STEP_COUNT);
});

test('stdio carries one JSON message per line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  output.setEncoding('utf8');
  output.on('data', (chunk) => lines.push(...chunk.split('\n').filter(Boolean)));
  const served = serveStdio(fixtureService(), { input, output });
  const [first] = fixture.sessions;
  for (const step of first.steps) input.write(`${JSON.stringify(step.send)}\n`);
  input.end();
  await served;
  const expected = first.steps.filter((step) => step.expect !== null);
  assert.equal(lines.length, expected.length);
  const byId = new Map(lines.map((line) => JSON.parse(line)).map((message) => [message.id, message]));
  for (const step of expected) matches(byId.get(step.expect.id), step.expect, `id ${step.expect.id}`);
});

test('toonContent renders a value as TOON text', () => {
  const result = CallToolResult.toon({ rows: [{ a: 1, b: 'x' }] });
  assert.equal(result.content[0].type, 'text');
  assert.deepEqual(decode(result.content[0].text), { rows: [{ a: 1, b: 'x' }] });
  assert.deepEqual(result.structuredContent, { rows: [{ a: 1, b: 'x' }] });
  assert.deepEqual(toonContent([1, 2]), { type: 'text', text: '[2]: 1,2' });
});

async function replay(chunks, limits) {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = [];
  output.on('data', (chunk) => replies.push(chunk));
  const served = serveStdio(fixtureService(), { input, output, limits });
  for (const chunk of chunks) input.write(chunk);
  input.end();
  await served;
  return Buffer.concat(replies).toString().trimEnd().split('\n').map((line) => JSON.parse(line));
}

test('MCP stdio counts UTF-8 bytes before dispatch regardless of line boundaries', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: '🦀' });
  const frame = Buffer.from(ping + '\n');
  const bytes = Buffer.byteLength(ping);
  for (const chunks of [[frame], Array.from(frame, (byte) => Buffer.from([byte]))]) {
    const [ok] = await replay(chunks, { maxFrameBytes: bytes });
    assert.deepEqual(ok.result, {});
    assert.equal(ok.id, '🦀');
    const rejected = await replay(chunks, { maxFrameBytes: bytes - 1 });
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].error.code, -32600);
    assert.equal(rejected[0].id, null);
  }
});

test('stdio keeps one UTF-8 byte budget across UTF-16 string splits', async () => {
  const ping = JSON.stringify({ jsonrpc: '2.0', method: 'ping', id: '🦀' });
  const split = ping.indexOf('🦀') + 1;
  for (const delta of [0, -1]) {
    const input = Readable.from([ping.slice(0, split), ping.slice(split) + '\n']);
    const output = new PassThrough();
    const limits = { maxFrameBytes: Buffer.byteLength(ping) + delta };
    await serveStdio(fixtureService(), { input, output, limits });
    const response = JSON.parse(output.read().toString());
    if (delta === 0) assert.equal(response.id, '🦀');
    else assert.equal(response.error.code, -32600);
  }
});

test('stdio settles on refusal even when the input does not emit close', { timeout: 2000 }, async () => {
  const input = new PassThrough({ emitClose: false });
  const output = new PassThrough();
  const served = serveStdio(fixtureService(), { input, output, limits: { maxFrameBytes: 4 } });
  input.write('12345\n');
  await served;
  assert.equal(JSON.parse(output.read().toString()).error.code, -32600);
  assert.equal(output.writableEnded, true);
});

test('MCP stdio preserves 512 tool results and failures across mixed UTF-8 chunks', async () => {
  const request = (id, method, params) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const messages = [request('init', 'initialize', {})];
  for (let id = 0; id < 512; id++) {
    messages.push(request(id, 'tools/call', {
      name: id % 17 === 0 ? 'fail' : 'echo',
      arguments: { text: 'linha\n🦀 ' + id },
    }));
  }
  const bytes = Buffer.from(messages.join('\r\n'));
  const chunks = [];
  for (let i = 0; i < bytes.length; i += 233) chunks.push(bytes.subarray(i, i + 233));
  const replies = await replay(chunks);
  assert.equal(replies.length, 513);
  const results = new Map(replies.map((reply) => [reply.id, reply.result]));
  assert.equal(results.size, 513);
  for (let id = 0; id < 512; id++) {
    const expected = id % 17 === 0 ? CallToolResult.error('boom') : CallToolResult.text('linha\n🦀 ' + id);
    assert.deepEqual(results.get(id), expected);
  }
});
