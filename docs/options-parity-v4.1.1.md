# Encode/decode options parity at upstream v4.1.1

This audit compares the released upstream JavaScript package and CLI with
`@reddb-io/toon`, the `reddb-io-toon` Rust crate, and their dedicated `toon`
binaries. `tq` remains a separate jq-compatible query interface and appears
below only where it consumes the same codec options. The immutable
implementation pin is `toon-format/toon` revision
`a9e6d97eca931379824f3b6a1ba8fbfbda7d3c53`; the accompanying specification pin
is `toon-format/spec` revision
`62f16b369408180f1faf1cba7da1b46d1f336f12`.

## Scope and method

The complete package inventory comes from the pinned upstream
[`EncodeOptions` and `DecodeOptions`](../vendor/toon/packages/toon/src/types.ts#L52-L101).
The complete CLI inventory comes from the pinned upstream
[`Options` table](../vendor/toon/packages/cli/README.md#options) and its
[`args` declaration](../vendor/toon/packages/cli/src/index.ts#L16-L58). There
are seven library entries and eight CLI entries. General help/version behavior
and the positional input are not encode/decode options.

Evidence is source-level where an API shape differs by language and executable
where the repositories share a behavior contract. In particular, the pinned
upstream resolver is in
[`packages/toon/src/index.ts`](../vendor/toon/packages/toon/src/index.ts#L201-L219),
the local TypeScript resolvers are in
[`encode/serialize.ts`](../packages/toon/src/encode/serialize.ts#L10-L58) and
[`decode/stream.ts`](../packages/toon/src/decode/stream.ts#L21-L36), the Rust
option types are in
[`encode.rs`](../crates/toon/src/lib_parts/encode.rs#L29-L53) and
[`stream.rs`](../crates/toon/src/lib_parts/stream.rs#L27-L48), and the two
`toon` front-ends map the upstream CLI in
[`run.ts`](../packages/toon/src/cli/run.ts) and
[`mod.rs`](../crates/toon/src/cli/mod.rs).

Classifications mean:

- **identical**: the local surfaces relevant to that option preserve upstream
  behavior over the upstream-documented input domain. An idiomatic Rust name
  or a local accepted-input superset does not change that behavior.
- **fixed-here**: a focused follow-up found and repaired the mismatch recorded
  by this audit.
- **ledgered divergence**: an actionable mismatch remains and is linked to a
  follow-up. The completed audit has no entries in this class.

## Library options: complete inventory

| Inventory ID | Pinned upstream behavior | `@reddb-io/toon` | Rust crate | `tq` | Classification and evidence |
| --- | --- | --- | --- | --- | --- |
| `encode.indentSize` | Optional number, default `2`. The pinned resolver passes the number through. | Positive integer, default `2`. Invalid values throw `RangeError` before normalization. | `indent_size` defaults to `2`. Zero returns `EncodeError` before invoking the replacer. | `--indent` takes a positive decimal integer when writing TOON. | **fixed-here** — protect nested data from being flattened by a zero-width level. |
| `encode.indent` | Deprecated alias for `indentSize`, which takes precedence. | Same precedence. Validate the selected value, including zero. | Rust callers use `indent_size`. | `--indent` is the sole spelling. | **fixed-here** — regression tests cover precedence in both directions. |
| `encode.delimiter` | `','`, `'\t'`, or `'|'`; default comma; invalid values throw. It changes headers, rows, inline arrays, and quoting. | Same value set, default, validation, and wire effect. | `delimiter: char` accepts exactly the same three values and returns `EncodeError` otherwise. | `--delimiter` accepts the three literal values plus `comma`, `tab`, and `pipe` names. | **identical** — local accepted-input supersets produce the same bytes for every upstream value; package tests cover comma, tab, pipe, quoting, and invalid values. |
| `encode.replacer` | Optional `(key, value, path)` transform after normalization; `undefined` omits descendants, compacts arrays, and cannot omit the root. | Same callback order, path shape, normalization order, omission behavior, and root rule. | `encode_with_replacer` exposes the same behavior separately because a borrowed closure does not fit the copyable options struct. | Not applicable: the pinned upstream CLI does not expose a replacer either. | **identical** — local TypeScript tests mirror upstream replacer cases; Rust uses an idiomatic function boundary without changing semantics. |
| `decode.indentSize` | Optional number, default `2`, defining spaces per level. | Same default. Require a positive integer before consuming lines, including empty documents. | `DecodeOptions.indent` defaults to `2`. Zero fails before the first read or event. | `--indent` must be positive when reading TOON. | **fixed-here** — applies in both strict and tolerant modes. |
| `decode.indent` | Deprecated alias for `indentSize`, which takes precedence. | Same precedence and positive integer validation. | `indent` is the native field. | `--indent` is the sole spelling. | **fixed-here** — the same validation applies to both option names. |
| `decode.strict` | Defaults to `true`. The 4.1.1 reader can discard a keyed row without a separator when set to `false`. | Same default. Both modes validate tabular row widths and keyed separators. | The event and tree decoders apply the same rules. | `--strict` and `--no-strict` map directly to Rust. | **fixed-here** — uses the 4.4 row rules described below. |

The Rust replacer is public as
[`encode_with_replacer`](../crates/toon/src/lib_parts/encode.rs#L78-L84).
Local TypeScript evidence is concentrated in
[`encoder.test.mjs`](../packages/toon/test/encoder.test.mjs) and strict/indent
evidence in [`toon.test.mjs`](../packages/toon/test/toon.test.mjs). Cross-language
strict behavior is also exercised by the fixtures under
[`tests/corpus/events`](../tests/corpus/events/README.md).

## Upstream CLI options: complete inventory

The local `toon` binary is the upstream-compatible JSON/TOON converter. It is
published by both `@reddb-io/toon` and `reddb-io-toon`; the TypeScript and Rust
front-ends share the same golden corpus, and the vendored upstream CLI suite is
replayed against both. `tq` deliberately keeps its jq-style query and
multi-format contract instead of overloading those flags.

| Inventory ID | Pinned upstream behavior | Local `toon` disposition | Classification and evidence |
| --- | --- | --- | --- |
| `cli.output` | `-o, --output <file>` writes conversion output to a path; omission means stdout. | Same path-writing and stdout behavior in both `toon` front-ends. | **fixed-here** — [#360](https://github.com/reddb-io/toon/issues/360) and [#361](https://github.com/reddb-io/toon/issues/361) add the dedicated TypeScript and Rust bins; [#362](https://github.com/reddb-io/toon/issues/362) replays the upstream CLI suite against both. |
| `cli.encode` | `-e, --encode` forces JSON-to-TOON mode instead of auto-detection. | Same explicit encode override and extension-based auto-detection. | **fixed-here** — the two bins added by [#360](https://github.com/reddb-io/toon/issues/360) and [#361](https://github.com/reddb-io/toon/issues/361) share this argument contract, with upstream-suite coverage from [#362](https://github.com/reddb-io/toon/issues/362). |
| `cli.decode` | `-d, --decode` forces TOON-to-JSON mode instead of auto-detection. | Same explicit decode override and extension-based auto-detection. | **fixed-here** — the two bins added by [#360](https://github.com/reddb-io/toon/issues/360) and [#361](https://github.com/reddb-io/toon/issues/361) share this argument contract, with upstream-suite coverage from [#362](https://github.com/reddb-io/toon/issues/362). |
| `cli.delimiter` | `--delimiter` accepts literal comma, tab, or pipe and affects TOON encode only. | Accepts all three literals plus readable names; affects TOON output only. | **identical** — every upstream invocation has the same wire result; the extra spellings are a compatible superset. |
| `cli.indent` | `--indent <number>` defaults to `2`. The pinned release uses `parseInt` and allows zero. | The two `toon` binaries require a positive decimal integer for encoding, decoding and checking. Empty values retain the default. | **fixed-here** — reject zero, fractions and trailing text before opening files. |
| `cli.stats` | `--stats` reports estimated JSON and TOON token counts and savings in encode mode. | `--stats` reports tokenx 1.3.0-compatible estimates to stderr for JSON-to-TOON stdin and file conversions without changing stdout. | **fixed-here** — [#309](https://github.com/reddb-io/toon/issues/309) adds the flag, versioned estimator, and public CLI regression coverage. |
| `cli.no-strict` | `--no-strict` relaxes validation. `--strict` restores the default. | Both binaries keep declared row counts advisory while checking every row. | **fixed-here** — both reject missing separators and incomplete or overlong rows. |
| `cli.verbose` | `--verbose` adds stack traces and cause chains to conversion errors. | The TypeScript bin adds the cause chain and JavaScript stack; the Rust bin adds its cause chain because Rust has no equivalent JavaScript stack. | **fixed-here** — [#360](https://github.com/reddb-io/toon/issues/360) and [#361](https://github.com/reddb-io/toon/issues/361) implement the language-appropriate verbose boundary, and [#362](https://github.com/reddb-io/toon/issues/362) pins the upstream-facing behavior. |

The local CLI mapping is executable in
[`run.ts`](../packages/toon/src/cli/run.ts) and
[`mod.rs`](../crates/toon/src/cli/mod.rs). Their shared contract lives in
[`tests/golden/toon-cli`](../tests/golden/toon-cli/README.md), and the full
vendored compatibility ratchet is under
[`scripts/upstream-cli-suite`](../scripts/upstream-cli-suite/skip-ledger.json). The upstream
`--stats` calculation is visible in
[`conversion.ts`](../vendor/toon/packages/cli/src/conversion.ts#L29-L58), while
the pinned CLI uses a separate UTF-8 reader. RedDB follows the later
[duplicate-key fix](https://github.com/toon-format/toon/pull/353) and
[4.4 recovery rules](https://github.com/toon-format/spec/blob/v4.4.0/SPEC.md#144-non-strict-recoveries)
for these two cases. The last value keeps the first key's position in
tolerant JSON output. Both modes reject ill-formed UTF-8, including
JSON input and validation with `--check`.

## Non-strict rows

The 4.4 reader requires one cell per leaf field and a separator outside
quotes for each keyed entry. Empty cells can be written as `""`. A missing
separator used to drop the entire entry in tolerant mode. Recover that row
from the original document before converting the file again.

## Header recognition and migration

Under [4.4 §5.2](https://github.com/toon-format/spec/blob/v4.4.0/SPEC.md#52-line-classification),
the first unquoted `[` preceding the first unquoted `:` commits the line to
the header grammar. Both modes reject malformed headers. To preserve the
old literal key in `foo[2]extra: a,b`, write `"foo[2]extra": a,b`. Confirm
the intended meaning before converting an old file.

Use one delimiter throughout a header, including nested groups. The reader
still accepts the older RedDB spelling `items[1|]{id,tags[;]}:` for extended
columns. Quoted punctuation and delimiters inside a list marker are data.

While the submodules remain at 4.1.1, the conformance, `tq` and upstream
package runners use [seven versioned expectations](../tests/corpus/spec-transitions.json).
One keyed row and six malformed headers now require an error. Two cases
also have identical inputs and options in the 4.4 fixtures. The remaining
five use the 4.1.1 inputs with the rejection verified against the 4.4.0
reference decoder. The runners verify each pinned case and preserve its
input and options. Set `TOON_SPEC_BASELINE=4.1.1` to replay the original
assertions. Remove the transitions and loaders when both pins move to 4.4.

### Literal tokens and the differential test

The 4.4 decoder treats quotes inside a bare token as literal content. They
protect delimiters until the next unescaped quote or the line boundary.
Removing the opening quote of a quoted key can therefore produce a valid
scalar. The differential test compares mutated inputs with the exact
`@toon-format/toon@4.4.0` development dependency. The vendored 4.1.1
encoder and its own round-trip decoder remain paired. Set
`TOON_SPEC_BASELINE=4.1.1` to reproduce the old mutation comparison.
Once both submodules move to 4.4, use the vendored decoder for mutations
again and remove the temporary development dependency.

### Nested scope depth

Under 4.4 §§5.2 and 14.4, a hyphen has list semantics only at the list's
item depth. In tolerant mode the first content line of a nested scope can
set a deeper sibling depth. The enclosing field or header still determines
where the scope ends. Lines between these depths are errors. The decoder
checks `maxDepth` against the original indentation of each content line and
preserves source positions when it skips lines made of spaces and tabs.
Strict mode continues to reject indentation tabs and depth jumps.

### Counts beyond the native integer range

TOON 4.4 §§6, 14.1 and 14.4 leave decimal header counts unbounded.
The Rust decoder shared by `toon` and `tq` validates every digit and tracks
unrepresentable counts separately from an exact `usize::MAX`. Tolerant
decoding reads the actual items. Strict decoding reports a count mismatch.
An explicit `max_array_length` takes precedence in either mode.
The Rust event length saturates at `usize::MAX`, while the TypeScript event
uses a JavaScript number. Compare decoded values for such inputs.

## Names investigated but absent at the pin

The issue brief named several historical or structural candidates to prevent
an assumption-driven inventory. None adds an option row at v4.1.1:

- **Length markers** are derived from the input and always emitted in array
  headers. Neither pinned options interface nor the CLI offers a toggle.
- **`keyFolding` and `flattenDepth`** are absent from upstream v4.1.1. Canonical
  encoders always preserve nesting; local canonical encoders do the same.
- **`expandPaths`** is absent from upstream v4.1.1. Canonical decoders preserve
  dotted keys literally, and that is now the only behavior: the local
  compatibility-only option went with the pre-v4 engine, as documented in the
  [v4.1 migration guide](migration-v4.md#1-path-expansion-removed-from-the-spec).

Conversely, local `maxDepth`, `reviver`, wire-extension flags, and TOONL flags
are not upstream v4.1.1 options and therefore are outside this parity
denominator. Their authority and status are recorded in the
[official baseline](toon-official-spec.md) and
[RedDB extension specification](toon-reddb-spec.md).

## Results and follow-ups

Of the 15 pinned entries, 3 are identical, 12 are fixed-here, and 0 are ledgered divergences.
No actionable gap remains open.

Issue [#308](https://github.com/reddb-io/toon/issues/308) originally tracked
indentation against the 4.1.1 pin. The current behavior incorporates the
later [upstream fix #372](https://github.com/toon-format/toon/pull/372).
Use `tq -c -o json` for compact JSON when reading TOON. A JSON-only command
can still use `--indent 0`. The
[#309](https://github.com/reddb-io/toon/issues/309) `cli.stats` fix includes
stdin/file coverage, a stable tokenx 1.3.0 estimator declaration, byte-for-byte
stdout assertions, and exact statistics diagnostics. Issues
[#360](https://github.com/reddb-io/toon/issues/360) and
[#361](https://github.com/reddb-io/toon/issues/361) added the TypeScript and
Rust `toon` binaries, and [#362](https://github.com/reddb-io/toon/issues/362)
made the pinned upstream CLI suite a two-front-end ratchet. The documentation
contract test prevents an option, classification total, or issue reference
from silently disappearing from the inventory.
