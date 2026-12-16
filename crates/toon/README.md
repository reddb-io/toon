# reddb-io-toon

> **Attribution:** This is RedDB's Rust implementation of TOON - not the original project. The TOON format was created by Johann Schopplich; see the [official repo](https://github.com/toon-format/toon), [toon-format/spec](https://github.com/toon-format/spec), and [toonformat.dev](https://toonformat.dev) for the format spec and original project.

Rust parser, serializer, document model, encode extensions, and TOONL v0.2 stream utilities for TOON v4.1.

Set `profile: ToonProfile::Canonical` in `DecodeOptions` and `EncodeOptions`
for standard TOON. `ToonProfile::RedDb` preserves historical reading by
default. Existing struct literals can use `..Default::default()` to supply
the new field. See [Choosing a profile](../../docs/toon-reddb-spec.md#choosing-a-profile).

```toml
[dependencies]
reddb-io-toon = "0.20.0"
```

## Public Model

`Value` is the root enum: `Object(Document)`, `Array(Array)`, `String`, `Number`, `Bool`, and `Null`. `Document` is an ordered object model with parsed fields. `Array` holds `List(Vec<Value>)`.

```rust
use reddb_io_toon::{decode, decode_iter, decode_reader, encode, Array, Value};
use std::io::Cursor;

let input = "users[1]{id,name}:\n  1,Ada\n";
let value = decode(input)?;
let document = value.as_object().expect("object root");
let users = document.get("users").and_then(Value::as_array).expect("users array");

assert!(matches!(users, Array::List(_)));
assert_eq!(encode(&value)?, "users[1]{id,name}:\n  1,Ada");
assert_eq!(decode_reader(Cursor::new(input.as_bytes()))?, value);
assert!(decode_iter(input).all(|event| event.is_ok()));
# Ok::<(), Box<dyn std::error::Error>>(())
```

Main entry points:

- `decode(input)` and `decode_with_options(input, options)` parse any v4.1 root value.
- `decode_reader(reader)` and `decode_reader_with_options(reader, options)` accept `BufRead` input.
- `decode_iter(input)` and `decode_event_reader(reader, options)` lazily yield positioned events.
- `encode(value)` and `encode_with_options(value, options)` emit canonical v4.1.
- `DecodeOptions`, `EncodeOptions`, `DecodeError`, and `EncodeError` are the option and error surfaces.
- `Value::parse_toon`, `Document::parse`, and the common canonical-output methods delegate to those v4.1 entry points.
- `Document::parse(input)` and `Document::parse_with_options(input, &options)` require an object root.
- `Value::from_json_str(input)` and `Value::from_json_value(value)` convert JSON into the same model.
- `to_canonical_toon()` emits canonical v4.1.
- `to_toon_with_options(options)` emits canonical v4.1 plus any requested extensions.
- `try_to_canonical_toon()` and `try_to_toon_with_options(options)` return `EncodeError`.
- `to_json_value()` and `to_json_string(compact)` convert back to `serde_json`.

## Typed serde API

With the default `serde` feature, `to_string` and `from_str` (plus their
`_with_options` variants) convert any `Serialize` / `DeserializeOwned` type.
Both directions go through the JSON data model, so serde attributes such as
`rename` and `skip_serializing_if` shape the TOON document exactly as they shape
JSON. `SerdeError` tells a malformed document (`Decode`), an unencodable value
(`Encode`) and a type mismatch (`Data`) apart.

```rust
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct User {
    id: u32,
    name: String,
}

let users = vec![User { id: 1, name: "Ada".into() }, User { id: 2, name: "Linus".into() }];
let toon = reddb_io_toon::to_string(&users)?;
assert_eq!(toon, "[2]{id,name}:\n  1,Ada\n  2,Linus");

let back: Vec<User> = reddb_io_toon::from_str(&toon)?;
assert_eq!(back, users);
# Ok::<(), reddb_io_toon::SerdeError>(())
```

Build with `default-features = false` to drop the `serde` dependency.

## Parse Options

Strict mode is on by default and enforces the hardened v4.1 error checklist.

```rust
use reddb_io_toon::{decode, decode_with_options, DecodeOptions};

let input = "a: 1\na: 2\n";
assert!(decode(input).is_err());

let recovered = decode_with_options(
    input,
    &DecodeOptions {
        strict: false,
        ..DecodeOptions::default()
    },
)?;
assert_eq!(recovered.to_json_string(true)?, r#"{"a":2}"#);
# Ok::<(), Box<dyn std::error::Error>>(())
```

`max_depth` protects decoders and fallible encoders from untrusted nesting. `0` disables the guard for trusted input.

```rust
use reddb_io_toon::{decode_with_options, DecodeOptions};

let error = decode_with_options(
    "a:\n  b:\n    c: 1\n",
    &DecodeOptions {
        max_depth: 1,
        ..DecodeOptions::default()
    },
)
.expect_err("depth guard rejects the third level");

assert_eq!(error.line(), 3);
assert!(error.to_string().contains("maxDepth 1"));
# Ok::<(), Box<dyn std::error::Error>>(())
```

`max_input_bytes`, `max_array_length` and `max_keys` bound untrusted input,
such as model output: total bytes, the length an array header declares, and the
keys of one object or tabular field list. `0`, the default, means unlimited.
`decode_reader_with_options` stops reading one byte past `max_input_bytes`.

TOON 4.4 allows a header count with more digits than fit in `usize`.
With `strict: false`, `a[99999999999999999999]: 1` decodes to `{"a":[1]}`.
Strict decoding reports `ErrorKind::LengthMismatch`. Any nonzero
`max_array_length` rejects an out-of-range count as `ErrorKind::InputLimit`
in either mode. Leading zeros, signs and non-digits still fail syntax checks.

`ToonEvent::StartArray.length` stays a `usize` and saturates at `usize::MAX`.
Count the items through `EndArray` to obtain the actual length. Never reserve
storage based on the hint. A strict truncation report leaves `declared` as
`None` for an unrepresentable count and retains `actual` and the source line.

Every `DecodeError` reports `line()`, a stable `kind()` shared with the
TypeScript decoder's `kind` (`ErrorKind::Syntax`, `Indentation`,
`LengthMismatch`, `DuplicateKey`, `DepthLimit`, `InputLimit`, `Io`), the
configured `limit()` a limit error tripped, and a 1-based `column()` for
indentation errors. Branch on `kind()` rather than on message wording.

