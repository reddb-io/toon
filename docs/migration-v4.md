# Migrating to the TOON v4.4.0 baseline

**tl;dr.** This repository rebased its baseline from the official TOON working
draft **v3.3** to the official **v4.1** specification (see
[ADR 0005](../.red/adr/0005-rebase-on-spec-v4-1-with-event-based-decoders.md)).
Two mechanisms the reddb-io flavor used to define — nested tabular headers and
keyed-map collapse — were absorbed into the official spec, so the official
syntax now governs them. Two spec features were **removed**: encoder *key
folding* and decoder *path expansion*. Strict mode was **hardened**. This
document enumerates every breaking change for downstream consumers, with the
concrete before/after decode (or encode) behavior for each.

## Upgrading from 4.1.1 to 4.4.0

The two submodules now point to `toon-format/toon` at `92d7fc6` and
`toon-format/spec` at `d09c3d3`. The original 4.1.1 corpus has 531 unchanged
outcomes and seven new rejections in tolerant mode. Supply exactly one cell
per leaf and a colon for each keyed row. Use `""` to preserve an empty cell.

1. Set the profile in the integration or batch metadata. For a field such as
   `tags[;]`, `canonical` keeps the literal key and `reddb` decodes a list.
   Quote `"tags[;]"` for a literal key across both profiles. See the
   [profile examples](toon-reddb-spec.md#choosing-a-profile).
2. Use a positive integer for `indentSize` or `--indent`. A two-space level
   uses `--indent 2`. Both CLIs reject malformed UTF-8 even with `--no-strict`.
   In tolerant mode, duplicate keys keep their first position and last value.
3. Update Rust struct literals with `profile: ToonProfile::RedDb` or
   `..Default::default()`. Use `ToonProfile::Canonical` for standard exchange.
4. Deploy readers first. Preserve original bytes and compare reads offline.
   Send each TOONL document closed by `closeTransformInterleaved` separately.
   Keep the single-header cursor distinct from a tagged log's sequence.
5. For rollback, pause new writers, restore the previous writer for compatible
   consumers and keep a 4.4 reader for previously written canonical documents.
   Check keys, types and sequence before resuming.

The remaining sections document the original pre-v4 migration.

## Who this is for

- **Library consumers** (`@reddb-io/toon`, `reddb_io_toon` crate) that decode
  or encode TOON in application code.
- **`tq` users** with scripts that depend on a particular decode result.
- **Anyone storing TOON documents** produced by a v3.3-era encoder that must
  now be read by a v4.1 decoder.

If you only ever decode canonical, spec-conformant TOON that never used dotted
keys and never relied on lenient numeric parsing, no change is required: valid
v4.1 documents are a superset-compatible evolution and the default encoder
output is now canonical **v4.1**.

## TypeScript cutover

The package root exposes the canonical `decode` and `encode` names; the
deprecated root `parse` and `serialize` aliases have been removed. Legacy
parsing remains available from an explicit subpath.

Before the cutover, a root import plus path expansion could produce a nested
object:

```js
import { parse } from '@reddb-io/toon'

parse('a.b: 1', { expandPaths: 'safe' })
// { a: { b: 1 } }
```

After the cutover, canonical decode preserves the dotted key literally:

```js
import { decode } from '@reddb-io/toon'

decode('a.b: 1')
// { 'a.b': 1 }
```

A stored document that depends on the old observable behavior has to be
converted before decoding: the pre-v4 engine and the `@reddb-io/toon/legacy`
subpath that published it are gone.

Use `decode`, `decodeFromLines`, `decodeStream`, `encode`, or
`encodeLines`. The `reviver` option is an experimental TypeScript-only frontier
pinned to upstream PR #294; it is not part of the v4.1 migration contract.

## Rust cutover

Suffix-free functions and common model methods are canonical v4.1. Use
`decode`, `decode_with_options`, `decode_reader`, `decode_iter`, `encode`, and
`encode_with_options`; `Value::parse_toon`, `Document::parse`, and canonical
output methods delegate to the same codec.

Before the cutover, path expansion was part of the ordinary parser options.
After the cutover, the same input has a literal key:

```rust
use reddb_io_toon::decode;

let value = decode("a.b: 1\n")?;
assert_eq!(value.to_json_value(), serde_json::json!({"a.b": 1}));
# Ok::<(), reddb_io_toon::DecodeError>(())
```

There is no compatibility read. `parse_legacy*`, `to_legacy_toon*`,
`LegacyParseOptions`, `LegacyEncodeOptions`, `detect_truncation_legacy*`, and
`ParseOptions::expand_paths` were removed along with the engine behind them.

The names that told the two engines apart are gone too, so nothing is suffixed
and nothing converts between two option shapes:

| Before | Now |
| --- | --- |
| `EncodeV4Options` | `EncodeOptions` |
| `encode_v4(value, options)` | `encode_with_options(value, options)` |
| `encode_v4_with_replacer(..)` | `encode_with_replacer(..)` |
| `decode_value_v4(input, &options)` | `decode_with_options(input, &options)` |
| `detect_truncation_v4(input, &options)` | `detect_truncation_with_options(input, &options)` |
| `ParseOptions` | `DecodeOptions` |
| `EncodeOptions { nested_tabular_headers, keyed_map_collapse, .. }` | no switches; both forms are canonical |

`Document::parse_with_options` and `Value::parse_with_options` now take
`&DecodeOptions`, and `to_toon_with_options` / `try_to_toon_with_options` take
the encoder's own `EncodeOptions`. Because `DecodeOptions::default()` leaves
`cyclic_discriminated_arrays` off, a caller that relied on the old
`ParseOptions::default()` reconstructing cyclic sections must now ask for it:

```rust
use reddb_io_toon::{DecodeOptions, Value};

let options = DecodeOptions {
    cyclic_discriminated_arrays: true,
    ..DecodeOptions::default()
};
let value = Value::parse_with_options("answer: 42\n", &options)?;
assert_eq!(value.to_json_value(), serde_json::json!({"answer": 42}));
# Ok::<(), reddb_io_toon::DecodeError>(())
```

## Breaking changes

### 1. Path expansion removed from the spec

**What changed.** In v3.3 the decoder exposed a spec option
`expandPaths: "safe"` (§13.4) that split dotted keys back into nested objects
*after* base parsing. v4.1 removes path expansion from the specification
entirely. Canonical decode treats a dotted key as a single literal key, and
nothing else does any more: the engine that implemented expansion, and the API
that reached it, are gone.

**Before/after decode** of `a.b.c: 1`:

```text
# v3.3, decoder configured with expandPaths: "safe"
a.b.c: 1   ->   { "a": { "b": { "c": 1 } } }

# v4.1 default decode (strict: true, no expansion)
a.b.c: 1   ->   { "a.b.c": 1 }
```

The default decode result was already literal in v3.3 (path expansion defaulted
off there too), so nothing changes for callers who never set the option. The
break is for callers who **opted into** expansion, and for anyone decoding
documents that a v3.3 encoder produced with *key folding* on (see below): those
dotted keys are now read literally.

**Migration.** Stop passing `expandPaths`. If you need nesting from dotted
keys, expand them in your own application code after decoding.

### 2. Key folding removed from the spec

**What changed.** In v3.3 the encoder exposed `keyFolding: "safe"` (with a
`flattenDepth` bound) that collapsed chains of single-key objects into dotted
paths. v4.1 removes key folding. The v4.1 encoder never folds — the option is
ignored on the canonical encode path — so a chain of single-key objects always
serializes as an indented block.

**Before/after encode** of `{ "a": { "b": { "c": 1 } } }`:

```text
# v3.3 with keyFolding: "safe"
a.b.c: 1

# v4.1 (folding removed; the option no longer changes output)
a:
  b:
    c: 1
```

Default encoder output never folded, so callers who never set `keyFolding` see
no change. The break is for callers who **opted into** folded output: their
documents are now larger (indented blocks) but semantically identical, and they
round-trip losslessly against a v4.1 decoder without any expansion step.

### 3. Strict mode hardened

Strict mode (`strict: true`, the default on both surfaces) enforces the v4.1
authoritative error checklist fail-fast. Documents a lenient v3.3 reader may
have accepted now raise a positioned `ToonDecodeError` / `DecodeError` under the
default, and the numeric grammar is tightened so several token shapes that a
looser reader treated as numbers now decode as **strings**.

**3a. Numeric grammar.** Only JSON-style numbers are recognized as numbers.
Leading-zero integers, a leading `+`, bare fractional forms, and the
non-finite words fall outside the grammar and decode as strings:

```text
# v4.1 decode (verified)
n: 007        ->   { "n": "007" }     # not the number 7
n: +5         ->   { "n": "+5" }      # not the number 5
n: .5         ->   { "n": ".5" }      # not the number 0.5
n: Infinity   ->   { "n": "Infinity" }
n: NaN        ->   { "n": "NaN" }
```

A v3.3 reader with a looser numeric grammar may have decoded some of these as
numbers. **Migration:** if you relied on any of these token shapes being
numbers, normalize them at the producer, or coerce after decoding.

**3b. Structural checks are hard errors.** Array count/width mismatches,
duplicate sibling keys, tab-as-indentation, and the indentation-multiple
invariant are strict errors rather than best-effort recoveries:

```text
# declared 3 elements, supplied 2
items[3]: a,b            ->   decode error "expected 3 inline-form values, but got 2"

# duplicate sibling key
a: 1
a: 2                     ->   decode error "duplicate object key"   (strict)
                         ->   { "a": 2 }  (last-write-wins, strict: false)

# tab used for indentation
a:
<TAB>b: 1                ->   decode error "tab used as indentation"
```

**Migration.** Fix the source documents, or pass `{ strict: false }` (JS) /
`strict: false` (Rust) to opt into the lenient recovery behavior
(last-write-wins on duplicates, tolerant indentation). Non-strict decode is an
upstream v4.4.0 option, not a second engine.

## Absorbed mechanisms (design history, not a break)

Two mechanisms the reddb flavor previously defined were adopted by the official
spec at v4.1; the official syntax and semantics now govern them, and the
former reddb proposal documents are retained only as design history:

| Mechanism | Upstream RFC | Was | Now |
| --- | --- | --- | --- |
| Nested tabular headers | [spec#46](https://github.com/toon-format/spec/issues/46) | reddb Extension 1 | Official v4.1 (nested field groups) |
| Keyed-map collapse | [spec#57](https://github.com/toon-format/spec/issues/57) | reddb Extension 2 | Official v4.1 (keyed tabular form) |

The wire output is unchanged where it overlaps; these move from
"reddb extension" to "official spec feature." See
[`docs/proposals/nested-tabular-headers.md`](proposals/nested-tabular-headers.md)
and [`docs/proposals/keyed-map-collapse.md`](proposals/keyed-map-collapse.md).

## Surviving opt-in extensions (unchanged behavior)

The remaining reddb-io extensions were **re-expressed on the v4.1 base** and
remain encode opt-ins with lossless fallback. Primitive-array and object-array
wires decode by default and fail closed when extension handling is disabled;
cyclic reconstruction is opt-in and otherwise has a literal v4.1 reading. No
migration is required for these; only their baseline moved from v3.3 to v4.1:

- Primitive-array columns (`primitiveArrayColumns`) — local opt-in extension;
  there is no dedicated upstream RFC.
- Delimiter choice (`delimiter`) — official v4.1 configuration with local
  defaults and guidance, not userland grammar; there is no dedicated upstream
  RFC for the guidance.
- Object-array columns / child tables (`objectArrayColumns`).
- Cyclic discriminated arrays (`cyclicDiscriminatedArrays`).
- Depth guard (`maxDepth`) and the `detectTruncation` completeness report.
- TOONL streaming (`docs/toonl-reddb-spec.md`), whose close-transform now
  targets canonical TOON v4.1 documents.

See [`docs/toon-reddb-spec.md`](toon-reddb-spec.md) for the normative
definition of the surviving extensions.
