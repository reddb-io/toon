# TOON-RPC framing and dispatch

Run from the repository root with the workspace dependencies installed.

```sh
pnpm --filter @reddb-io/toon build
pnpm --filter @reddb-io/toon-rpc build
node benchmarks/rpc/bench.mjs
cargo bench --locked -p reddb-io-toon-rpc --bench rpc
```

Both drivers use the same request and report the median microseconds per
iteration over 11 samples of at least 30 ms each. Lower is faster. One
iteration decodes a complete burst of 1, 96 or 1,024 prebuilt frames, decodes
a reply with 256 KiB of text delivered in 1 KiB chunks, or dispatches a single
`tools/call` request whose result contains 4 KiB of text. Each decode uses a
fresh decoder and checks its final boundary. Dispatch includes parsing,
validation, handler execution and response serialization.

The drivers run in memory. They exclude network latency, database access,
model inference and concurrency. To compare revisions, use the same drivers
and runtime versions on the same machine, alternate the order of revisions,
and compare the medians for each workload separately.