```rust
use reddb_io_toon::{decode, decode_with_options, DecodeOptions, ErrorKind};

let limited = DecodeOptions {
    max_array_length: 1000,
    ..DecodeOptions::default()
};
let error = decode_with_options("items[4294967296]: 1", &limited).expect_err("declared length");
assert_eq!(error.kind(), ErrorKind::InputLimit);
assert_eq!(error.to_string(), "line 1: array length exceeds maxArrayLength (1000)");

let indentation = decode("a:\n   b: 1").expect_err("three spaces");
assert_eq!((indentation.kind(), indentation.column()), (ErrorKind::Indentation, Some(4)));
# Ok::<(), Box<dyn std::error::Error>>(())
```

Numbers keep every digit. Integers are stored verbatim, and a decimal with
more precision than an `f64` is canonicalized in exact decimal arithmetic.
That holds on every path that sees the text: TOON → `Value` → TOON, `toon -d`
(TOON → JSON), and `Value::from_json_str` / `toon -e` (JSON → TOON). A JSON
document holding a number with 16 or more mantissa digits goes through a
lossless reader instead of `serde_json`'s f64. Only the paths that pass through
a `serde_json::Value`, namely `from_json_value` and `to_json_value`, are
limited to what an `f64`, `i64` or `u64` holds. The TypeScript package rounds
to a JavaScript number on every path.
Non-integral numbers are written with shortest round-trip digits in the
reference encoder's `Number#toString` layout: plain inside `[1e-6, 1e21)`,
exponent form outside it (`5e-324`, `1e+21`), so both engines emit the same
bytes.

