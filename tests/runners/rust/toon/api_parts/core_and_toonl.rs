use std::io::{self, Read, Write};

use reddb_io_toon::{
    close_transform_stream, close_transform_stream_interleaved, detect_toonl_truncation,
    detect_truncation_with_options, encode_toonl_values, jsonl_to_toonl, toonl_to_jsonl, Array,
    Document, EncodeOptions, DecodeOptions, ToonlCursor, ToonlCursorInvalidation, ToonlEncoder,
    ToonlReader, ToonlResumeError, ToonlStream, ToonlWriter, Value,
};
use serde_json::json;

/// The canonical decoder with the cyclic discriminated-array extension on, which
/// is the option set most of these tests read against.
fn cyclic_options() -> DecodeOptions {
    DecodeOptions {
        cyclic_discriminated_arrays: true,
        ..DecodeOptions::default()
    }
}

fn parse(input: &str) -> Value {
    Value::parse_with_options(input, &cyclic_options())
        .unwrap_or_else(|error| panic!("parse {input:?}: {error}"))
}

fn error(input: &str) -> String {
    Value::parse_with_options(input, &cyclic_options())
        .expect_err(&format!("{input:?} is rejected"))
        .to_string()
}

fn json_of(input: &str) -> serde_json::Value {
    parse(input).to_json_value()
}

fn lines(input: &[u8]) -> std::io::Cursor<&[u8]> {
    std::io::Cursor::new(input)
}

fn deeply_nested_toon(depth: usize) -> String {
    let mut input = String::new();
    for index in 0..=depth {
        input.push_str(&"  ".repeat(index));
        input.push_str(&format!("k{index}:\n"));
    }
    input
}

fn deeply_nested_value(depth: usize) -> Value {
    let mut value = Value::String("leaf".to_owned());
    for index in (0..=depth).rev() {
        value = Value::from_json_value(json!({ format!("k{index}"): value.to_json_value() }));
    }
    value
}

/// A reader that always fails, so read-error propagation paths can be
/// exercised without depending on real I/O failures.
struct FailingReader;

impl Read for FailingReader {
    fn read(&mut self, _buffer: &mut [u8]) -> io::Result<usize> {
        Err(io::Error::other("simulated read failure"))
    }
}

impl std::io::BufRead for FailingReader {
    fn fill_buf(&mut self) -> io::Result<&[u8]> {
        Err(io::Error::other("simulated read failure"))
    }

    fn consume(&mut self, _amount: usize) {}
}

/// A writer that always fails, so write-error propagation paths can be
/// exercised without depending on real I/O failures.
struct FailingWriter;

impl Write for FailingWriter {
    fn write(&mut self, _buffer: &[u8]) -> io::Result<usize> {
        Err(io::Error::other("simulated write failure"))
    }

    fn flush(&mut self) -> io::Result<()> {
        Err(io::Error::other("simulated write failure"))
    }
}

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

#[test]
fn defaults_to_two_space_indent_strict_mode_and_literal_dotted_keys() {
    let options = DecodeOptions::default();

    assert_eq!(options.indent, 2);
    assert!(options.strict);
    assert_eq!(json_of("user.name: Ada"), json!({"user.name": "Ada"}));
}

#[test]
fn honours_a_custom_indent_width() {
    let options = DecodeOptions {
        indent: 4,
        ..DecodeOptions::default()
    };

    let value = Value::parse_with_options("a:\n    b: 1\n", &options)
        .expect("four-space indent");
    assert_eq!(value.to_json_value(), json!({"a": {"b": 1}}));

    // The same document is misindented when a level is two spaces wide.
    assert_eq!(error("a:\n    b: 1\n"), "line 2: over-indented line");
}

#[test]
fn an_indent_of_zero_is_rejected_rather_than_dividing_by_zero() {
    let options = DecodeOptions {
        indent: 0,
        ..DecodeOptions::default()
    };

    for input in ["", "a: 1\n"] {
        let error = Value::parse_with_options(input, &options).expect_err("no zero-width level");
        assert_eq!(error.to_string(), "line 1: invalid indentation");
    }
    let mut reader = std::io::Cursor::new(b"a: 1\n");
    let error = reddb_io_toon::decode_reader_with_options(&mut reader, &options).unwrap_err();
    assert_eq!(error.reason(), "invalid indentation");
    assert_eq!(reader.position(), 0);
}

