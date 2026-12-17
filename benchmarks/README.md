# Benchmarks

This directory is the canonical source for reproducible TOON efficiency and
accuracy evidence. Benchmark results belong here, not in the root README or the
published package READMEs.

See the [tq query catalog prototype](catalog/README.md) for a paired replay of generated
and reused filters, schema changes, and cost per successful task.

## Attribution

The benchmark layout and dataset family names are adapted from the upstream
reference implementation's benchmark methodology at `vendor/toon/benchmarks`
from `toon-format/toon`. This repository does not execute that prototype code;
the harnesses here measure the shipped implementations, especially the
`@reddb-io/toon` workspace package and the `reddb-io-toon` crate surface covered
by the repository tests.

## Accuracy

Verify dataset generation, generated answers and post-encode structural
corruption without API credentials:

```bash
pnpm benchmark:accuracy:verify
```

The deterministic suite uses seed `218`. It generates employee records,
retrieval questions and structured-generation tasks. A second track applies
truncation, extra-row and width-mismatch damage *after* each document is
encoded, preserving TOON's declared row count and field list in the same way as
the upstream structural-validation track. Offline fixtures independently prove
generation syntax and semantics, retries, raw-artifact retention, report-schema
validation, and equal task/output-token budgets for JSON and TOON.

Policy: this repository does not run model-accuracy evaluations as part of its
work or its gates; model accuracy is left to the upstream TOON benchmarks, and
the local harness exists for offline verification and for anyone who wants to
reproduce an observation on their own account. Optional model observations
require an OpenAI API key:

```bash
pnpm benchmark:accuracy
```

They are written to `benchmarks/results/retrieval-accuracy.md` and
`benchmarks/results/accuracy-report.json`, with raw structured-generation
responses under `benchmarks/results/accuracy-raw/` and the run's provenance in
`benchmarks/results/accuracy-run-metadata.json`: git revision, Node version,
provider, model, endpoint host, settings, and a SHA-256 of every source that
shaped the prompts and the scoring. These observations are reporting
artifacts, not CI or merge-gate evidence.