## Encode options

`EncodeOptions::default()` preserves canonical TOON v4.1. The common value
methods accept the same `EncodeOptions` and delegate to the same encoder — there
is no second option shape to convert from. Extension fallbacks are lossless.

## Canonical nested and keyed tables

Nested field groups and keyed tabular form are released v4.1 features, not
RedDB extensions. Eligible values use them automatically on the canonical
path. The `nested_tabular_headers` and `keyed_map_collapse` fields are
deprecated no-ops; they cannot disable or enable official syntax.

```rust
use reddb_io_toon::Value;

let orders = Value::from_json_str(
    r#"{"orders":[{"id":1,"customer":{"name":"Ada","country":"UK"},"total":10.5},{"id":2,"customer":{"name":"Bob","country":"US"},"total":20}]}"#,
)?;
assert_eq!(
    orders.to_canonical_toon(),
    "orders[2]{id,customer{name,country},total}:\n  1,Ada,UK,10.5\n  2,Bob,US,20\n"
);

let people = Value::from_json_str(
    r#"{"people":{"joe":{"first":"Joe","last":"Schmoe"},"mary":{"first":"Mary","last":"Jane"}}}"#,
)?;
assert_eq!(
    people.to_canonical_toon(),
    "people[2:]{first,last}:\n  joe: Joe,Schmoe\n  mary: Mary,Jane\n"
);
# Ok::<(), Box<dyn std::error::Error>>(())
```

Ineligible shapes fall back losslessly to the corresponding canonical list or
object form. The design-history proposals record how the repository reached
[nested field groups](../../docs/proposals/nested-tabular-headers.md) and
[keyed tabular form](../../docs/proposals/keyed-map-collapse.md); the upstream
v4.1 specification now governs both.

## `primitive_array_columns`

Use primitive list columns inside otherwise tabular object arrays. Eligibility requires the column values to be arrays of primitive scalar values; `null`, objects, nested arrays, and mixed column shapes fall back losslessly. Spec: [Primitive-array columns](../../docs/proposals/primitive-array-columns.md).

```rust
use reddb_io_toon::{EncodeOptions, Value};

let value = Value::from_json_str(
    r#"{"items":[{"id":1,"tags":["hot","fragile"],"note":"a,b"},{"id":2,"tags":["semi;quoted"],"note":"plain"}]}"#,
)?;

assert_eq!(
    value.to_canonical_toon(),
    "items[2]:\n  - id: 1\n    tags[2]: hot,fragile\n    note: \"a,b\"\n  - id: 2\n    tags[1]: semi;quoted\n    note: plain\n"
);

let on = value.to_toon_with_options(EncodeOptions {
    primitive_array_columns: true,
    ..EncodeOptions::default()
});
assert_eq!(
    on,
    "items[2]{id,tags[;],note}:\n  1,hot;fragile,\"a,b\"\n  2,\"semi;quoted\",plain\n"
);
assert_eq!(Value::parse_toon(&on)?.to_json_value(), value.to_json_value());

let ineligible = Value::from_json_str(
    r#"{"items":[{"id":1,"tags":null},{"id":2,"tags":["ok"]}]}"#,
)?;
assert_eq!(
    ineligible.to_toon_with_options(EncodeOptions {
        primitive_array_columns: true,
        ..EncodeOptions::default()
    }),
    ineligible.to_canonical_toon()
);
# Ok::<(), Box<dyn std::error::Error>>(())
```

## `object_array_columns`

Use child tables for array-valued object columns. Eligibility requires array-valued columns whose rows can be represented as child tables or fixed primitive matrices; mixed scalar/object columns fall back losslessly. Spec: [Child tables and matrix](../../docs/proposals/child-tables-and-matrix.md).

