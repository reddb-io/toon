#[test]
fn toonl_reader_finishes_once_and_further_polls_stay_exhausted() {
    let mut reader = ToonlReader::new(lines(b"[]{a}:\n1\n[=1]\n"));
    assert_eq!(
        reader
            .next()
            .expect("row")
            .expect("valid row")
            .to_json_value(),
        json!({"a": 1})
    );
    assert!(reader.next().is_none(), "the stream ends after one row");
    // Polling again after exhaustion takes the reader's fast `finished` path
    // rather than re-reading past EOF.
    assert!(reader.next().is_none(), "a finished reader stays finished");
}

#[test]
fn toonl_reader_skips_blank_lines_and_reads_a_colon_led_cell_as_data() {
    assert_eq!(
        ToonlReader::new(lines(b"[]{a}:\n1\n\n2\n[=2]\n"))
            .collect::<Result<Vec<_>, _>>()
            .expect("blank lines between rows are ignored")
            .iter()
            .map(Value::to_json_value)
            .collect::<Vec<_>>(),
        vec![json!({"a": 1}), json!({"a": 2})]
    );

    // A cell that happens to start with `:` is not mistaken for a tag prefix,
    // because a leading colon can never open a valid tag.
    assert_eq!(
        ToonlReader::new(lines(b"[]{a}:\n:x\n[=1]\n"))
            .collect::<Result<Vec<_>, _>>()
            .expect("a colon-led cell decodes as data")
            .iter()
            .map(Value::to_json_value)
            .collect::<Vec<_>>(),
        vec![json!({"a": ":x"})]
    );
}

