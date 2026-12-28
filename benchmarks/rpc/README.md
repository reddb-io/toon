# TOON-RPC framing and dispatch

Run from the repository root with the workspace dependencies installed.

```sh
pnpm --filter @reddb-io/toon build
pnpm --filter @reddb-io/toon-rpc build
node benchmarks/rpc/bench.mjs
node benchmarks/rpc/loopback.mjs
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
