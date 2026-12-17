# Reusable tq queries (prototype)

This experiment uses the release `tq` executable and canonical JSON/TOON input. It does not change the format, decoder or Rust command line. Run from the repository root with the TypeScript package built. Use Node 22.5+ for the benchmark workload, which calls the existing paired-task generator.

## Redcode session tasks

The current SDK installation exposes one tool, `session_tasks`. An empty object requests the ordinary minimal task list. Optional `id`, `status` and `priority` conditions are combined using AND. Select `view: "count"` or `view: "ids"` for smaller outputs. For instance, `{"status":"blocked","priority":"high","view":"ids"}` uses the reviewed intersection query. ID lookup preserves leading zeros. Each query runs on the current snapshot. An ID lookup with additional conditions checks those fields on the selected row. Empty, duplicate-ID or missing-ID boards are handled locally by the host.

The optional [Redcode adapter](./redcode.mjs) supplies eleven reviewed filters, including those used by the original `tq_tasks` interface. A host binds it to the read-only SDK tool with `yield* install(() => taskCatalog({ exe }))` before activating locations. Import `install` from `@opencode/core/tool/plugin/tq-catalog` in a Redcode source checkout containing the companion tool. Use an absolute path to the release binary. Keep one instance per location and use the agent phase as the scope. The adapter never calls a model.

```js
import { taskCatalog } from './benchmarks/catalog/redcode.mjs'

const catalog = taskCatalog()
const result = await catalog.execute({
  question: 'List session task IDs with status blocked',
  scope: 'build',
  format: 'json',
  wire: JSON.stringify({ tasks: [{ id: '007', status: 'blocked', priority: 'high' }] }),
})
if (result.ok) console.log(result.value, result.hit)
```

The tool translates typed operations to canonical questions and supplies current rows after permission and phase checks. The unified tool returns an empty selection for an absent ID. The adapter stores validated templates and recomputes each result. Run `pnpm benchmark:catalog:verify` to exercise the contracts, parameter changes, phase boundaries, persistence and invalidation with the actual binary.

```sh
pnpm --filter @reddb-io/toon build
cargo build --locked --release -p reddb-io-tq --bin tq
pnpm benchmark:catalog:verify
pnpm benchmark:catalog ./plan.json
```

## Calling the catalog

The [closed English and Portuguese grammar](intents.mjs) recognizes 17 question families. Text lookup is deterministic and has no inference cost. Unsupported questions fail explicitly. Supply a stable source scope for each independent schema domain. A question and its input are separate, and the provider sees only a parameterized task, type information and diagnostics.

```js
import { QueryCatalog } from './benchmarks/catalog/catalog.mjs'
import { buildPlan } from './benchmarks/catalog/workload.mjs'

const { rows, fixtures } = await buildPlan()
const catalog = new QueryCatalog({ fixtures, file: './catalog-state.json' })
// Substitute an async model provider for the example candidate.
const propose = async (prompt, attempt) =>
  '.employees[] | select(.id == $employee) | .name'
const first = await catalog.execute(rows[1], propose)
const second = await catalog.execute(rows[18]) // lookup only
console.log(first.value, second.value, second.hit)
```

The benchmark plan attaches an answer key to each row for external grading. The public `execute({ question, format, wire, scope }, generate?)` method accepts only the four named inputs. It ignores the answer key. The second call binds a different employee and runs the stored filter on new data in a different encoding. No response or raw input is stored in the snapshot. On a miss the generator receives `(prompt, attempt)`, with one repair permitted after rejection. The result includes `ok`, the value or reason, hit status, number of entries invalidated, and admission diagnostics.

Register trusted checks under `hash(prepare(example).prompt)`. Supply at least two independent fixtures with the same contract, each containing `question`, `wire`, `format` and `expected`. Vary parameters, data, field order and boundaries. The sample workload uses one JSON example and one TOON example per contract. Select a new revision when review policy or provider requirements change. Typed parameters use `--arg` and `--argjson`. The catalog stores a filter only after the checks and its first execution succeed. On hits it executes the filter again, checking type, cardinality and applicable order constraints. These checks cannot prove arbitrary business semantics.

The schema signature includes all nested fields, primitive types and homogeneous array element shapes. Values, object key order and array length do not alter it. Empty and heterogeneous arrays fail closed because this prototype cannot establish a unique type from them. Schema drift evicts the entire affected group in that scope, including on rollback. Unknown schemas require new fixtures. A change to examples or parameter descriptions invalidates the affected intent. Version and binary fingerprints protect against reuse across incompatible snapshots. One catalog instance serializes concurrent requests. Use one writer per trusted snapshot file. The checksum detects accidental edits and is not an authenticity guarantee.

### Checking parameter changes

Choose examples where a fixed parameter would produce the wrong answer. For the session task filters, the first board asks for blocked, high-priority tasks. The second asks for in-progress, medium-priority tasks. It still contains blocked tasks with medium priority and an in-progress task with high priority. This makes both conditions observable even when the correct intersection is empty.

The regression test keeps a third board outside admission. It checks that a rejected filter can be repaired and reused with new bindings, reversed input order and IDs containing leading zeros. Changing the admission examples invalidates matching stored templates on their next use.

## Local execution modes

The default `taskCatalog({ exe })` uses the synchronous CLI. Pass `mode: 'async'` for a fresh nonblocking process on each run, or `mode: 'persistent'` for one lazy child per catalog. Both validation and data queries use the selected mode. All three preserve the single ordered queue. This keeps schema changes, checks and admissions ordered even when different sessions submit at once. Each result includes `queueMs` (time waiting for dispatch), `executionMs` (data query only) and `totalMs` (including wait, preparation and checks). Check times are in `attempts[].check.ms`.

Use a matching release binary. Always `await catalog.close()` in a `finally` block when done. New submissions fail after close starts, pending calls finish, and the child exits on EOF. The experimental `tq --catalog-stdio` pipe accepts one JSON line per request with an integer `id`, a `format` of `json` or `toon`, a `wire` string, an `args` object and a reviewed `filter`. It returns the same ID with CLI `stdout` or an `error`. It parses a fresh document and bindings for every call. The pipe has no network listener or file argument. The parent enforces a five-second deadline and 64 KiB of output, and discards a broken pipe. A new request can start a new worker. The frame limit is 4 MiB including the newline. Use this internal mode only with a trusted catalog. The optional disk snapshot is independent of process lifetime.

## Replaying an experiment

```sh
pnpm benchmark:catalog:replay "$D13" ./replay.json
node benchmarks/catalog/export.mjs "$D13" ./registry.json
node benchmarks/catalog/query.mjs ./registry.json ./state.json json "What is the name of employee emp-008?" < employees.json
```

The input directory contains `plano.json`, `tarifas.json`, the two model JSONL traces, and one `-bindings.jsonl` trace per model. They are study artifacts outside the repository. The replay makes no API calls. It reconstructs the plan, checks prompt hashes and trial order, validates attempts and compares matching calls with and without the catalog. It reopens the snapshot between the second and third round. The original and revised prompts differ only on employee ID and team name roles. The final comparison uses revised calls only on those rows, keeping the original results separately. The prompt adapter and study data are not runtime dependencies.

The sample registry exporter uses the Astra trace by default. It executes all 59 requests before writing the registry. Review generated templates before using them outside the study. Only use trusted files and synthetic data in this prototype. Execution avoids a shell and limits duration and output. Its conservative filter checks can reject valid expressions, including a variable named `$input`. They are not a sandbox. Production deployment would require execution isolation, metrics on real workloads, a plan for routing misses, access control and invalidation for changes in meaning that preserve field types.