```rust
use reddb_io_toon::{EncodeOptions, Value};

let value = Value::from_json_str(
    r#"{"orders":[{"id":1,"items":[{"sku":"a","qty":2},{"sku":"b","qty":1}]},{"id":2,"items":[]}]}"#,
)?;

assert_eq!(
    value.to_canonical_toon(),
    "orders[2]:\n  - id: 1\n    items[2]{sku,qty}:\n      a,2\n      b,1\n  - id: 2\n    items: []\n"
);

let on = value.to_toon_with_options(EncodeOptions {
    object_array_columns: true,
    ..EncodeOptions::default()
});
assert_eq!(on, "orders[2]{id,items{sku,qty}}:\n  1,2\n    a,2\n    b,1\n  2,0\n");
assert_eq!(Value::parse_toon(&on)?.to_json_value(), value.to_json_value());

let ineligible = Value::from_json_str(
    r#"{"orders":[{"id":1,"items":[{"sku":"a"}]},{"id":2,"items":[1]}]}"#,
)?;
assert_eq!(
    ineligible.to_toon_with_options(EncodeOptions {
        object_array_columns: true,
        ..EncodeOptions::default()
    }),
    ineligible.to_canonical_toon()
);
# Ok::<(), Box<dyn std::error::Error>>(())
```

## `cyclic_discriminated_arrays`

Use the specialized cyclic wire for eligible top-level event arrays. Eligibility requires a strongly repeated discriminator cycle, object rows, enough repeats to beat canonical output, and header-token-safe common fields. Boundary cases fall back losslessly. Spec: [Cyclic discriminated arrays](../../docs/proposals/cyclic-discriminated-arrays.md).

```rust
use reddb_io_toon::{EncodeOptions, Value};

let value = Value::from_json_str(
    r#"{"events":[{"type":"login","tenant":"acme","seq":1,"actor":"u1","ok":true},{"type":"purchase","tenant":"acme","seq":2,"actor":"u1","amount":12.5,"currency":"USD"},{"type":"logout","tenant":"acme","seq":3,"actor":"u1","durationMs":1200},{"type":"login","tenant":"acme","seq":4,"actor":"u2","ok":true},{"type":"purchase","tenant":"acme","seq":5,"actor":"u2","amount":4,"currency":"EUR"},{"type":"logout","tenant":"acme","seq":6,"actor":"u2","durationMs":900},{"type":"login","tenant":"acme","seq":7,"actor":"u3","ok":false},{"type":"purchase","tenant":"acme","seq":8,"actor":"u3","amount":99.95,"currency":"USD"},{"type":"logout","tenant":"acme","seq":9,"actor":"u3","durationMs":1800},{"type":"login","tenant":"acme","seq":10,"actor":"u4","ok":true},{"type":"purchase","tenant":"acme","seq":11,"actor":"u4","amount":1.25,"currency":"BRL"},{"type":"logout","tenant":"acme","seq":12,"actor":"u4","durationMs":600}]}"#,
)?;

let off = value.to_canonical_toon();
let on = value.to_toon_with_options(EncodeOptions {
    cyclic_discriminated_arrays: true,
    ..EncodeOptions::default()
});

assert_ne!(on, off);
assert!(on.starts_with("events:\n  order: cycle(login,purchase,logout)*4\n"));
assert!(on.contains("  common[12|]{tenant|seq|actor}:\n"));
assert!(on.contains("  purchase[4|]{amount|currency}:\n"));
assert_eq!(Value::parse_toon(&on)?.to_json_value(), value.to_json_value());

let ineligible = Value::from_json_str(
    r#"{"events":[{"type":"login","seq":1},{"type":"purchase","seq":2},{"type":"login","seq":3},{"type":"purchase","seq":4}]}"#,
)?;
assert_eq!(
    ineligible.to_toon_with_options(EncodeOptions {
        cyclic_discriminated_arrays: true,
        ..EncodeOptions::default()
    }),
    ineligible.to_canonical_toon()
);
# Ok::<(), Box<dyn std::error::Error>>(())
```

The expected opt-in output begins:

```text
events:
  order: cycle(login,purchase,logout)*4
  discriminator: type
  rows: 12
  common[12|]{tenant|seq|actor}:
    acme|1|u1
    acme|2|u1
    acme|3|u1
  login[4|]{ok}:
    true
```

## `delimiter`

Select comma, pipe, or tab for array and tabular rows. Spec: [Delimiter choice](../../docs/proposals/delimiter-choice.md).

```rust
use reddb_io_toon::{EncodeOptions, Value};

let value = Value::from_json_str(r#"{"rows":[{"id":1,"name":"Ada"}]}"#)?;

assert_eq!(value.to_canonical_toon(), "rows[1]{id,name}:\n  1,Ada\n");

let pipe = value.to_toon_with_options(EncodeOptions {
    delimiter: '|',
    ..EncodeOptions::default()
});
assert_eq!(pipe, "rows[1|]{id|name}:\n  1|Ada\n");
assert_eq!(Value::parse_toon(&pipe)?.to_json_value(), value.to_json_value());
# Ok::<(), Box<dyn std::error::Error>>(())
```

Use `try_to_toon_with_options` when the delimiter may come from user input; invalid delimiters return `EncodeError`.

## detect_truncation

`detect_truncation(input)` checks TOON with default decode options. `detect_truncation_with_options(input, &options)` checks TOON with explicit `DecodeOptions`. The report model is specified in [detectTruncation](../../docs/proposals/detect-truncation.md).

```rust
use reddb_io_toon::detect_truncation;

let report = detect_truncation("items[2]:\n  - one\n");
assert!(!report.complete);
assert_eq!(report.to_json_value()["kind"], "array_length_mismatch");
assert_eq!(report.to_json_value()["declared"], 2);
assert_eq!(report.to_json_value()["actual"], 1);
```

## TOONL

TOONL v0.2 is the append-only stream profile: a header opens a segment, rows append one per line, and trailers close segments when available. v0.2 covers resumable cursors, header-preserving trim, tagged multiplexing, close transforms, and append-safe retry patterns.

```rust
use reddb_io_toon::{detect_toonl_truncation, encode_toonl_values, ToonlReader, Value};
use std::io::Cursor;

let rows = vec![
    Value::from_json_str(r#"{"id":1,"name":"Ada"}"#)?,
    Value::from_json_str(r#"{"id":2,"name":"Linus"}"#)?,
];

let stream = encode_toonl_values(&rows)?;
assert_eq!(stream, "[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n");

let decoded = ToonlReader::new(Cursor::new(stream.as_bytes()))
    .collect::<Result<Vec<_>, _>>()?;
assert_eq!(decoded, rows);

let truncated = detect_toonl_truncation("[]{id}:\n1\n");
assert!(!truncated.complete);
# Ok::<(), Box<dyn std::error::Error>>(())
```

- `ToonlEncoder::new(delimiter, fields)` writes one fixed-schema segment.
- `ToonlWriter::new(writer)` and `ToonlWriter::with_delimiter(writer, delimiter)` write multi-segment streams and tagged lanes.
- `encode_toonl_values(values)` is the buffered encoder for record values.
- `ToonlReader::new(reader)` iterates decoded row values from any `BufRead`.
- `ToonlReader::cursor()` and `ToonlReader::resume_from_bytes(input, cursor)` support resumable reads.
- `ToonlStream::parse(input)`, `row_values()`, `close_transform_documents()`, and `close_transform_interleaved_documents()` parse and close streams.
- `jsonl_to_toonl(reader, writer)`, `toonl_to_jsonl(reader, writer)`, `close_transform_stream(reader, writer)`, and `close_transform_stream_interleaved(reader, writer)` bridge streaming formats.
- `detect_toonl_truncation(input)` reports missing or mismatched TOONL trailers.

The `tq` binary exposes header-preserving trim as `tq trim --keep-last N`; see [`crates/tq/README.md`](../tq/README.md).

## License

[MIT](../../LICENSE).