#[test]
fn toonl_reader_rejects_reserved_prefixes_bad_trailers_and_rows_out_of_place() {
    let reserved = ToonlReader::new(lines(b"[]{a}:\n- x\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("the `- ` prefix is reserved")
        .to_string();
    assert_eq!(reserved, "line 2: reserved line prefix");

    let trailer_mismatch = ToonlReader::new(lines(b"[]{id}:\n1\n[=5]\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("the trailer count does not match")
        .to_string();
    assert_eq!(trailer_mismatch, "line 3: trailer count mismatch");

    let row_before_header = ToonlReader::new(lines(b"1,Ada\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a row with no header is rejected")
        .to_string();
    assert_eq!(row_before_header, "line 1: row before header");

    let continuation_first = ToonlReader::new(lines(b"[~]{a}:\n1\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a continuation header cannot open a stream")
        .to_string();
    assert_eq!(
        continuation_first,
        "line 1: continuation header before header"
    );

    // A tag-shaped prefix that is not valid TOONL tag syntax (here a `.`,
    // which is neither alphanumeric nor `_`/`-`) is rejected explicitly
    // rather than silently read as an anonymous row.
    let invalid_tag = ToonlReader::new(lines(b"[]<req>{a}:\na.b:1\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a malformed tag prefix is rejected")
        .to_string();
    assert_eq!(invalid_tag, "line 2: invalid tag");

    let tagged_arity = ToonlReader::new(lines(b"[]<req>{a,b}:\nreq:1\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a tagged row with the wrong arity is rejected")
        .to_string();
    assert_eq!(tagged_arity, "line 2: row arity mismatch");
}

#[test]
fn toonl_stream_parse_rejects_arity_mismatches_and_unknown_tags_in_tagged_rows() {
    let arity_mismatch = ToonlStream::parse("[]<req>{a,b}:\nreq:1\n")
        .expect_err("a tagged row with too few cells is rejected")
        .to_string();
    assert_eq!(arity_mismatch, "line 2: row arity mismatch");

    let unknown_tag = ToonlStream::parse("metric:1\n")
        .expect_err("a tag prefix with no declared lane and no anonymous header is rejected")
        .to_string();
    assert_eq!(unknown_tag, "line 1: unknown tag");
}

#[test]
fn toonl_stream_row_values_flattens_every_segment_in_declaration_order() {
    let stream =
        ToonlStream::parse("[]{id,name}:\n1,Ada\n[=1]\n[]{id,name,role}:\n2,Linus,dev\n[=1]\n")
            .expect("valid TOONL stream");

    assert_eq!(
        stream
            .row_values()
            .expect("row values decode")
            .iter()
            .map(Value::to_json_value)
            .collect::<Vec<_>>(),
        vec![
            json!({"id": 1, "name": "Ada"}),
            json!({"id": 2, "name": "Linus", "role": "dev"}),
        ]
    );
}

#[test]
fn toonl_writer_declares_tagged_lanes_explicitly_and_rejects_overflow() {
    let mut output = Vec::new();
    {
        let mut writer = ToonlWriter::new(&mut output);
        writer
            .declare_lane("req", &["a", "b"])
            .expect("declare a lane before any row arrives");
        // Re-declaring the same fields is a no-op: no duplicate header line.
        writer
            .declare_lane("req", &["a", "b"])
            .expect("idempotent re-declaration");
        // Declaring the same tag with a different field order rewrites the
        // header, since it is a different canonical shape.
        writer
            .declare_lane("req", &["b", "a"])
            .expect("re-declaration with new fields rewrites the header");
        writer.finish().expect("finish writer");
    }
    assert_eq!(
        String::from_utf8(output).unwrap(),
        "[]<req>{a,b}:\n[]<req>{b,a}:\n"
    );

    let mut writer = ToonlWriter::new(Vec::new());
    for tag in ["a", "b", "c", "d", "e", "f", "g", "h"] {
        writer
            .declare_lane(tag, &["v"])
            .expect("declare up to the lane limit");
    }
    let error = writer
        .declare_lane("i", &["v"])
        .expect_err("the 9th declared lane is rejected");
    assert!(error.to_string().contains("too many tagged lanes"));
}

#[test]
fn toonl_encoders_support_byte_cadence_and_non_default_delimiters() {
    let mut encoder = ToonlEncoder::new(',', &["id", "name"]).expect("encoder");
    encoder
        .set_continuation_every_bytes(Some(6))
        .expect("byte cadence");
    for row in [["1", "Ada"], ["2", "Linus"], ["3", "Grace"]] {
        encoder.push_raw_row(&row).expect("row");
    }
    assert_eq!(
        encoder.finish(),
        "[]{id,name}:\n1,Ada\n[~]{id,name}:\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n"
    );

    let mut output = Vec::new();
    {
        let mut writer = ToonlWriter::with_delimiter(&mut output, '|');
        writer
            .set_continuation_every_rows(Some(1))
            .expect("row cadence");
        writer
            .write_record(&Value::from_json_str(r#"{"id":1,"name":"Ada"}"#).expect("row"))
            .expect("write row");
        writer
            .write_record(&Value::from_json_str(r#"{"id":2,"name":"Bo"}"#).expect("row"))
            .expect("write row");
        writer.finish().expect("finish writer");
    }
    assert_eq!(
        String::from_utf8(output).unwrap(),
        "[|]{id|name}:\n1|Ada\n[~|]{id|name}:\n2|Bo\n[=2]\n"
    );

    // The writer's own byte cadence, not just the standalone encoder's.
    let mut byte_cadence_output = Vec::new();
    {
        let mut writer = ToonlWriter::new(&mut byte_cadence_output);
        writer
            .set_continuation_every_bytes(Some(6))
            .expect("byte cadence");
        for row in [
            r#"{"id":1,"name":"Ada"}"#,
            r#"{"id":2,"name":"Linus"}"#,
            r#"{"id":3,"name":"Grace"}"#,
        ] {
            writer
                .write_record(&Value::from_json_str(row).expect("row"))
                .expect("write row");
        }
        writer.finish().expect("finish writer");
    }
    assert_eq!(
        String::from_utf8(byte_cadence_output).unwrap(),
        "[]{id,name}:\n1,Ada\n[~]{id,name}:\n2,Linus\n[~]{id,name}:\n3,Grace\n[=3]\n"
    );
}

#[test]
fn toonl_encoder_rejects_malformed_rows_and_configuration() {
    let mut arity = ToonlEncoder::new(',', &["id", "name"]).expect("encoder");
    assert_eq!(
        arity.push_raw_row(&["1"]).unwrap_err().to_string(),
        "row arity mismatch"
    );

    let mut non_object = ToonlEncoder::new(',', &["id"]).expect("encoder");
    assert_eq!(
        non_object
            .push_value_row(&Value::Number("1".to_owned()))
            .unwrap_err()
            .to_string(),
        "TOONL output requires object rows"
    );

    let mut missing_field = ToonlEncoder::new(',', &["id", "name"]).expect("encoder");
    assert_eq!(
        missing_field
            .push_value_row(&Value::from_json_str(r#"{"id":1}"#).expect("row"))
            .unwrap_err()
            .to_string(),
        "TOONL output schema changed"
    );

    let mut non_primitive = ToonlEncoder::new(',', &["id"]).expect("encoder");
    assert_eq!(
        non_primitive
            .push_value_row(&Value::from_json_str(r#"{"id":[1,2]}"#).expect("row"))
            .unwrap_err()
            .to_string(),
        "TOONL rows must be flat objects"
    );

    let mut cadence = ToonlEncoder::new(',', &["id"]).expect("encoder");
    assert_eq!(
        cadence
            .set_continuation_every_rows(Some(0))
            .unwrap_err()
            .to_string(),
        "TOONL continuation cadence must be positive"
    );
    assert_eq!(
        cadence
            .set_continuation_every_bytes(Some(0))
            .unwrap_err()
            .to_string(),
        "TOONL continuation cadence must be positive"
    );

    assert_eq!(
        ToonlEncoder::new('#', &["id"]).unwrap_err().to_string(),
        "invalid header delimiter"
    );
    assert_eq!(
        ToonlEncoder::new(',', &[] as &[&str])
            .unwrap_err()
            .to_string(),
        "TOONL header requires fields"
    );
    assert_eq!(
        ToonlEncoder::new(',', &["\"\""]).unwrap_err().to_string(),
        "TOONL header requires fields"
    );
}

#[test]
fn encode_toonl_values_rejects_non_object_empty_and_nested_rows() {
    assert_eq!(
        encode_toonl_values(&[Value::Number("1".to_owned())])
            .unwrap_err()
            .to_string(),
        "TOONL output requires object rows"
    );
    assert_eq!(
        encode_toonl_values(&[Value::Object(Document::default())])
            .unwrap_err()
            .to_string(),
        "TOONL output requires object rows"
    );
    assert_eq!(
        encode_toonl_values(&[Value::from_json_str(r#"{"a":[1]}"#).expect("row")])
            .unwrap_err()
            .to_string(),
        "TOONL rows must be flat objects"
    );
}

#[test]
fn jsonl_to_toonl_skips_blank_lines() {
    let mut output = Vec::new();
    jsonl_to_toonl(lines(b"{\"a\":1}\n\n{\"a\":2}\n"), &mut output)
        .expect("blank lines between JSONL records are ignored");
    assert_eq!(String::from_utf8(output).unwrap(), "[]{a}:\n1\n2\n[=2]\n");
}

#[test]
fn toonl_bridges_propagate_read_and_write_failures() {
    let mut sink = Vec::new();
    let read_error = jsonl_to_toonl(FailingReader, &mut sink)
        .expect_err("a failing reader surfaces as a read error");
    assert_eq!(read_error.to_string(), "read error: simulated read failure");

    let mut reader = ToonlReader::new(FailingReader);
    let reader_error = reader
        .next()
        .expect("a failing reader still yields one item")
        .expect_err("the item is the propagated read error");
    assert_eq!(
        reader_error.to_string(),
        "read error: simulated read failure"
    );

    let record = Value::from_json_str(r#"{"a":1}"#).expect("row");

    let mut writer = ToonlWriter::new(FailingWriter);
    let write_error = writer
        .write_record(&record)
        .expect_err("a failing writer surfaces as a write error");
    assert_eq!(
        write_error.to_string(),
        "write error: simulated write failure"
    );

    let mut lane_writer = ToonlWriter::new(FailingWriter);
    let declare_error = lane_writer
        .declare_lane("req", &["a"])
        .expect_err("declaring a lane on a failing writer fails to write");
    assert_eq!(
        declare_error.to_string(),
        "write error: simulated write failure"
    );

    let mut tagged_writer = ToonlWriter::new(FailingWriter);
    let tagged_error = tagged_writer
        .write_tagged_record("req", &record)
        .expect_err("writing a tagged record on a failing writer fails to write");
    assert_eq!(
        tagged_error.to_string(),
        "write error: simulated write failure"
    );

    let write_side_error = jsonl_to_toonl(lines(b"{\"a\":1}\n"), FailingWriter)
        .expect_err("a failing writer surfaces as a write error during jsonl_to_toonl");
    assert_eq!(
        write_side_error.to_string(),
        "write error: simulated write failure"
    );

    let toonl = b"[]{a}:\n1\n[=1]\n";
    let to_jsonl_error = toonl_to_jsonl(lines(toonl), FailingWriter)
        .expect_err("a failing writer surfaces as a write error during toonl_to_jsonl");
    assert_eq!(
        to_jsonl_error.to_string(),
        "write error: simulated write failure"
    );

    let close_error = close_transform_stream(lines(toonl), FailingWriter)
        .expect_err("a failing writer surfaces as a write error during close_transform_stream");
    assert_eq!(
        close_error.to_string(),
        "write error: simulated write failure"
    );
}

#[test]
fn toonl_header_syntax_errors_name_the_offending_shape() {
    // A bracket that is not empty, `~`, `|`, `\t`, or an `=`-led trailer shape
    // is not a delimiter TOONL defines.
    let unknown_delimiter = ToonlReader::new(lines(b"[x]{a}:\na\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("an undefined delimiter symbol is rejected")
        .to_string();
    assert_eq!(unknown_delimiter, "line 1: invalid header delimiter");

    let combined_tag_and_delimiter = ToonlReader::new(lines(b"[|]<req>{a}:\nreq:1\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a tag cannot be combined with an explicit delimiter")
        .to_string();
    assert_eq!(
        combined_tag_and_delimiter,
        "line 1: invalid header delimiter"
    );

    let missing_braces = ToonlReader::new(lines(b"[]notabrace:\na\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a header without a `{fields}:` body is rejected")
        .to_string();
    assert_eq!(missing_braces, "line 1: invalid header");

    let empty_field_name = ToonlReader::new(lines(b"[]{a,,b}:\na,x,b\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("a blank field name between delimiters is rejected")
        .to_string();
    assert_eq!(empty_field_name, "line 1: invalid header fields");

    let no_fields = ToonlReader::new(lines(b"[]{}:\n"))
        .collect::<Result<Vec<_>, _>>()
        .expect_err("an empty field list is rejected")
        .to_string();
    assert_eq!(no_fields, "line 1: invalid header fields");
}

// ---------------------------------------------------------------------------
// Decoding
// ---------------------------------------------------------------------------

#[test]
fn decodes_each_root_form() {
    assert_eq!(json_of(""), json!({}));
    assert_eq!(json_of("\n\n"), json!({}));
    assert_eq!(json_of("hello"), json!("hello"));
    assert_eq!(json_of("42"), json!(42));
    assert_eq!(json_of("true"), json!(true));
    assert_eq!(json_of("null"), json!(null));
    assert_eq!(json_of("[]"), json!([]));
    assert_eq!(json_of("[0]:"), json!([]));
    assert_eq!(json_of("[2]: a,b"), json!(["a", "b"]));
    assert_eq!(json_of("[1]{id}:\n  7"), json!([{"id": 7}]));
    assert_eq!(json_of("a: 1"), json!({"a": 1}));
}

#[test]
fn decodes_tab_and_pipe_delimited_arrays() {
    assert_eq!(json_of("t[2\t]: a\tb"), json!({"t": ["a", "b"]}));
    assert_eq!(json_of("t[2|]: a|b"), json!({"t": ["a", "b"]}));
    // A nested header re-declares its own delimiter; comma never inherits.
    assert_eq!(
        json_of("t[1|]:\n  - inner[2]: a,b"),
        json!({"t": [{"inner": ["a", "b"]}]})
    );
}

#[test]
fn a_carriage_return_line_ending_is_stripped() {
    assert_eq!(json_of("a: 1\r\nb: 2\r\n"), json!({"a": 1, "b": 2}));
}

#[test]
fn rejects_the_strict_mode_error_checklist() {
    let cases = [
        // Counts and widths (§14.1).
        ("tags[2]: a,b,c", "expected 2 inline-form values, but got 3"),
        ("tags[3]: a,b", "expected 3 inline-form values, but got 2"),
        ("items[2]:\n  - a", "expected 2 list items, but got 1"),
        ("items[1]:\n  - a\n  - b", "expected 1 list items, but got 2"),
        ("items[1]{id}:\n  1\n  2", "expected 1 tabular rows, but got 2"),
        ("items[2]{id}:\n  1", "expected 2 tabular rows, but got 1"),
        ("items[2]{id,name}:\n  1,Ada\n  2", "expected 2 row cells, but got 1"),
        // Headers (§6, §14.2).
        ("items[03]: a,b,c", "invalid array length"),
        ("items[-1]: a", "invalid array length"),
        ("items[bar]: a", "invalid array length"),
        ("items[1][bar]: a", "expected colon after array header"),
        ("items[2]extra: a,b", "expected colon after array header"),
        ("items[2] : a,b", "expected colon after array header"),
        ("items[2]{a,b}\n  1,2", "missing colon after key"),
        ("items[2\t: a", "unterminated bracket segment"),
        (
            "items[2]{a,b}: inline",
            "unexpected content after fields-bearing header colon",
        ),
        // Structure (§14.2).
        ("hello\nworld", "missing colon after key"),
        ("a:\n  user", "missing colon after key"),
        ("[2]: 1,2\nstray: 1", "expected end of document"),
        ("items[1]:\n  a", "expected 1 list items, but got 0"),
        ("  a: 1", "invalid indentation"),
        ("a: 1\n\tb: 2", "tab used as indentation"),
        ("a:\n    b: 1", "over-indented line"),
        ("items[1]:\n    - a", "over-indented line"),
        ("items[1]{id}:\n      1", "over-indented line"),
        // Blank lines inside arrays (§12).
        ("items[2]:\n  - a\n\n  - b", "blank line inside a header span"),
        ("items[2]{id}:\n  1\n\n  2", "blank line inside a header span"),
        // Duplicates (§14.4).
        ("name: Ada\nname: Bob", "duplicate object key"),
        ("outer:\n  a: 1\n  a: 2", "duplicate object key"),
        ("items[1]:\n  - id: 1\n    id: 2", "duplicate object key"),
        // Quoted tokens (§7.1).
        ("v: \"a\\x\"", "invalid quoted string"),
        ("v: \"a\\u00b\"", "invalid quoted string"),
        ("v: \"a\\uD800b\"", "invalid quoted string"),
        ("v: \"a\\", "unterminated string: missing closing quote"),
        ("\"unterminated", "unterminated string: missing closing quote"),
        ("v: \"a\" trailing", "invalid quoted string"),
        ("v: \"open", "unterminated string: missing closing quote"),
        ("v: \"a\nb\"", "unterminated string: missing closing quote"),
        ("\"a\"b: 1", "invalid quoted string"),
    ];

    for (input, message) in cases {
        let reported = error(input);
        assert!(
            reported.contains(message),
            "{input:?} reports `{message}`, got `{reported}`"
        );
    }
}

#[test]
fn scalars_without_a_colon_and_empty_keys_are_distinct_from_headers() {
    assert_eq!(json_of("items[2]"), json!("items[2]"));
    assert_eq!(json_of("[1]:\n  - [0]"), json!(["[0]"]));
    assert_eq!(json_of(": 1"), json!({"": 1}));
}

#[test]
fn reports_the_line_the_error_occurred_on() {
    let failure = Value::parse_toon("a: 1\nb: 2\nc[2]: x\n").expect_err("length mismatch");

    assert_eq!(failure.line(), 3);
    // message() is the fixed category; Display spells out the counts.
    assert_eq!(failure.message(), "array count mismatch");
    assert_eq!(
        failure.to_string(),
        "line 3: expected 2 inline-form values, but got 1"
    );
    assert_eq!(
        failure.detail(),
        "expected 2 inline-form values, but got 1"
    );
}

#[test]
fn blank_lines_are_ignored_outside_arrays() {
    assert_eq!(json_of("a: 1\n\nb: 2\n"), json!({"a": 1, "b": 2}));
    assert_eq!(
        json_of("a:\n  b: 1\n\n  c: 2\n"),
        json!({"a": {"b": 1, "c": 2}})
    );
    assert_eq!(
        json_of("items[1]:\n  - a\n\nb: 2\n"),
        json!({"items": ["a"], "b": 2})
    );
    // A whitespace-only line is blank even at an off-grid column.
    assert_eq!(json_of("a: 1\n   \nb: 2\n"), json!({"a": 1, "b": 2}));
}

#[test]
fn a_quoted_colon_keeps_a_tabular_row_from_reading_as_a_field() {
    assert_eq!(
        json_of("links[1]{id,url}:\n  1,\"http://a:b\"\n"),
        json!({"links": [{"id": 1, "url": "http://a:b"}]})
    );
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

#[test]
fn canonicalizes_numbers_on_the_way_in_and_back_out() {
    let cases = [
        ("1.5000", json!(1.5), "1.5"),
        ("-1E+03", json!(-1000), "-1000"),
        ("2.5e2", json!(250), "250"),
        ("-0", json!(0), "0"),
        ("-0.0", json!(0), "0"),
        ("0e1", json!(0), "0"),
        ("1e6", json!(1000000), "1000000"),
        ("1e-6", json!(1e-6), "0.000001"),
        (
            "9007199254740992",
            json!(9007199254740992i64),
            "9007199254740992",
        ),
        (
            "0.3333333333333333",
            json!(0.3333333333333333),
            "0.3333333333333333",
        ),
    ];

    for (token, expected, canonical) in cases {
        let input = format!("v: {token}");
        assert_eq!(json_of(&input), json!({"v": expected}), "decoding {token}");
        assert_eq!(
            parse(&input).to_canonical_toon(),
            format!("v: {canonical}"),
            "re-encoding {token}"
        );
    }
}

#[test]
fn leading_zero_tokens_decode_as_strings_and_are_quoted_on_the_way_out() {
    assert_eq!(
        json_of("nums[4]: 05,007,-05,0123"),
        json!({"nums": ["05", "007", "-05", "0123"]})
    );
    assert_eq!(
        parse("nums[1]: 05").to_canonical_toon(),
        "nums[1]: \"05\""
    );
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

#[test]
fn quotes_only_the_strings_the_spec_requires() {
    let bare = [
        "hello",
        "Ada_99",
        "hello 👋 world",
        "café",
        "你好",
        "a,b is fine inside a row cell only when the delimiter differs",
    ];
    for value in bare {
        let encoded = Value::String(value.to_owned()).to_canonical_toon();
        // Only the comma case needs quoting as an object value, so check the
        // ones with no structural character at all.
        if !value.contains(',') {
            assert_eq!(encoded, value, "{value:?} needs no quotes");
        }
    }

    let quoted = [
        ("", "\"\""),
        (" padded ", "\" padded \""),
        ("true", "\"true\""),
        ("null", "\"null\""),
        ("42", "\"42\""),
        ("1e-6", "\"1e-6\""),
        ("05", "\"05\""),
        ("a:b", "\"a:b\""),
        ("a,b", "\"a,b\""),
        ("[test]", "\"[test]\""),
        ("{key}", "\"{key}\""),
        ("-", "\"-\""),
        ("- item", "\"- item\""),
        ("say \"hi\"", "\"say \\\"hi\\\"\""),
        ("C:\\path", "\"C:\\\\path\""),
        ("line1\nline2", "\"line1\\nline2\""),
        ("tab\there", "\"tab\\there\""),
        ("return\rhere", "\"return\\rhere\""),
        ("a\u{0004}b", "\"a\\u0004b\""),
    ];
    for (value, expected) in quoted {
        assert_eq!(
            Value::String(value.to_owned()).to_canonical_toon(),
            expected,
            "{value:?} is quoted"
        );
    }
}

#[test]
fn a_trailing_decimal_point_is_not_numeric_like_and_needs_no_quotes() {
    // "1." fails the digits-after-the-dot check the numeric-like scan uses to
    // decide quoting, so unlike "1e-6" or "05" it is written bare. It still
    // round-trips as a string, since the decoder's own number grammar (§4)
    // requires digits after the dot too.
    assert_eq!(Value::String("1.".to_owned()).to_canonical_toon(), "1.");
    assert_eq!(json_of("v: 1.\n"), json!({"v": "1."}));
}

#[test]
fn quotes_only_the_keys_the_spec_requires() {
    let cases = [
        (json!({"user.name": 1}), "user.name: 1"),
        (json!({"_private": 1}), "_private: 1"),
        (json!({"order:id": 1}), "\"order:id\": 1"),
        (json!({"a,b": 1}), "\"a,b\": 1"),
        (json!({"full name": 1}), "\"full name\": 1"),
        (json!({"-lead": 1}), "\"-lead\": 1"),
        (json!({"123": 1}), "\"123\": 1"),
        (json!({"": 1}), "\"\": 1"),
        (json!({"[index]": 1}), "\"[index]\": 1"),
    ];

    for (input, expected) in cases {
        assert_eq!(Value::from_json_value(input).to_canonical_toon(), expected);
    }
}

/// Every shape an array can take on the way out, and each one has to read back.
#[test]
fn encodes_and_reparses_every_array_shape() {
    let cases = [
        (json!({"a": []}), "a: []"),
        (json!({"a": [1, 2]}), "a[2]: 1,2"),
        (
            json!({"a": [{"id": 1}, {"id": 2}]}),
            "a[2]{id}:\n  1\n  2",
        ),
        // Key order differs between rows, so the header order wins.
        (
            json!({"a": [{"id": 1, "n": "x"}, {"n": "y", "id": 2}]}),
            "a[2]{id,n}:\n  1,x\n  2,y",
        ),
        // A differing key set falls back to the expanded list.
        (
            json!({"a": [{"id": 1}, {"other": 2}]}),
            "a[2]:\n  - id: 1\n  - other: 2",
        ),
        // A nested value in any row disqualifies the tabular form.
        (
            json!({"a": [{"id": 1}, {"id": {"n": 2}}]}),
            "a[2]:\n  - id: 1\n  - id:\n      n: 2",
        ),
        // An empty object anywhere disqualifies it too, and encodes bare.
        (json!({"a": [{}, {}]}), "a[2]:\n  -\n  -"),
        // Mixed element kinds.
        (
            json!({"a": [1, {"k": 1}, "t"]}),
            "a[3]:\n  - 1\n  - k: 1\n  - t",
        ),
        // Arrays of arrays, including the empty inner array's [0] form.
        (
            json!({"a": [[1, 2], []]}),
            "a[2]:\n  - [2]: 1,2\n  - [0]:",
        ),
        // A nested array of objects uses the expanded list under the hyphen.
        (
            json!({"a": [[{"id": 1}, {"id": 2}]]}),
            "a[1]:\n  - [2]:\n    - id: 1\n    - id: 2",
        ),
        // A tabular array as a list item's first field: header on the hyphen
        // line, rows two levels under it, siblings one level under it (§10).
        (
            json!({"a": [{"u": [{"id": 1}, {"id": 2}], "s": "ok"}]}),
            "a[1]:\n  - u[2]{id}:\n      1\n      2\n    s: ok",
        ),
        // An empty array on the hyphen line.
        (
            json!({"a": [{"d": [], "n": "x"}]}),
            "a[1]:\n  - d: []\n    n: x",
        ),
        // Root arrays, with and without a key.
        (json!([]), "[]"),
        (json!([1, 2]), "[2]: 1,2"),
        (json!([{"id": 1}]), "[1]{id}:\n  1"),
    ];

    for (input, expected) in cases {
        let value = Value::from_json_value(input.clone());
        let encoded = value.to_canonical_toon();

        assert_eq!(encoded, expected, "encoding {input}");
        assert_eq!(
            Value::parse_toon(&encoded)
                .unwrap_or_else(|error| panic!("re-read {encoded:?}: {error}"))
                .to_json_value(),
            input,
            "round trip for {input}"
        );
    }
}

#[test]
fn encodes_objects_and_scalars() {
    assert_eq!(Value::from_json_value(json!({})).to_canonical_toon(), "");
    assert_eq!(
        Value::from_json_value(json!({"user": {}})).to_canonical_toon(),
        "user:"
    );
    assert_eq!(
        Value::from_json_value(json!({"a": {"b": {"c": "deep"}}})).to_canonical_toon(),
        "a:\n  b:\n    c: deep"
    );
    assert_eq!(Value::Bool(true).to_canonical_toon(), "true");
    assert_eq!(Value::Bool(false).to_canonical_toon(), "false");
    assert_eq!(Value::Null.to_canonical_toon(), "null");
}

#[test]
fn v4_api_covers_strings_readers_events_options_and_positioned_errors() {
    use reddb_io_toon::{
        decode, decode_event_reader, decode_with_options, encode, encode_with_options,
        DecodeOptions, EncodeOptions, ToonEvent,
    };

    let input = "# people by handle\npeople[1:]{first,last}:\n  ada: Ada,Lovelace\n";
    let expected = json!({"people": {"ada": {"first": "Ada", "last": "Lovelace"}}});
    assert_eq!(decode(input).expect("string decode").to_json_value(), expected);
    assert_eq!(
        reddb_io_toon::decode_reader(lines(input.as_bytes()))
            .expect("BufRead decode")
            .to_json_value(),
        expected
    );
    assert_eq!(
        decode_with_options(input, &DecodeOptions::default())
            .expect("option decode")
            .to_json_value(),
        expected
    );

    let events = decode_event_reader(lines(b"answer: 42\n"), &DecodeOptions::default())
        .collect::<Result<Vec<_>, _>>()
        .expect("event iteration");
    assert!(matches!(events.first(), Some(ToonEvent::StartObject { line: 1 })));
    assert!(matches!(events.last(), Some(ToonEvent::EndObject { line: 1 })));

    let value = Value::from_json_value(json!({
        "people": {
            "ada": {"first": "Ada", "last": "Lovelace"},
            "grace": {"first": "Grace", "last": "Hopper"}
        }
    }));
    let expected_wire =
        "people[2:]{first,last}:\n  ada: Ada,Lovelace\n  grace: Grace,Hopper";
    assert_eq!(encode(&value).expect("canonical encode"), expected_wire);
    assert_eq!(
        encode_with_options(&value, EncodeOptions::default()).expect("option encode"),
        expected_wire
    );

    let error = decode("items[2]: one\ntrailing: true\n").expect_err("invalid count");
    assert_eq!(error.line(), 1);
    assert_eq!(error.reason(), "array count mismatch");
}

#[test]
fn every_model_method_uses_the_canonical_codec() {
    use reddb_io_toon::EncodeOptions;

    let value = Value::from_json_value(json!({
        "people": {
            "ada": {"first": "Ada", "last": "Lovelace"},
            "grace": {"first": "Grace", "last": "Hopper"}
        }
    }));
    let canonical = "people[2:]{first,last}:\n  ada: Ada,Lovelace\n  grace: Grace,Hopper";

    // The convenience method and the option-taking method are the same codec.
    assert_eq!(value.to_canonical_toon(), canonical);
    assert_eq!(value.to_toon_with_options(EncodeOptions::default()), canonical);

    // A dotted key is one literal key on the way in and on the way out; the
    // pre-v4 engine that split it into a nested object is gone.
    let dotted = "user.name: Ada\n";
    assert_eq!(
        Value::parse_toon(dotted).expect("parse").to_json_value(),
        json!({"user.name": "Ada"})
    );
    assert_eq!(
        Value::parse_with_options(dotted, &DecodeOptions::default())
            .expect("parse with options")
            .to_json_value(),
        json!({"user.name": "Ada"})
    );
}

// ---------------------------------------------------------------------------
// Value, Array and Document accessors
// ---------------------------------------------------------------------------

/// A comma inside a quoted nested field name is content: it must not switch a
/// tab or pipe header over to comma-separated fields. Found by the round-trip
/// oracle in the differential fuzzer.
#[test]
fn quoted_commas_in_nested_field_names_keep_the_active_delimiter() {
    let value = Value::from_json_value(json!([{"comma,value": {"q\"k": {" ": 0}, " ": true}}]));
    for delimiter in [',', '\t', '|'] {
        let options = EncodeOptions {
            delimiter,
            ..EncodeOptions::default()
        };
        let wire = reddb_io_toon::encode_with_options(&value, options).expect("encode");
        assert_eq!(
            reddb_io_toon::decode(&wire).expect("decode").to_json_value(),
            value.to_json_value(),
            "{delimiter:?} header {wire:?}"
        );
    }
}

#[test]
fn oversized_counts_preserve_events_and_distinguish_the_native_boundary() {
    use reddb_io_toon::{decode_iter_with_options, decode_with_options, ErrorKind, ToonEvent};

    let max = usize::MAX;
    let larger = (max as u128) + 1;
    let wire = format!("[{larger}]: 1,2");
    let tolerant = DecodeOptions {
        strict: false,
        ..DecodeOptions::default()
    };
    let events = decode_iter_with_options(&wire, &tolerant)
        .collect::<Result<Vec<_>, _>>()
        .expect("advisory count");
    assert_eq!(events[0], ToonEvent::StartArray { length: max, line: 1 });
    assert_eq!(events[3], ToonEvent::EndArray { line: 1 });
    assert_eq!(reddb_io_toon::build_value_from_events(&events).to_json_value(), json!([1, 2]));

    for strict in [false, true] {
        for limit in [1, max] {
            let options = DecodeOptions {
                strict,
                max_array_length: limit,
                ..DecodeOptions::default()
            };
            let input = format!("outer:\n  m[{larger}:]{{v}}:\n    k: 1");
            let error = decode_with_options(&input, &options).expect_err("above the configured limit");
            assert_eq!(error.kind(), ErrorKind::InputLimit);
            assert_eq!(error.limit(), Some(limit));
            assert_eq!(error.line(), 2);
            let mut iter = decode_iter_with_options(&wire, &options);
            assert_eq!(iter.next().unwrap().unwrap_err().kind(), ErrorKind::InputLimit);
            assert!(iter.next().is_none());
        }
    }
    let exact = format!("[{max}]: 1");
    let bounded = DecodeOptions { max_array_length: max, ..tolerant };
    assert_eq!(decode_with_options(&exact, &bounded).unwrap().to_json_value(), json!([1]));
    assert_eq!(reddb_io_toon::detect_truncation(&exact).declared, Some(max));
}

#[test]
fn oversized_counts_use_normal_mismatch_and_truncation_reporting() {
    use reddb_io_toon::{decode, detect_truncation, ErrorKind, TruncationKind};

    let n = "9".repeat(4096);
    for (wire, line, actual) in [
        (format!("a[{n}]: 1"), 1, 1),
        (format!("[{n}]:"), 1, 0),
        (format!("[{n}]:\n  - a\n  - b"), 3, 2),
        (format!("[{n}]{{x}}:\n  1"), 2, 1),
        (format!("[{n}:]{{x}}:\n  k: 1"), 2, 1),
        (format!("[{n}]{{p{{x,y}}}}:\n  1,2"), 2, 1),
    ] {
        let error = decode(&wire).expect_err("unmet declaration");
        assert_eq!(error.kind(), ErrorKind::LengthMismatch);
        assert_eq!(error.line(), line);
        assert!(error.detail().contains(&format!("but got {actual}")));
        let report = detect_truncation(&wire);
        assert_eq!(report.kind, TruncationKind::ArrayLengthMismatch);
        assert_eq!(report.line, Some(line));
        assert_eq!(report.declared, None);
        assert_eq!(report.actual, Some(actual));
    }
}

#[test]
fn oversized_counts_are_advisory_only_for_well_formed_headers() {
    use reddb_io_toon::{decode_reader_with_options, decode_with_options, ErrorKind};

    let n = "9".repeat(4096);
    let options = DecodeOptions { strict: false, ..DecodeOptions::default() };
    let wire = format!("a[{n}]{{p{{x,y}}}}:\n  1,2\n  3,4\nb[{n}]: 5");
    let value = decode_reader_with_options(io::Cursor::new(wire.as_bytes()), &options).unwrap();
    assert_eq!(
        value.to_json_value(),
        json!({"a":[{"p":{"x":1,"y":2}},{"p":{"x":3,"y":4}}],"b":[5]})
    );
    assert!(detect_truncation_with_options(&wire, &options).complete);
    for bad in [format!("{n}x"), format!("0{n}"), format!("+{n}"), format!("-{n}")] {
        let error = decode_with_options(&format!("a[{bad}]: 1"), &options).unwrap_err();
        assert_eq!(error.kind(), ErrorKind::Syntax);
    }
}

/// Limits for untrusted input: total bytes, a declared array length, and the
/// keys of one object or tabular field list. `0` leaves each unlimited.
#[test]
fn decode_limits_bound_bytes_declared_lengths_and_keys() {
    use reddb_io_toon::{decode_reader_with_options, decode_with_options, ErrorKind};

    let limited = |max_input_bytes, max_array_length, max_keys| DecodeOptions {
        max_input_bytes,
        max_array_length,
        max_keys,
        ..DecodeOptions::default()
    };

    assert!(decode_with_options("a: 1\nb: 2", &limited(9, 0, 0)).is_ok());
    let bytes = decode_with_options("a: 1\nb: 2", &limited(8, 0, 0)).expect_err("too long");
    assert_eq!(bytes.kind(), ErrorKind::InputLimit);
    assert_eq!(bytes.limit(), Some(8));
    assert_eq!(bytes.to_string(), "line 1: input exceeds maxInputBytes (8)");
    let reader = decode_reader_with_options(std::io::Cursor::new(b"a: 1\nb: 2"), &limited(8, 0, 0))
        .expect_err("reader is capped too");
    assert_eq!(reader.kind(), ErrorKind::InputLimit);

    assert!(decode_with_options("a[3]: 1,2,3", &limited(0, 3, 0)).is_ok());
    let length = decode_with_options("a[4294967296]: 1", &limited(0, 1000, 0)).expect_err("declared length");
    assert_eq!(length.to_string(), "line 1: array length exceeds maxArrayLength (1000)");

    assert!(decode_with_options("a: 1\nb:\n  c: 1\n  d: 2", &limited(0, 0, 2)).is_ok());
    let keys = decode_with_options("a: 1\nb: 2\nc: 3", &limited(0, 0, 2)).expect_err("keys");
    assert_eq!(keys.to_string(), "line 3: object exceeds maxKeys (2)");
    let fields = decode_with_options("r[1]{a,b,c}:\n  1,2,3", &limited(0, 0, 2)).expect_err("fields");
    assert_eq!(fields.kind(), ErrorKind::InputLimit);
    assert_eq!(fields.line(), 1);
}

/// Errors carry a coarse kind shared with the TypeScript decoder and, for
/// indentation, the column where the line went wrong.
#[test]
fn tolerant_scope_recovery_retains_source_positions_and_depth_limits() {
    use reddb_io_toon::ErrorKind;

    let options = DecodeOptions {
        strict: false,
        max_depth: 2,
        ..DecodeOptions::default()
    };
    let gap = Value::parse_with_options("a:\n    x: 1\n\t \t\t\n\tb: 2", &options)
        .expect_err("intermediate dedent");
    assert_eq!(gap.kind(), ErrorKind::Indentation);
    assert_eq!(gap.line(), 4);
    assert_eq!(gap.column(), Some(2));
    let limit = Value::parse_with_options("a:\n      x: 1", &options).expect_err("physical depth");
    assert_eq!(limit.kind(), ErrorKind::DepthLimit);
    assert_eq!(limit.line(), 2);
}

#[test]
fn decode_errors_report_a_kind_and_an_indentation_column() {
    use reddb_io_toon::{decode, ErrorKind};

    let indentation = decode("a:\n   b: 1").expect_err("three spaces");
    assert_eq!(indentation.kind(), ErrorKind::Indentation);
    assert_eq!(indentation.kind().as_str(), "indentation");
    assert_eq!(indentation.column(), Some(4));

    let tab = decode("a:\n \tb: 1").expect_err("tab");
    assert_eq!(tab.column(), Some(2));

    let mismatch = decode("items[2]: one").expect_err("count");
    assert_eq!(mismatch.kind(), ErrorKind::LengthMismatch);
    assert_eq!(mismatch.column(), None);

    assert_eq!(decode("a: 1\na: 2").expect_err("dup").kind(), ErrorKind::DuplicateKey);
    assert_eq!(decode("v: \"open").expect_err("quote").kind(), ErrorKind::Syntax);
}

/// The typed serde bridge honours serde attributes, reports each failure
/// source distinctly, and applies decoder options such as input limits.
#[test]
fn serde_bridge_round_trips_typed_values() {
    use reddb_io_toon::{from_str, from_str_with_options, to_string, SerdeError};
    use serde::{Deserialize, Serialize};

    #[derive(Serialize, Deserialize, Debug, PartialEq)]
    struct Order {
        #[serde(rename = "orderId")]
        id: u64,
        items: Vec<Item>,
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    }

    #[derive(Serialize, Deserialize, Debug, PartialEq)]
    struct Item {
        sku: String,
        qty: u32,
    }

    let order = Order {
        id: 7,
        items: vec![
            Item { sku: "A1".into(), qty: 2 },
            Item { sku: "B2".into(), qty: 1 },
        ],
        note: None,
    };
    let toon = to_string(&order).expect("encode");
    assert_eq!(toon, "orderId: 7\nitems[2]{sku,qty}:\n  A1,2\n  B2,1");
    assert_eq!(from_str::<Order>(&toon).expect("decode"), order);

    assert!(matches!(from_str::<Order>("items[2]: 1"), Err(SerdeError::Decode(_))));
    assert!(matches!(from_str::<Order>("orderId: seven"), Err(SerdeError::Data(_))));

    let limited = DecodeOptions {
        max_keys: 1,
        ..DecodeOptions::default()
    };
    let error = from_str_with_options::<Order>(&toon, &limited).expect_err("limited");
    assert_eq!(error.to_string(), "line 2: object exceeds maxKeys (1)");
}

/// A document nested past `max_depth` is a typed error from every entry point,
/// even on a thread with the 2 MiB default stack: the grammar runs on the
/// decoder's own stack, so hostile input cannot abort the process.
#[test]
fn deep_documents_error_instead_of_overflowing_small_stacks() {
    let mut deep = String::new();
    for depth in 0..1_200 {
        deep.push_str(&"  ".repeat(depth));
        deep.push_str("a:\n");
    }
    let outcome = std::thread::Builder::new()
        .stack_size(2 * 1024 * 1024)
        .spawn(move || {
            let decoded = reddb_io_toon::decode(&deep).expect_err("too deep");
            let (_, streamed) = reddb_io_toon::decode_events(&deep, &DecodeOptions::default());
            let report = reddb_io_toon::detect_truncation(&deep);
            (decoded.kind(), streamed.map(|error| error.kind()), report.complete)
        })
        .expect("spawn")
        .join()
        .expect("no stack overflow");
    assert_eq!(outcome.0, reddb_io_toon::ErrorKind::DepthLimit);
    assert_eq!(outcome.1, Some(reddb_io_toon::ErrorKind::DepthLimit));
    assert!(!outcome.2);
}

/// JSON text keeps integers of any size: a document with one beyond `u64`
/// takes the lossless reader, with serde_json's duplicate-key semantics (last
/// value, first position) and error messages.
#[test]
fn json_text_keeps_integers_beyond_u64() {
    let value = Value::from_json_str(
        r#"{"a": 1000000000000000000000000000001, "b": [-99999999999999999999999, 1.5], "a": 2, "c": 18446744073709551616}"#,
    )
    .expect("valid JSON");
    assert_eq!(
        reddb_io_toon::encode(&value).expect("encode"),
        "a: 2\nb[2]: -99999999999999999999999,1.5\nc: 18446744073709551616"
    );
    let big = Value::from_json_str("[100000000000000000000000000000]").expect("valid JSON");
    assert_eq!(reddb_io_toon::encode(&big).expect("encode"), "[1]: 100000000000000000000000000000");

    for (input, message) in [
        ("[1e309, 100000000000000000000]", "number out of range"),
        ("{\"a\":100000000000000000000", "EOF while parsing an object"),
        ("[.5, 100000000000000000000]", "expected value"),
    ] {
        let error = Value::from_json_str(input).expect_err(input).to_string();
        assert!(error.contains(message), "{input}: {error}");
    }
}

/// Decimals keep their precision too: a token with more digits than an f64
/// holds is canonicalized in exact decimal arithmetic, while one with shortest
/// round-trip digits prints exactly as JavaScript prints it.
#[test]
fn decimals_keep_their_precision_and_their_javascript_layout() {
    let value = Value::from_json_str(
        r#"{"a": 9007199254740993.0, "b": 0.1000000000000000055511151231257827, "c": 1000000000000000000000000000001.00, "d": 0.30000000000000004, "e": 1.5e-7, "f": 1e21}"#,
    )
    .expect("valid JSON");
    assert_eq!(
        reddb_io_toon::encode(&value).expect("encode"),
        "a: 9007199254740993\nb: 0.1000000000000000055511151231257827\nc: 1.000000000000000000000000000001e+30\nd: 0.30000000000000004\ne: 1.5e-7\nf: 1e+21"
    );
}
