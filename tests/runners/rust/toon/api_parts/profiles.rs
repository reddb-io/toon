use reddb_io_toon::{
    build_value_from_events, decode_iter_with_options, decode_reader_with_options,
    decode_with_options, detect_truncation_with_options, encode, encode_with_options,
    DecodeOptions, EncodeOptions, ToonProfile, ToonlCursor, ToonlReader, Value,
};
use serde_json::Value as Json;

#[test]
fn profiles_cover_document_reader_event_and_truncation_apis() {
    let cases: Vec<Json> =
        serde_json::from_str(include_str!("../../../../corpus/profiles.json")).unwrap();
    assert_eq!(DecodeOptions::default().profile, ToonProfile::RedDb);
    assert_eq!(EncodeOptions::default().profile, ToonProfile::RedDb);
    for case in cases {
        let input = case["input"].as_str().unwrap();
        for profile in ["canonical", "reddb"] {
            for strict in [true, false] {
                let options = DecodeOptions {
                    profile: profile.parse().unwrap(),
                    strict,
                    ..Default::default()
                };
                let expected = &case[profile];
                let value = decode_with_options(input, &options);
                let buffered = decode_reader_with_options(input.as_bytes(), &options);
                let events =
                    decode_iter_with_options(input, &options).collect::<Result<Vec<_>, _>>();
                let report = detect_truncation_with_options(input, &options);
                assert_eq!(report.complete, !expected.is_null(), "{profile} {input}");
                if expected.is_null() {
                    assert!(value.is_err() && buffered.is_err() && events.is_err());
                } else {
                    for result in [
                        value.unwrap(),
                        buffered.unwrap(),
                        build_value_from_events(&events.unwrap()),
                    ] {
                        assert_eq!(&result.to_json_value(), expected, "{profile} {input}");
                    }
                }
            }
        }
    }
}

#[test]
fn canonical_suppresses_extension_flags_and_reddb_reads_archived_wire() {
    let options = EncodeOptions {
        profile: ToonProfile::Canonical,
        primitive_array_columns: true,
        object_array_columns: true,
        cyclic_discriminated_arrays: true,
        ..Default::default()
    };
    let read = DecodeOptions {
        cyclic_discriminated_arrays: true,
        ..Default::default()
    };
    let canonical = DecodeOptions {
        profile: ToonProfile::Canonical,
        ..read.clone()
    };
    for corpus in [
        include_str!("../../../../corpus/wire-efficiency/primitive-array-columns.json"),
        include_str!("../../../../corpus/wire-efficiency/object-array-columns.json"),
        include_str!("../../../../corpus/wire-efficiency/cyclic-discriminated-arrays.json"),
    ] {
        let fixtures: Json = serde_json::from_str(corpus).unwrap();
        for case in fixtures["cases"].as_array().unwrap() {
            let input = case["input"].as_str().unwrap();
            let value = Value::from_json_value(case["expected"].clone());
            assert_eq!(
                decode_with_options(input, &read).unwrap().to_json_value(),
                case["expected"]
            );
            let wire = encode_with_options(&value, options).unwrap();
            assert_eq!(wire, encode(&value).unwrap());
            assert_eq!(
                decode_with_options(&wire, &canonical)
                    .unwrap()
                    .to_json_value(),
                case["expected"]
            );
            if let Some(literal) = case.get("canonicalLiteral") {
                assert_eq!(
                    &decode_with_options(input, &canonical)
                        .unwrap()
                        .to_json_value(),
                    literal
                );
            }
        }
    }
}

#[test]
fn toonl_profiles_preserve_order_and_single_header_resume() {
    let mut tagged = "[]<a>{seq,kind}:\n[]<b>{seq,kind}:\n".to_owned();
    let mut single = "[]{seq,kind}:\n".to_owned();
    for seq in 0..120 {
        let kind = if seq % 2 == 0 { "a" } else { "b" };
        let row = format!("{seq},{kind}\n");
        tagged.push_str(&format!("{kind}:{row}"));
        single.push_str(&row);
    }
    single.push_str("[=120]\n");
    let ordered = ToonlReader::new(tagged.as_bytes())
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(ordered.len(), 120);
    let mut reader = ToonlReader::new(single.as_bytes());
    let mut resumed = reader
        .by_ref()
        .take(57)
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let cursor = ToonlCursor::from_json_str(&reader.cursor().unwrap().to_json_string()).unwrap();
    for row in ToonlReader::resume_from_bytes(single.as_bytes(), cursor).unwrap() {
        resumed.push(row.unwrap());
    }
    assert_eq!(resumed, ordered);
    tagged.push_str("a:120");
    let mut broken = ToonlReader::new(tagged.as_bytes());
    for expected in ordered {
        assert_eq!(broken.next().unwrap().unwrap(), expected);
    }
    assert!(broken.next().unwrap().is_err());
}
