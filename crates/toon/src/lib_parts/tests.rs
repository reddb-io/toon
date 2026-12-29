#[cfg(test)]
mod tests {
    use super::{Document, EncodeOptions, Value};

    #[test]
    fn decoder_keeps_shallow_work_local_and_isolates_deep_grammar() {
        let thread = || std::thread::current().id();
        let here = thread();
        let message = format!("result:\n  text: \"{}\"\nid: 23", "a\\n".repeat(8192));
        assert_eq!(super::on_decoder_stack(&message, 0, thread), here);
        assert_ne!(super::on_decoder_stack(&message, 4, thread), here);
        for marker in ["\n", "[", "{"] {
            assert_ne!(super::on_decoder_stack(&marker.repeat(48), 0, thread), here);
        }
    }

    #[test]
    fn consuming_json_conversion_moves_keys_and_strings_and_preserves_values() {
        let value = Value::from_json_value(serde_json::json!({
            "text": "r\u{e9}cit\n\u{1f980}",
            "items": [null, true, {"key": "a:b"}, [], {}]
        }));
        let (key, Value::String(text)) = value.as_object().unwrap().entries().next().unwrap() else {
            panic!("expected the first field to be text");
        };
        let pointers = (key.as_ptr(), text.as_ptr());
        let expected = value.to_json_value();
        let actual = value.into_json_value();
        assert_eq!(actual.to_string(), expected.to_string());
        let (key, text) = actual.as_object().unwrap().iter().next().unwrap();
        assert_eq!((key.as_ptr(), text.as_str().unwrap().as_ptr()), pointers);

        for raw in ["-0", "2.5e-3", "9007199254740991000000", "invalid"] {
            let number = Value::Number(raw.into());
            assert_eq!(number.to_json_value(), number.into_json_value());
        }
    }

    #[test]
    fn escapes_mixed_ascii_controls_without_changing_unicode_boundaries() {
        let text = format!("a\u{100}{}\"\\\u{1f980}", (0..32).map(char::from).collect::<String>());
        let value = Value::String(text);
        let encoded = super::encode(&value).unwrap();
        assert!(encoded.contains("\\u0000\\u0001"));
        assert!(encoded.contains("\\u000f\\u0010"));
        assert!(encoded.ends_with("\\u001f\\\"\\\\\u{1f980}\""));
        assert_eq!(super::decode(&encoded).unwrap(), value);
    }

    #[test]
    fn parses_flat_fields_and_serializes_canonical_toon() {
        let document = Document::parse("name : Ada\nactive: true\ncount: 3\n").unwrap();

        assert_eq!(
            document.to_canonical_toon(),
            "name: Ada\nactive: true\ncount: 3"
        );
    }

    #[test]
    fn returns_top_level_value_by_name() {
        let document = Document::parse("name: Ada\n").unwrap();

        assert_eq!(
            document.get("name").unwrap().to_canonical_toon(),
            "Ada".to_owned()
        );
    }

    #[test]
    fn parses_nested_objects() {
        let document = Document::parse("person:\n  address:\n    city: London\n").unwrap();

        let person = document.get("person").and_then(Value::as_object).unwrap();
        let address = person.get("address").and_then(Value::as_object).unwrap();

        assert_eq!(
            address.get("city").unwrap().to_canonical_toon(),
            "London".to_owned()
        );
    }

    #[test]
    fn rejects_scalar_children() {
        let error = Document::parse("person: Ada\n  city: London\n").unwrap_err();

        assert_eq!(error.line(), 2);
        assert_eq!(error.message(), "over-indented line");
    }

    #[test]
    fn parses_inline_list_arrays_and_serializes_canonical_toon() {
        let document = Document::parse("tags[3]: admin,ops,dev\n").unwrap();

        assert_eq!(document.to_canonical_toon(), "tags[3]: admin,ops,dev");
    }

    #[test]
    fn parses_tabular_arrays_and_serializes_canonical_toon() {
        let document =
            Document::parse("users[2]{id,name,active}:\n  1,Ada,true\n  2,\"Bob Smith\",false\n")
                .unwrap();

        assert_eq!(
            document.to_canonical_toon(),
            "users[2]{id,name,active}:\n  1,Ada,true\n  2,Bob Smith,false"
        );
    }

    #[test]
    fn parses_nested_tabular_headers() {
        let document = Document::parse(
            "orders[2]{id,customer{name,country},total}:\n  1,Ada,UK,10.5\n  2,Bob,US,20\n",
        )
        .unwrap();

        assert_eq!(
            document.to_json_value(),
            serde_json::json!({
                "orders": [
                    { "id": 1, "customer": { "name": "Ada", "country": "UK" }, "total": 10.5 },
                    { "id": 2, "customer": { "name": "Bob", "country": "US" }, "total": 20 }
                ]
            })
        );
    }

    #[test]
    fn serializes_nested_tabular_headers_unconditionally() {
        let document = Value::from_json_value(serde_json::json!({
            "orders": [
                { "id": 1, "customer": { "name": "Ada", "country": "UK" }, "total": 10.5 },
                { "id": 2, "customer": { "name": "Bob", "country": "US" }, "total": 20 }
            ]
        }));
        let nested =
            "orders[2]{id,customer{name,country},total}:\n  1,Ada,UK,10.5\n  2,Bob,US,20";
        assert_eq!(document.to_canonical_toon(), nested);
        assert_eq!(document.to_toon_with_options(EncodeOptions::default()), nested);
        assert_eq!(
            Value::parse_toon(nested).unwrap().to_json_value(),
            document.to_json_value()
        );
    }