#[test]
fn detects_truncation_with_the_shared_structured_report_corpus() {
    let corpus: serde_json::Value =
        serde_json::from_str(include_str!("../../../../corpus/truncation.json")).expect("corpus json");
    for fixture in corpus.as_array().expect("corpus is an array") {
        let input = fixture["input"].as_str().expect("fixture input");
        let report = match fixture["format"].as_str().expect("fixture format") {
            "toon" => detect_truncation_with_options(input, &DecodeOptions::default()),
            "toonl" => detect_toonl_truncation(input),
            format => panic!("unexpected format {format}"),
        };
        assert_eq!(
            report.to_json_value(),
            fixture["report"],
            "{}",
            fixture["name"].as_str().unwrap_or("fixture")
        );
    }
}

#[test]
fn non_strict_mode_tolerates_off_grid_indentation_and_resolves_duplicates_last_write_wins() {
    let options = DecodeOptions {
        strict: false,
        ..DecodeOptions::default()
    };

    let indented =
        Value::parse_with_options("a:\n   b: 1\n", &options)
            .expect("three-space indent is floored");
    assert_eq!(indented.to_json_value(), json!({"a": {"b": 1}}));

    let duplicate =
        Value::parse_with_options("name: Ada\nname: Bob\n", &options)
            .expect("last write wins");
    assert_eq!(duplicate.to_json_value(), json!({"name": "Bob"}));
}

#[test]
fn non_strict_mode_requires_quotes_for_literal_header_keys() {
    let options = DecodeOptions {
        strict: false,
        ..DecodeOptions::default()
    };

    for input in ["foo[2]extra: a,b\n", "[bad]: 1\n"] {
        Value::parse_with_options(input, &options).expect_err("malformed header");
    }
    let quoted = Value::parse_with_options("\"foo[2]extra\": a,b\n\"[bad]\": 1\n", &options)
        .expect("quoted literal keys");
    assert_eq!(quoted.to_json_value(), json!({"foo[2]extra": "a,b", "[bad]": 1}));
}

#[test]
fn decode_enforces_max_depth_and_supports_an_explicit_opt_out() {
    let options = DecodeOptions {
        max_depth: 2,
        ..DecodeOptions::default()
    };
    let value = Value::parse_with_options("a:\n  b:\n    c: 1\n", &options)
        .expect("at limit");
    assert_eq!(value.to_json_value(), json!({"a": {"b": {"c": 1}}}));

    let error = Value::parse_with_options(
        "a:\n  b:\n    c: 1\n",
        &DecodeOptions {
            max_depth: 1,
            ..DecodeOptions::default()
        },
    )
    .expect_err("over custom limit");
    assert_eq!(
        error.to_string(),
        "line 3: maximum nesting depth exceeded (maxDepth 1)"
    );

    let header_error = Value::parse_with_options(
        "rows[1]{a{b{c}}}:\n  1\n",
        &DecodeOptions {
            max_depth: 2,
            ..DecodeOptions::default()
        },
    )
    .expect_err("header nesting is guarded too");
    assert_eq!(
        header_error.to_string(),
        "line 1: maximum nesting depth exceeded (maxDepth 2)"
    );

    let hostile = deeply_nested_toon(1001);
    let error = Value::parse_toon(&hostile).expect_err("over default limit");
    assert_eq!(error.line(), 1002);
    assert!(
        error.to_string().contains("maxDepth 1000"),
        "depth limit appears in {error}"
    );

    Value::parse_with_options(
        "a:\n  b:\n    c: 1\n",
        &DecodeOptions {
            max_depth: 0,
            ..DecodeOptions::default()
        },
    )
    .expect("maxDepth 0 disables the guard");
}

#[test]
fn encode_enforces_max_depth_and_supports_an_explicit_opt_out() {
    let value = deeply_nested_value(1001);
    let error = value
        .try_to_canonical_toon()
        .expect_err("over default encode limit");
    assert_eq!(
        error.to_string(),
        "maximum nesting depth exceeded (maxDepth 1000)"
    );

    // With the guard off the encoder really walks all 1001 levels, and the
    // canonical encoder carries more per-level state than the removed pre-v4
    // writer did, so this half needs more than the default test-thread stack.
    std::thread::Builder::new()
        .stack_size(32 * 1024 * 1024)
        .spawn(move || {
            value
                .try_to_toon_with_options(EncodeOptions {
                    max_depth: 0,
                    ..EncodeOptions::default()
                })
                .expect("maxDepth 0 disables the guard");
        })
        .expect("spawn")
        .join()
        .expect("deep encode completes");
}

