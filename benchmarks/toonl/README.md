# TOONL throughput

Run from the workspace root with Node, Cargo and rustc available.

```sh
pnpm --filter @reddb-io/toon build
node --expose-gc benchmarks/toonl/run.mjs
node benchmarks/toonl/run.mjs --rust
```

Each workload warms up once and reports the median elapsed time and rows per second over seven runs. The Rust command builds the locked release library and compiles the driver in a temporary directory. Build time and dataset generation are excluded.

The input repeats 1,000 five-field records with numeric, boolean, plain and quoted cells. Compare the same runtime and workload on the same idle host before and after a change.

- **write** repeats one field order. **shuffled** reverses every other record, exercising the first-seen schema lookup. **tagged** alternates two independent lanes.
- JavaScript processes 50,000 rows, counting emitted text, parsing a buffered document and decoding 16 KiB chunks in order.
- Rust processes 100,000 rows, writing into a byte vector and reading the tagged stream through `ToonlReader`.

The two drivers exercise different caller paths. Use the regression suites for exact wire contents, cursor integrity, invalid rows and lane ordering.
