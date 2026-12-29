# TOON-RPC framing and dispatch

Run from the repository root with the workspace dependencies installed.

```sh
pnpm --filter @reddb-io/toon build
pnpm --filter @reddb-io/toon-rpc build
node benchmarks/rpc/bench.mjs
node benchmarks/rpc/loopback.mjs
node benchmarks/rpc/loopback.mjs --single
node benchmarks/rpc/loopback.mjs --workers=8
node benchmarks/rpc/compression.mjs
cargo bench --locked -p reddb-io-toon-rpc-tcp --bench loopback
cargo bench --locked -p reddb-io-toon-rpc --bench rpc
```

The two in-memory drivers use the same request and report median microseconds per
iteration over 11 samples of at least 30 ms each. Lower is faster. One
iteration decodes a complete burst of 1, 96 or 1,024 prebuilt frames, decodes
a reply with 256 KiB of text delivered in 1 KiB chunks, or dispatches a single
`tools/call` request whose result contains 4 KiB of text. Each decode uses a
fresh decoder and checks its final boundary. Dispatch includes parsing,
validation, handler execution and response serialization.

The in-memory drivers exclude network latency, database access,
model inference and concurrency. To compare revisions, use the same drivers
and runtime versions on the same machine, alternate the order of revisions,
and compare the medians for each workload separately.

The Node loopback workload uses four TCP clients with 64 calls per client
per round. After one warm-up round it times 10,240 synthetic lookups, including
large Unicode replies and 603 expected application errors. It checks the
result or error for every key, requires zero pending calls after every burst
and reports throughput and latency percentiles including client validation.
Both ends share a process. There is no database or model in this workload.
With `--single`, Node makes 512 warm-up calls followed by 4,096 small
successful calls, one at a time. With `--workers=N` each worker hosts its own
client and TCP server. The coordinator submits 256 calls in total per burst,
including the same errors and large replies as the default workload. It warms
up for 16 bursts and times 40. The supported counts are 1, 2, 4, 8 and 16.
Adding workers increases CPU and memory demand. This measures independent pairs
and does not predict the capacity of one server.

The Rust loopback uses a four-thread Tokio runtime. Each of three rounds
measures a single small request at a time, 256 concurrent small requests
and 256 concurrent mixed requests. Each case warms up for 512 calls.
The single case measures 4,096 calls. Each parallel case measures 65,536
calls over four connections with 64 calls each per burst. The mixed case
uses the same key schedule and error checks as Node.

Both loopback drivers print JSON. `rate` counts verified calls per second,
including expected errors. `p50`, `p95` and `p99` measure milliseconds from
each call to its checked result. `burstP99` starts the clock for every call
before submitting the first one in its burst, including worker scheduling.

Rust also reports the 99.9th percentile in milliseconds for each clock as
`p999` and `burstP999`. It uses the nearest rank for every percentile, keeping
all measured calls. With 65,536 calls, 65 observations follow the p99.9 rank.
With 4,096 calls, only four do, so a few slow calls can move that estimate
substantially. Calls in one burst can share a delay. Report multiple runs
and their spread. These loopback measurements do not establish a service
latency guarantee.

## Compression trade-offs

`compression.mjs` encodes an actual request and three server replies. It
checks gzip round trips at levels 1, 6 and 9 and reports bytes and process
CPU microseconds per operation. This isolates codec cost. It excludes
transport framing, network time and negotiation. The large string repeats
one pattern and represents a particularly compressible result.

The TCP profile stays uncompressed. For a Node WebSocket server using `ws`,
compression can be negotiated through the existing transport. For example,
to try level 1 on server replies of 4 KiB or more, use these options with
`WebSocketServer` before handing each connection to `attachWebSocket`.

```js
const options = {
  maxPayload: DEFAULT_LIMITS.maxFrameBytes,
  perMessageDeflate: {
    serverNoContextTakeover: true,
    clientNoContextTakeover: true,
    threshold: 4096,
    zlibDeflateOptions: { level: 1 },
  },
};
```

A peer that declines compression still receives regular frames. WebSocket
DEFLATE has different framing from gzip. Measure it with representative
data and link speeds. Keep compression disabled for messages that combine
secrets and untrusted input.