#[test]
fn toonl_reader_and_writer_stream_rows_with_schema_rotation() {
    let input = b"[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n";
    let rows = ToonlReader::new(lines(input))
        .collect::<Result<Vec<_>, _>>()
        .expect("valid TOONL rows");

    assert_eq!(
        rows.iter()
            .map(Value::to_json_value)
            .collect::<Vec<serde_json::Value>>(),
        vec![
            json!({"id": 1, "name": "Ada"}),
            json!({"id": 2, "name": "Linus", "role": "dev"}),
        ]
    );

    let mut output = Vec::new();
    let mut writer = ToonlWriter::new(&mut output);
    for row in &rows {
        writer.write_record(row).expect("write row");
    }
    writer.finish().expect("finish writer");

    assert_eq!(
        String::from_utf8(output).unwrap(),
        String::from_utf8(input.to_vec()).unwrap()
    );
}

#[test]
fn toonl_reader_streams_tagged_rows_in_wire_order() {
    let input = b"[]{event}:\n[]<req>{method,path,status}:\nstarted\nreq:GET,/health,200\nfinished\nreq:POST,/login,401\n";
    let rows = ToonlReader::new(lines(input))
        .collect::<Result<Vec<_>, _>>()
        .expect("valid tagged TOONL rows");

    assert_eq!(
        rows.iter()
            .map(Value::to_json_value)
            .collect::<Vec<serde_json::Value>>(),
        vec![
            json!({"event": "started"}),
            json!({"method": "GET", "path": "/health", "status": 200}),
            json!({"event": "finished"}),
            json!({"method": "POST", "path": "/login", "status": 401}),
        ]
    );
}

