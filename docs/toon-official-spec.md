# Official TOON v4.4.0 baseline

This repository implements the released
[TOON v4.4.0 specification](https://github.com/toon-format/spec/releases/tag/v4.4.0)
as its canonical document format. The upstream specification is authoritative;
this page records the exact revision, local API boundaries, and executable
evidence. It does not define another dialect or copy proposed syntax into the
released baseline.

## Pinned release and evidence

The released checkpoint is `toon-format/spec` revision `d09c3d3` and reference
implementation revision `92d7fc6`. Both are present in the `vendor/toon-spec`
and `vendor/toon` submodules. Run the public conformance paths from a checkout
with initialized submodules:

```sh
node --test packages/toon/test/conformance.test.mjs
cargo test -p reddb-io-toon --test spec_conformance
```

Both languages read all 564 cases in `vendor/toon-spec/tests/fixtures`
directly, including 404 decode and 160 encode cases. CI runs `pnpm -r test`
and `cargo test --workspace`. The upstream package suite also exercises
asynchronous decoding through the public RedDB event builder.

## API boundaries

| Surface | Canonical v4.4 | Streaming | Experimental |
| --- | --- | --- | --- |
| TypeScript | `decode`, `decodeFromLines`, `decodeStream`, `encode`, `encodeLines` | TOONL v0.2 helpers and event decoders | `decode` reviver from the pinned upstream PR head |
| Rust | `decode*`, `encode*`, `Value::parse_toon`, `Document::parse`, and canonical output methods | TOONL v0.2 readers, writers, and transforms | none |
| `tq` | `--profile canonical` for standard TOON, `--profile reddb` by default | TOONL query, conversion, check, trim and close | none |
| Editor | TOON 4.4 grammar, diagnostics and formatting with `reddbToon.profile` | TOONL v0.1/v0.2 grammar | highlights local extension forms |

Use [explicit profiles](toon-reddb-spec.md#choosing-a-profile) for interchange.
Historical RedDB input remains the default for both codecs. The profile and
strict validation are independent.

There is one codec. The pre-v4 engine and the API that reached it — the
`@reddb-io/toon/legacy` subpath and Rust's `Legacy*` types and `*_legacy`
methods — are gone.

The opt-in wire extensions are defined in
[`toon-reddb-spec.md`](toon-reddb-spec.md). TOONL is independently versioned in
[`toonl-reddb-spec.md`](toonl-reddb-spec.md). Neither is official TOON syntax.

## Official frontier status

Status was **audited on 2026-12-28** against
[the machine-readable checkpoint](../.github/upstream-watch.json). “Official”
means released specification text, not merely an open issue, a branch commit,
or a local implementation.

| State | Item | Local disposition |
| --- | --- | --- |
| **Released** | TOON v4.4.0 spec at `d09c3d3` and reference package at `92d7fc6` | Canonical baseline and conformance evidence pin. |
| **Merged** after the pin | [Positive indentation validation](https://github.com/toon-format/toon/pull/372) at `e172b0e` | RedDB already checks indentation. See the [options audit](options-parity-v4.4.0.md). |
| Open | [Map key normalization](https://github.com/toon-format/toon/pull/378) | Reject unpaired surrogates after converting each key to a string. |
| Open | [Output aliases the input](https://github.com/toon-format/toon/pull/380) | Both RedDB CLIs stage output beside its target and rename after successful conversion. Tests cover identical paths and hard links. |
| Open | [Benchmark field order](https://github.com/toon-format/toon/pull/381) | Our employee dataset uses its first record for the answer. Tests check that answer against the TOON header and every JSON and TOON row. |
| Closed without merge | [spec PR #47](https://github.com/toon-format/spec/pull/47), previously a conflicting draft, and [closed issue #48](https://github.com/toon-format/spec/issues/48) | Mixed array columns remain a local extension. |
| Released fixes | [Root BOM quoting](https://github.com/toon-format/toon/pull/343) and [sparse array holes](https://github.com/toon-format/toon/pull/335) | Keep the normalization tests. |
| Experimental implementation | [toon PR #294](https://github.com/toon-format/toon/pull/294) closed without merging | TypeScript reviver stays a local opt-in. |
| **Rejected** local direction | [broad discriminated/heterogeneous arrays](proposals/discriminated-heterogeneous-arrays.md) | Design history; do not implement as proposed. |
| **Userland-only** | TOONL, primitive-array columns, object-array columns, cyclic discriminated arrays, depth guard, and truncation reports | RedDB APIs/extensions; never label them official TOON. |

The bounded drift procedure and meanings of release, HEAD, issue, PR, draft,
and conflict movement are documented in
[`upstream-monitoring.md`](upstream-monitoring.md). The current mixed-columnar
assessment, including the distinct role of the completed v4 roadmap, is in
[`upstream-feedback.md`](upstream-feedback.md).

Both `toon` CLIs run all 564 official fixtures with `--profile canonical` in
`pnpm test:upstream-cli`. The JavaScript CLI follows §12 for consecutive
leading U+FEFF characters. Only the first is a byte-order mark. The upstream
4.4.0 CLI also removes the second, which can change the first key.

## Migration

The approved TypeScript and Rust call-site cutovers, removed behavior, and
before/after observable output are in [`migration-v4.md`](migration-v4.md).