    #[test]
    fn nested_tabular_serialization_falls_back_on_recursive_shape_mismatch() {
        let document = Value::from_json_value(serde_json::json!({
            "rows": [
                { "id": 1, "point": { "x": 1, "y": 2 } },
                { "id": 2, "point": { "x": 3, "z": 4 } }
            ]
        }));

        assert_eq!(
            document.to_toon_with_options(EncodeOptions::default()),
            "rows[2]:\n  - id: 1\n    point:\n      x: 1\n      y: 2\n  - id: 2\n    point:\n      x: 3\n      z: 4"
        );
    }

    #[test]
    fn nested_tabular_headers_validate_leaf_arity_and_shape() {
        let arity = Document::parse("orders[1]{id,customer{name,country}}:\n  1,Ada\n")
            .expect_err("leaf count controls row arity");
        assert_eq!(arity.line(), 2);
        assert_eq!(arity.message(), "array row length mismatch");

        let empty = Document::parse("orders[1]{id,customer{}}:\n  1\n")
            .expect_err("empty nested groups are invalid");
        assert_eq!(empty.line(), 1);
        assert_eq!(empty.message(), "empty field entry in header");

        let duplicate = Document::parse("orders[1]{customer{name},customer{name}}:\n  Ada,Bob\n")
            .expect_err("duplicate leaf paths are invalid");
        assert_eq!(duplicate.line(), 1);
        assert_eq!(duplicate.message(), "duplicate field name in header");

        let unbalanced = Document::parse("orders[1]{id,customer{name,country}:\n  1,Ada,UK\n")
            .expect_err("unbalanced nested groups are invalid");
        assert_eq!(unbalanced.line(), 1);
        assert_eq!(unbalanced.message(), "malformed tabular header fields");
    }

    #[test]
    fn parses_keyed_map_collapse_rows() {
        let document = Document::parse(
            "people[2:]{first,last,meta{active,score}}:\n  joe: Joe,Schmoe,true,7\n  mary: Mary,Jane,false,9\n",
        )
        .unwrap();

        assert_eq!(
            document.to_json_value(),
            serde_json::json!({
                "people": {
                    "joe": { "first": "Joe", "last": "Schmoe", "meta": { "active": true, "score": 7 } },
                    "mary": { "first": "Mary", "last": "Jane", "meta": { "active": false, "score": 9 } }
                }
            })
        );
    }

    #[test]
    fn serializes_keyed_map_collapse_unconditionally() {
        let document = Value::from_json_value(serde_json::json!({
            "people": {
                "joe": { "first": "Joe", "last": "Schmoe" },
                "mary": { "first": "Mary", "last": "Jane" }
            }
        }));
        let collapsed = "people[2:]{first,last}:\n  joe: Joe,Schmoe\n  mary: Mary,Jane";

        assert_eq!(document.to_canonical_toon(), collapsed);
        assert_eq!(
            document.to_toon_with_options(EncodeOptions::default()),
            collapsed
        );
    }

    #[test]
    fn keyed_map_collapse_falls_back_for_non_uniform_maps() {
        let document = Value::from_json_value(serde_json::json!({
            "people": {
                "joe": { "first": "Joe", "last": "Schmoe" },
                "mary": { "first": "Mary", "role": "admin" }
            }
        }));

        assert_eq!(
            document.to_toon_with_options(EncodeOptions::default()),
            "people:\n  joe:\n    first: Joe\n    last: Schmoe\n  mary:\n    first: Mary\n    role: admin"
        );
    }

    #[test]
    fn treats_leading_plus_tokens_as_strings() {
        // The spec is silent on leading-plus tokens (upstream spec PR #52);
        // the reference implementation keeps them as strings while exponent
        // plus signs stay numeric.
        let document = Document::parse("values[3]: +1,+1.5,+1e2\nexponent: 1e+2\n").unwrap();

        assert_eq!(
            document.to_json_value(),
            serde_json::json!({"values": ["+1", "+1.5", "+1e2"], "exponent": 100})
        );
    }

    #[test]
    fn nested_empty_object_list_items_round_trip_as_bare_hyphen() {
        // The bare `-` marker for an empty object list item applies
        // recursively inside nested expanded arrays, with no trailing space
        // (upstream spec PR #53).
        let input = "items[2]:\n  - [1]:\n    -\n  - [2]:\n    - x\n    -\n";
        let document = Document::parse(input).unwrap();

        assert_eq!(
            document.to_json_value(),
            serde_json::json!({"items": [[{}], ["x", {}]]})
        );
        assert_eq!(document.to_canonical_toon(), input.trim_end());
    }

    #[test]
    fn rejects_array_length_mismatches() {
        let error = Document::parse("tags[2]: admin,ops,dev\n").unwrap_err();

        assert_eq!(error.line(), 1);
        assert_eq!(error.message(), "array count mismatch");
    }

}