#[test]
fn toonl_reader_rejects_unknown_and_overflow_tagged_lanes() {
    let unknown = ToonlReader::new(lines(b"[]<req>{method,path}:\nmetric:cpu,0.42\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("unknown tag is rejected")
        .to_string();
    assert!(unknown.contains("unknown tag"));

    let overflow =
        b"[]<a>{v}:\n[]<b>{v}:\n[]<c>{v}:\n[]<d>{v}:\n[]<e>{v}:\n[]<f>{v}:\n[]<g>{v}:\n[]<h>{v}:\n[]<i>{v}:\n";
    let error = ToonlReader::new(lines(overflow))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("9th live tagged lane is rejected")
        .to_string();
    assert!(error.contains("too many tagged lanes"));
}

#[test]
fn toonl_streaming_reader_accepts_matching_continuation_headers() {
    let input = b"[]{id,name}:\n1,Ada\n[~]{id,name}:\n2,Linus\n[=2]\n";
    let rows = ToonlReader::new(lines(input))
        .collect::<Result<Vec<_>, _>>()
        .expect("valid TOONL rows");

    assert_eq!(
        rows.iter()
            .map(Value::to_json_value)
            .collect::<Vec<serde_json::Value>>(),
        vec![
            json!({"id": 1, "name": "Ada"}),
            json!({"id": 2, "name": "Linus"})
        ]
    );

    let mismatch = b"[]{id,name}:\n1,Ada\n[~]{id,role}:\n2,dev\n";
    let error = ToonlReader::new(lines(mismatch))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("mismatched continuation is rejected")
        .to_string();
    assert!(error.contains("continuation header mismatch"));
}

#[test]
fn toonl_reader_resumes_from_a_serialized_cursor() {
    let input = b"[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n";
    let mut reader = ToonlReader::new(lines(input));

    let first = reader.next().expect("first row").expect("valid row");
    assert_eq!(first.to_json_value(), json!({"id": 1, "name": "Ada"}));
    let cursor = reader.cursor().expect("cursor after first row");
    let persisted = cursor.to_json_string();
    let restored = ToonlCursor::from_json_str(&persisted).expect("cursor JSON round-trip");

    let resumed = ToonlReader::resume_from_bytes(input, restored)
        .expect("valid cursor")
        .collect::<Result<Vec<_>, _>>()
        .expect("resumed rows decode");
    let sequential = ToonlReader::new(lines(input))
        .skip(1)
        .collect::<Result<Vec<_>, _>>()
        .expect("sequential suffix decodes");

    assert_eq!(resumed, sequential);
}

#[test]
fn toonl_reader_counts_bom_and_resumes_a_header_ending_in_cr() {
    let input = b"\xef\xbb\xbf[]{id}:\n1\n2\n";
    let mut reader = ToonlReader::new(lines(input));
    assert_eq!(
        reader.next().unwrap().unwrap().to_json_value(),
        json!({"id": 1})
    );
    let cursor = reader.cursor().unwrap();
    assert_eq!(cursor.byte_offset, 13);
    assert_eq!(cursor.active_header_line, "[]{id}:\n");
    let mut resumed = ToonlReader::resume_from_bytes(input, cursor).unwrap();
    assert_eq!(
        resumed.next().unwrap().unwrap().to_json_value(),
        json!({"id": 2})
    );

    let mut reader = ToonlReader::new(lines(b"[]{x}:\r"));
    assert!(reader.next().is_none());
    let cursor = reader.cursor().unwrap();
    assert_eq!(cursor.active_header_line, "[]{x}:\r");
    let mut resumed = ToonlReader::resume_from_bytes(b"[]{x}:\r\n1\n", cursor).unwrap();
    assert_eq!(
        resumed.next().unwrap().unwrap().to_json_value(),
        json!({"x": 1})
    );
}

#[test]
fn toonl_reader_restores_mixed_lanes_from_serialized_and_legacy_cursors() {
    let input =
        b"\xef\xbb\xbf[]<b>{z}:\r\n[]{x}:\n[]<a>{old}:\na:0\n[]<a>{y}:\n1\na:2\nb:3\n4\n[=2]\n";
    let mut reader = ToonlReader::new(lines(input));
    assert_eq!(
        reader.next().unwrap().unwrap().to_json_value(),
        json!({"old": 0})
    );
    assert_eq!(
        reader.next().unwrap().unwrap().to_json_value(),
        json!({"x": 1})
    );
    let cursor = reader.cursor().unwrap();
    let restored = ToonlCursor::from_json_str(&cursor.to_json_string()).unwrap();
    let legacy = ToonlCursor::new(
        cursor.byte_offset,
        cursor.active_header_line,
        cursor.rows_since_header,
    );
    for cursor in [restored, legacy] {
        let resumed = ToonlReader::resume_from_bytes(input, cursor)
            .unwrap()
            .map(|row| row.unwrap().to_json_value())
            .collect::<Vec<_>>();
        assert_eq!(resumed, [json!({"y": 2}), json!({"z": 3}), json!({"x": 4})]);
    }
}

#[test]
fn a_tagged_append_can_follow_an_anonymous_tail_on_the_next_resume() {
    let input = b"[]<a>{y}:\n[]{x}:\n1\n2\na:3\n";
    let mut reader = ToonlReader::new(lines(input));
    reader.next().unwrap().unwrap();
    let mut tail = ToonlReader::resume_from_bytes(&input[..input.len() - 4], reader.cursor().unwrap()).unwrap();
    assert_eq!(tail.next().unwrap().unwrap().to_json_value(), json!({"x": 2}));
    let mut append = ToonlReader::resume_from_bytes(input, tail.cursor().unwrap()).unwrap();
    assert_eq!(append.next().unwrap().unwrap().to_json_value(), json!({"y": 3}));
}

#[test]
fn toonl_reader_resumes_across_continuation_headers() {
    let input = b"[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n";
    let mut reader = ToonlReader::new(lines(input));

    reader.next().expect("first row").expect("valid row");
    reader.next().expect("second row").expect("valid row");
    let cursor = reader.cursor().expect("cursor before continuation");

    let resumed = ToonlReader::resume_from_bytes(input, cursor)
        .expect("valid cursor")
        .collect::<Result<Vec<_>, _>>()
        .expect("resumed rows decode");
    assert_eq!(
        resumed
            .iter()
            .map(Value::to_json_value)
            .collect::<Vec<serde_json::Value>>(),
        vec![json!({"id": 3, "name": "Grace"})]
    );
}

#[test]
fn toonl_reader_reports_cursor_invalidation_distinctly() {
    let input = b"[]{id,name}:\n1,Ada\n2,Linus\n";
    let mut reader = ToonlReader::new(lines(input));
    reader.next().expect("first row").expect("valid row");
    let cursor = reader.cursor().expect("cursor after first row");

    let truncated = ToonlCursor::new(999, "[]{id,name}:\n", 0);
    let error = ToonlReader::resume_from_bytes(input, truncated).expect_err("truncated cursor");
    assert!(matches!(
        error,
        ToonlResumeError::Invalid(ToonlCursorInvalidation::Truncated { .. })
    ));

    let mut rewritten = input.to_vec();
    let row_byte = rewritten
        .iter()
        .position(|byte| *byte == b'1')
        .expect("row byte");
    rewritten[row_byte] = b'9';
    let error = ToonlReader::resume_from_bytes(&rewritten, cursor).expect_err("mutated cursor");
    assert!(matches!(
        error,
        ToonlResumeError::Invalid(ToonlCursorInvalidation::AnchorMismatch { .. })
    ));
}

#[test]
fn toonl_encoders_emit_continuation_headers_only_when_configured() {
    let rows = [
        Value::from_json_str(r#"{"id":1,"name":"Ada"}"#).expect("row"),
        Value::from_json_str(r#"{"id":2,"name":"Linus"}"#).expect("row"),
        Value::from_json_str(r#"{"id":3,"name":"Grace"}"#).expect("row"),
    ];

    assert_eq!(
        encode_toonl_values(&rows).expect("default output"),
        "[]{id,name}:\n1,Ada\n2,Linus\n3,Grace\n[=3]\n"
    );

    let mut encoder = ToonlEncoder::new(',', &["id", "name"]).expect("encoder");
    encoder
        .set_continuation_every_rows(Some(2))
        .expect("row cadence");
    for row in [["1", "Ada"], ["2", "Linus"], ["3", "Grace"]] {
        encoder.push_raw_row(&row).expect("row");
    }
    assert_eq!(
        encoder.finish(),
        "[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n"
    );

    let mut output = Vec::new();
    let mut writer = ToonlWriter::new(&mut output);
    writer
        .set_continuation_every_rows(Some(2))
        .expect("row cadence");
    for row in &rows {
        writer.write_record(row).expect("write row");
    }
    writer.finish().expect("finish writer");
    assert_eq!(
        String::from_utf8(output).unwrap(),
        "[]{id,name}:\n1,Ada\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n"
    );
}

#[test]
fn toonl_record_encoders_canonicalize_shuffled_shape_field_order() {
    let rows = [
        Value::from_json_str(r#"{"id":1,"name":"Ada"}"#).expect("row"),
        Value::from_json_str(r#"{"name":"Linus","id":2}"#).expect("row"),
    ];

    assert_eq!(
        encode_toonl_values(&rows).expect("valid TOONL rows"),
        "[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n"
    );

    let mut output = Vec::new();
    let mut writer = ToonlWriter::new(&mut output);
    for row in &rows {
        writer.write_record(row).expect("write row");
    }
    writer.finish().expect("finish writer");

    assert_eq!(
        String::from_utf8(output).unwrap(),
        "[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n"
    );
}

#[test]
fn toonl_writer_reuses_first_record_order_after_explicit_redeclarations() {
    let mut writer = ToonlWriter::new(Vec::new());
    for (id, label) in [(1, "first"), (2, "second")] {
        let row = Value::from_json_value(json!({"id": id, "label": label}));
        writer.write_tagged_record("log", &row).unwrap();
    }
    writer.declare_lane("log", &["label", "id"]).unwrap();
    let shuffled = Value::from_json_str(r#"{"label":"third","id":3}"#).unwrap();
    writer.write_tagged_record("log", &shuffled).unwrap();
    let invalid = Value::from_json_value(json!({"id": 4, "label": []}));
    assert!(writer.write_tagged_record("log", &invalid).is_err());
    assert_eq!(
        writer.finish().unwrap(),
        b"[]<log>{id,label}:\nlog:1,first\nlog:2,second\n[]<log>{label,id}:\n[]<log>{id,label}:\nlog:3,third\n"
    );
}

#[test]
fn toonl_streams_eight_lanes_in_wire_order_and_checks_a_bad_tail() {
    const ROWS: usize = 16_384;
    let mut writer = ToonlWriter::new(Vec::new());
    for id in 0..ROWS {
        let lane = id % 8;
        let row = if id % 17 == 0 {
            json!({"lane": lane, "label": "x,y", "id": id})
        } else {
            json!({"id": id, "lane": lane, "label": "x,y"})
        };
        writer
            .write_tagged_record(&lane.to_string(), &Value::from_json_value(row))
            .unwrap();
    }
    let mut wire = writer.finish().unwrap();
    wire.extend_from_slice(b"0:broken\n");
    let mut reader = ToonlReader::new(std::io::BufReader::with_capacity(7, wire.as_slice()));
    for id in 0..ROWS {
        let row = reader.next().unwrap().unwrap().to_json_value();
        assert_eq!(row["id"], id);
        assert_eq!(row["lane"], id % 8);
        assert_eq!(row["label"], "x,y");
    }
    let error = reader.next().unwrap().unwrap_err();
    assert_eq!(error.line(), ROWS + 9);
    assert_eq!(error.message(), "row arity mismatch");
}

#[test]
fn toonl_cursor_tracks_raw_line_endings_across_short_reads() {
    let header = "[]{id,note}:\r\n";
    let prefix = format!("{header}1,{}\r\n", "💾".repeat(48));
    let wire = format!("{prefix}2,終");
    let mut reader = ToonlReader::new(std::io::BufReader::with_capacity(2, wire.as_bytes()));
    let first = reader.next().unwrap().unwrap();
    assert_eq!(first.to_json_value()["note"], "💾".repeat(48));
    let cursor = reader.cursor().unwrap();
    assert_eq!(cursor.byte_offset, prefix.len() as u64);
    assert_eq!(cursor.active_header_line, header);
    let mut resumed = ToonlReader::resume_from_bytes(wire.as_bytes(), cursor).unwrap();
    let second = reader.next().unwrap().unwrap();
    assert_eq!(second, resumed.next().unwrap().unwrap());
    assert_eq!(second.to_json_value()["note"], "終");
    assert!(reader.next().is_none());
    assert_eq!(reader.cursor().unwrap().byte_offset, wire.len() as u64);
}

#[test]
fn toonl_writer_preserves_wide_column_order_and_first_duplicate_value() {
    let columns = (0..128).map(|i| format!("c{i}")).collect::<Vec<_>>();
    let cells = (0..128).map(|i| i.to_string()).collect::<Vec<_>>();
    let header = columns.join(",");
    let row = cells.join(",");
    let reverse_header = columns.iter().rev().cloned().collect::<Vec<_>>().join(",");
    let reverse_row = cells.iter().rev().cloned().collect::<Vec<_>>().join(",");
    let input = format!(
        "[]{{{header}}}:\n{row}\n{row}\n[]{{{reverse_header}}}:\n{reverse_row}\n[]{{x,x}}:\n1,2\n"
    );
    let mut writer = ToonlWriter::new(Vec::new());
    let mut tagged = ToonlWriter::new(Vec::new());
    for record in ToonlReader::new(lines(input.as_bytes())) {
        let record = record.unwrap();
        writer.write_record(&record).unwrap();
        tagged.write_tagged_record("a", &record).unwrap();
    }
    assert_eq!(
        String::from_utf8(writer.finish().unwrap()).unwrap(),
        format!("[]{{{header}}}:\n{row}\n{row}\n{row}\n[=3]\n[]{{x,x}}:\n1,1\n[=1]\n")
    );
    assert_eq!(
        String::from_utf8(tagged.finish().unwrap()).unwrap(),
        format!("[]<a>{{{header}}}:\na:{row}\na:{row}\na:{row}\n[]<a>{{x,x}}:\na:1,1\n")
    );
}

#[test]
fn toonl_writer_interleaves_tagged_lanes_and_rejects_overflow_before_writing() {
    let req_one =
        Value::from_json_str(r#"{"method":"GET","path":"/health","status":200}"#).expect("req row");
    let metric_one = Value::from_json_str(r#"{"name":"cpu","value":0.42}"#).expect("metric row");
    let req_two =
        Value::from_json_str(r#"{"status":401,"path":"/login","method":"POST"}"#).expect("req row");
    let metric_two = Value::from_json_str(r#"{"value":0.55,"name":"cpu"}"#).expect("metric row");

    let mut output = Vec::new();
    {
        let mut writer = ToonlWriter::new(&mut output);
        writer
            .write_tagged_record("req", &req_one)
            .expect("write req row");
        writer
            .write_tagged_record("metric", &metric_one)
            .expect("write metric row");
        writer
            .write_tagged_record("req", &req_two)
            .expect("write req row");
        writer
            .write_tagged_record("metric", &metric_two)
            .expect("write metric row");
        writer.finish().expect("finish writer");
    }

    let output = String::from_utf8(output).unwrap();
    assert_eq!(
        output,
        "[]<req>{method,path,status}:\n\
         req:GET,/health,200\n\
         []<metric>{name,value}:\n\
         metric:cpu,0.42\n\
         req:POST,/login,401\n\
         metric:cpu,0.55\n"
    );

    let rows = ToonlReader::new(std::io::Cursor::new(output.as_bytes()))
        .collect::<Result<Vec<_>, _>>()
        .expect("tagged rows decode");
    let req_two_wire_order =
        Value::from_json_str(r#"{"method":"POST","path":"/login","status":401}"#).expect("req row");
    let metric_two_wire_order =
        Value::from_json_str(r#"{"name":"cpu","value":0.55}"#).expect("metric row");
    assert_eq!(
        rows,
        vec![
            req_one,
            metric_one,
            req_two_wire_order,
            metric_two_wire_order
        ]
    );

    let mut writer = ToonlWriter::new(Vec::new());
    for tag in ["a", "b", "c", "d", "e", "f", "g", "h"] {
        let row = Value::from_json_str(&format!(r#"{{"v":"{tag}"}}"#)).expect("row");
        writer.write_tagged_record(tag, &row).expect("write lane");
    }
    let row = Value::from_json_str(r#"{"v":"i"}"#).expect("row");
    let error = writer
        .write_tagged_record("i", &row)
        .expect_err("9th live tagged lane is rejected");
    assert!(error.to_string().contains("too many tagged lanes"));
    let output = String::from_utf8(writer.finish().expect("finish writer")).unwrap();
    assert!(!output.contains("[]<i>{v}:"));
    assert!(!output.contains("i:i"));
}

#[test]
fn streaming_bridges_round_trip_jsonl_toonl_jsonl_and_close_documents() {
    let jsonl = br#"{"id":1,"name":"Ada"}
{"id":2,"name":"Linus","role":"dev"}
"#;
    let mut toonl = Vec::new();
    jsonl_to_toonl(lines(jsonl), &mut toonl).expect("jsonl to toonl");

    assert_eq!(
        String::from_utf8(toonl.clone()).unwrap(),
        "[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n"
    );

    let mut back = Vec::new();
    toonl_to_jsonl(lines(&toonl), &mut back).expect("toonl to jsonl");
    assert_eq!(
        String::from_utf8(back).unwrap(),
        "{\"id\":1,\"name\":\"Ada\"}\n{\"id\":2,\"name\":\"Linus\",\"role\":\"dev\"}\n"
    );

    let mut documents = Vec::new();
    close_transform_stream(lines(&toonl), &mut documents).expect("close transform");
    assert_eq!(
        String::from_utf8(documents).unwrap(),
        "[1]{id,name}:\n  1,Ada\n[1]{id,name,role}:\n  2,Linus,dev\n"
    );
}

#[test]
fn close_transform_interleaved_preserves_tagged_row_runs() {
    let toonl =
        b"[]<req>{method,path,status}:\n[]<metric>{name,value}:\nreq:GET,/health,200\nmetric:cpu,0.42\nreq:POST,/login,401\n";

    let mut documents = Vec::new();
    close_transform_stream(lines(toonl), &mut documents).expect("close transform");
    assert_eq!(
        String::from_utf8(documents).unwrap(),
        "[2]{method,path,status}:\n  GET,/health,200\n  POST,/login,401\n[1]{name,value}:\n  cpu,0.42\n"
    );

    let mut interleaved = Vec::new();
    close_transform_stream_interleaved(lines(toonl), &mut interleaved)
        .expect("interleaved close transform");
    assert_eq!(
        String::from_utf8(interleaved).unwrap(),
        "[1]{method,path,status}:\n  GET,/health,200\n[1]{name,value}:\n  cpu,0.42\n[1]{method,path,status}:\n  POST,/login,401\n"
    );
}

#[test]
fn close_transform_interleaved_keeps_anonymous_streams_byte_identical() {
    let toonl = b"[]{id,name}:\n1,Ada\n[=1]\n[|]{id|name}:\n2|Linus\n[=1]\n";

    let mut documents = Vec::new();
    close_transform_stream(lines(toonl), &mut documents).expect("close transform");

    let mut interleaved = Vec::new();
    close_transform_stream_interleaved(lines(toonl), &mut interleaved)
        .expect("interleaved close transform");

    assert_eq!(interleaved, documents);
}

#[test]
fn toonl_error_exposes_the_line_and_message_it_was_built_from() {
    // A cell that fails scalar validation routes through
    // `ToonlError::from_parse_error`, so the accessors surface the wrapped
    // `ParseError`'s line and message rather than a generic one.
    let input = b"[]{a}:\n\"open\n";
    let failure = ToonlReader::new(lines(input))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("an unterminated quote is rejected");

    assert_eq!(failure.line(), 2);
    assert_eq!(failure.message(), "unterminated string: missing closing quote");
    assert_eq!(
        failure.to_string(),
        "line 2: unterminated string: missing closing quote"
    );
}

#[test]
fn cursor_invalidation_and_resume_error_render_distinct_messages() {
    assert_eq!(
        ToonlCursorInvalidation::Truncated {
            byte_offset: 5,
            file_size: 2
        }
        .to_string(),
        "TOONL cursor invalidated by truncation"
    );
    assert_eq!(
        ToonlCursorInvalidation::AnchorMismatch { byte_offset: 5 }.to_string(),
        "TOONL cursor invalidated by anchor mismatch"
    );

    let input = b"[]{id,name}:\n1,Ada\n[=1]\n";

    // A cursor whose active header line is itself malformed is a `Parse`
    // resume error, not an `Invalid` one, and both variants render through
    // the inner error's own `Display`.
    let malformed = ToonlCursor::new(0u64, "[bad\n", 0usize);
    let malformed_error = ToonlReader::resume_from_bytes(input, malformed)
        .expect_err("an unterminated header bracket is rejected");
    assert_eq!(malformed_error.to_string(), "invalid header");
    assert!(matches!(malformed_error, ToonlResumeError::Parse(_)));

    // An `Invalid` resume error's `Display` also just forwards to the wrapped
    // `ToonlCursorInvalidation`.
    let truncated_cursor = ToonlCursor::new(999, "[]{id,name}:\n", 0);
    let truncated_error = ToonlReader::resume_from_bytes(input, truncated_cursor)
        .expect_err("a cursor past the end of the file is rejected");
    assert_eq!(
        truncated_error.to_string(),
        "TOONL cursor invalidated by truncation"
    );
    assert!(matches!(truncated_error, ToonlResumeError::Invalid(_)));

    // A cursor whose active header line is a continuation or a tagged header
    // is never a legal resume point, since resuming replays it as the
    // anonymous primary header.
    let continuation = ToonlCursor::new(0u64, "[~]{id,name}:\n", 0usize);
    let continuation_error = ToonlReader::resume_from_bytes(input, continuation)
        .expect_err("a continuation header cannot anchor a resume");
    assert_eq!(
        continuation_error.to_string(),
        "invalid cursor activeHeaderLine"
    );

    let tagged = ToonlCursor::new(0u64, "[]<req>{a}:\n", 0usize);
    let tagged_error = ToonlReader::resume_from_bytes(input, tagged)
        .expect_err("a tagged header cannot anchor a resume");
    assert_eq!(tagged_error.to_string(), "invalid cursor activeHeaderLine");

    // A line that is not a header at all (not even a malformed one, since it
    // never opens a bracket) is rejected the same way.
    let non_header = ToonlCursor::new(0u64, "not a header\n", 0usize);
    let non_header_error = ToonlReader::resume_from_bytes(input, non_header)
        .expect_err("a non-header active line is rejected");
    assert_eq!(
        non_header_error.to_string(),
        "invalid cursor activeHeaderLine"
    );

    // A trailer-shaped bracket (`[=…]`) is deliberately not read as a header,
    // so it takes the same "not a header" branch as `non_header` above.
    let trailer_shaped = ToonlCursor::new(0u64, "[=5]{a}:\n", 0usize);
    let trailer_shaped_error = ToonlReader::resume_from_bytes(input, trailer_shaped)
        .expect_err("a trailer-shaped active line is rejected");
    assert_eq!(
        trailer_shaped_error.to_string(),
        "invalid cursor activeHeaderLine"
    );
}