The accuracy run compares compact JSON with both shipped TOON encoders: the
TypeScript package and the Rust crate through `tq`. Structured generation also
runs a `json-object-mode` baseline, which asks the provider's JSON mode for
the same tasks, so TOON is measured against constrained JSON output and not
only free-form JSON (the question in toon-format/toon#19). Its Markdown report includes
per-encoder retrieval accuracy, separate scores for structured questions and
structural corruption, structured-generation observations, and a byte-for-byte
TypeScript/Rust output comparison. Retrieval answers and structured outputs are
validated deterministically; no LLM judge is used. Set
`BENCHMARK_ACCURACY_MODEL` to select a model or `BENCHMARK_ACCURACY_LIMIT` to
make a smaller reporting run. `OPENAI_BASE_URL` points the run at any
OpenAI-compatible gateway, and `BENCHMARK_ACCURACY_DRY_RUN=1` prints the
encoders and the upper bound of model requests without a key, the network, or
a Rust build. Without `OPENAI_API_KEY`, the reporting command exits with setup
instructions; the verification command remains fully offline.

### Paired local pilot

Run the pilot from the repository root with Node 26, the built codec and a
local chat-completions server. For the recorded Qwen3 trial we used one slot,
a 4096-token context, GPU offload and the model alias below. Keep the local
server on loopback. The last argument must be a new file.

```sh
pnpm --filter @reddb-io/toon build
pnpm benchmark:accuracy:verify
node benchmarks/accuracy/local-pilot.mjs 8080 qwen3-1.7b-q8 observations.jsonl
node benchmarks/accuracy/summarize-pilot.mjs observations.jsonl
```

Use a model server that returns token counts and honors the chat template,
seed, temperature and prompt-cache options in the runner. The local pilot
sends only synthetic questions and never dispatches actions. It alternates
JSON and canonical TOON on the same cases, keeps the format name out of
reading prompts and asks for a specific output format in generation tasks.
The ordered history is a projection of interleaved TOONL events. The two
argument tasks request JSON in both conditions.

The first pass makes 46 calls. Only failed answers get a second attempt,
with the same data, a generic instruction to recheck and no answer key.
Each line retains the raw output, usage, elapsed time and prompt hash.
The summary checks the full schedule, regenerates scores and rejects
incomplete runs. Keep the code revision and server configuration with
the log. Do not combine different models into one sample.

The reading summary excludes the three intentionally damaged documents
and both generation tasks. Broken documents are separate because row
counts can be verified in TOON even when the equivalent JSON is still
well-formed. Report question counts and paired wins along with the exact
two-sided sign test. A small pilot cannot establish equivalence.

Latency is the nearest-rank p95 of the sum of request durations per task,
including a retry where needed. Input and output usage include failed
requests. To estimate spend, append the input and output prices **per
million tokens**, in the same currency, to the summary command. Without
rates, cost stays null. Price per correct answer divides the entire arm's
spend by its final correct count and stays null if none succeeded.

### Raw versus projected inputs

Use `tq` in release mode for the projection pilot. The plan is an offline
artifact that a provider adapter can execute. Preparing and scoring a plan
makes no network or model requests.

```sh
cargo build --locked -p reddb-io-tq --bin tq --release
pnpm --filter @reddb-io/toon build
pnpm benchmark:accuracy:verify
node benchmarks/accuracy/prepare-projections.mjs plan.json
node benchmarks/accuracy/score-projections.mjs plan.json rates.json sol.jsonl astra.jsonl
```

The 17 tasks retain the reading questions, arguments and chronological
TOONL projections from the paired pilot. Generation and integrity controls
are separate experiments. Every task runs against raw JSON, raw TOON,
projected JSON and projected TOON. A fixed filter selects data in the input
format. An independent query verifies the answer on all four documents
before inference. These checks never provide an answer to the model.
The second pass reverses the order. It shares each task ID with the first.

A provider adapter should send just `prompts[0]` for each row, without tools,
conversation history or the expected answer. Keep the same settings across
all arms of a model. In each pass finish all first attempts before retrying
only incorrect answers with `prompts[1]`. Retry eligibility uses the answer
key, providing a controlled recovery test rather than a deployed retry policy.

For each model, write one JSONL log. The header contains `type: "run"`,
`id`, `variant`, the plan's `meta.hash` as `plan`, its `revision` and the output
token `budget`. Each subsequent line captures the plan row's zero-based
`index`, `id`, `arm`, `pass`, the zero-based `attempt`, the hex SHA-256
`promptHash`, `raw` text, the `valid` and `correct` booleans from `grade`,
`ms`, inclusive `input` and `output` tokens, `cached`, `write` and `reasoning`
subsets, and `reportedUSD` (null when unavailable).

Supply an array of rate objects in USD per million tokens. Each object needs
`model`, `input`, `output` and `cached`, plus `write` if the provider billed
cache creation. The scorer counts cached tokens at their own rate and
includes reasoning once within the output total. Cost per correct task
includes all attempts, including failed tasks, and is null with no correct
answers. It is an API price estimate. Provider-reported spend is separate.

Latency adds the measured one-off `tq` process duration to model durations
per task. The API estimate excludes local execution. For a projection that
saves money, `breakEvenUSDPerHour` gives the local hourly rate at which the
estimated saving disappears if all elapsed projection time is billed.
The descriptive 95% interval resamples task IDs, keeping both passes
together, with 5,000 paired bootstrap draws and seed 218.

## Token efficiency

Run:

```bash
pnpm benchmark:tokens
```

The deterministic harness reads representative offline fixtures from
`benchmarks/datasets/`, organized by shape class and documented in
`benchmarks/datasets/MANIFEST.md`. It also measures this repository's corpora
from `tests/corpus/wire-efficiency/` as extension-eligibility showcase fixtures,
not as representative payload evidence.
It compares:

- minified JSON
- pretty JSON
- JSONL
- YAML
- CSV
- XML
- canonical TOON v4.1 through the public package and crate paths
- TOON with each shipped opt-in extension enabled independently
- TOON with all shipped opt-in extensions enabled
- TOONL versus JSONL where the payload is a stream of records

Metrics are bytes and `o200k_base` tokens counted with `gpt-tokenizer`.
Deterministic reports are committed under `benchmarks/results/`.

## Runtime performance

The third axis. `tokens/` measures what a payload costs to *send* and
`accuracy/` what a model *does* with it; `performance/` measures what the
shipped codec costs to *run* — wall-clock time and the bytes it moves.

Both sides measure the same four operations over the same corpora, so their
reports read side by side:

| Operation | Meaning |
| --- | --- |
| `encode` | in-memory value → TOON wire |
| `decode` | TOON wire → in-memory value |
| `json_to_toon` | JSON text → TOON wire (what `tq` does) |
| `toon_to_json` | TOON wire → JSON text |

### JS (`@reddb-io/toon`)

```bash
pnpm benchmark:performance
```

Reports median ms, MiB/s and bytes per case into
`benchmarks/results/runtime-performance-js.md`. The median (not the mean) is
reported so a single GC pause cannot define the number you compare against.

### Rust (`reddb-io-toon`)

```bash
cargo bench -p reddb-io-toon                        # measure
cargo bench -p reddb-io-toon -- --save-baseline main  # record a baseline
cargo bench -p reddb-io-toon -- --baseline main       # compare against it
```

Criterion stores baselines under `target/`, which is not committable, so
`scripts/criterion_baseline_report.mjs` renders the last run into
`benchmarks/results/runtime-performance-rust.md` — that file *is* the
committed baseline:

```bash
cargo bench -p reddb-io-toon -- --save-baseline main
node scripts/criterion_baseline_report.mjs
```

### Datasets

The representative corpus in `benchmarks/datasets/` is shared with the token
report. The performance axis adds one of its own:

| Dataset | Why it exists |
| --- | --- |
| `performance/datasets/html-heavy/` | JSON whose string values are dense markup — long runs of `"`, `\`, commas, colons and brackets in a single string. The real payload class behind the GC-thrashing encode regression fixed in #194, and the worst case for the quoting path. |

It is deterministic and regenerated with
`node scripts/generate_html_heavy_dataset.mjs`. It deliberately lives *outside*
`benchmarks/datasets/`: that corpus is a shape taxonomy chosen before measuring
token efficiency (see its `MANIFEST.md` anti-cherry-pick register), and
`html-heavy` is selected for a pathological *cost* profile, not because it
represents a payload shape worth optimizing token counts for. The token
harness reads `benchmarks/datasets/` recursively, so keeping it separate is
also what keeps the token report's taxonomy intact.

### How to read the numbers

- **Timings are machine-specific.** Compare a run against another run on the
  same machine. Never compare against a number committed from someone else's
  laptop, and never publish these as a cross-implementation claim: the Rust and
  JS harnesses measure the same operations, but a Rust-vs-JS ratio from two
  different runs is noise, not evidence.
- **A committed baseline is a starting point, not a threshold.** It exists so a
  regression is visible as a *change*, not so a number becomes a target.
- **Throughput (MiB/s) travels better than time.** It normalizes away payload
  size, so it stays meaningful when a dataset changes.
- **These benchmarks are not a gate.** CI protects against *quadratic*
  regressions with loose-bound smoke tests on both sides
  (`tests/runners/rust/toon/perf_smoke.rs`,
  `packages/toon/test/perf-smoke.test.mjs`, and the multi-megabyte case in
  `packages/toon/test/html-payload.test.mjs`). Those assert orders of
  magnitude, never milliseconds, so they cannot flake on a loaded runner.
  Detailed numbers belong here; the gate only answers "did it go quadratic?".
