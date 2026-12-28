// ---------------------------------------------------------------------------
// Shape detection
// ---------------------------------------------------------------------------

struct Column<'a> {
    name: &'a str,
    kind: ColumnKind<'a>,
}

enum ColumnKind<'a> {
    Scalar,
    List(char),
    Fixed(usize),
    Nested(Vec<Column<'a>>),
    ChildTable(Vec<Column<'a>>),
}

fn tabular_shape<'a>(rows: &[&'a Value], options: &EncodeOptions) -> Option<Vec<Column<'a>>> {
    if options.object_array_columns {
        if let Some(width) = matrix_column_shape(rows) {
            return Some(vec![Column { name: "values", kind: ColumnKind::Fixed(width) }]);
        }
    }
    object_shape(rows, options)
}

fn object_shape<'a>(rows: &[&'a Value], options: &EncodeOptions) -> Option<Vec<Column<'a>>> {
    let first = rows.first()?.as_object()?;
    if first.is_empty() || !rows.iter().all(|row| row.as_object().is_some_and(|doc| doc.len() == first.len())) {
        return None;
    }
    let mut columns = Vec::with_capacity(first.len());
    for field in &first.fields {
        let cells = rows.iter()
            .map(|row| row.as_object()?.get(&field.key))
            .collect::<Option<Vec<_>>>()?;
        let kind = if cells.iter().all(|cell| cell.is_primitive()) {
            ColumnKind::Scalar
        } else if cells.iter().all(|cell| cell.as_array().is_some()) {
            if options.primitive_array_columns && cells.iter().all(|cell| {
                cell.as_array().unwrap().as_slice().iter().all(Value::is_primitive)
            }) {
                ColumnKind::List(';')
            } else if !options.object_array_columns {
                return None;
            } else if let Some(width) = matrix_column_shape(&cells) {
                ColumnKind::Fixed(width)
            } else {
                let children = cells.iter().flat_map(|v| v.as_array().unwrap().as_slice()).collect::<Vec<_>>();
                ColumnKind::ChildTable(object_shape(&children, options)?)
            }
        } else {
            ColumnKind::Nested(object_shape(&cells, options)?)
        };
        columns.push(Column { name: &field.key, kind });
    }
    Some(columns)
}

fn matrix_column_shape(rows: &[&Value]) -> Option<usize> {
    let width = rows.first()?.as_array()?.len();
    if width == 0 {
        return None;
    }
    for row in rows {
        let values = row.as_array()?.as_slice();
        if values.len() != width || !values.iter().all(Value::is_primitive) {
            return None;
        }
    }
    Some(width)
}

fn primitive_text(value: &Value, delimiter: char) -> String {
    match value {
        Value::Bool(value) => value.to_string(),
        Value::Null => "null".to_owned(),
        Value::Number(value) => canonical_number(value),
        Value::String(value) => canonical_string(value, delimiter),
        Value::Array(_) | Value::Object(_) => unreachable!("not a primitive"),
    }
}

fn canonical_key(value: &str) -> String {
    if is_bare_key(value) {
        value.to_owned()
    } else {
        quote_string(value)
    }
}

/// Unquoted keys must match `^[A-Za-z_][A-Za-z0-9_.]*$` (§7.3).
fn is_bare_key(value: &str) -> bool {
    let mut characters = value.chars();
    characters
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && characters
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '.'))
}

fn canonical_string(value: &str, delimiter: char) -> String {
    if needs_quotes(value, delimiter) {
        quote_string(value)
    } else {
        value.to_owned()
    }
}

/// The §7.2 quoting checklist for the TOONL and cyclic row writers. A leading
/// `#` is quoted so the value never decodes as a comment line (v4.1). This path
/// trims via [`str::trim`], which also trims Unicode whitespace; the document
/// encoder uses the stricter ASCII-only rule in [`canonical_needs_quotes`].
fn needs_quotes(value: &str, delimiter: char) -> bool {
    value.trim() != value || canonical_needs_quotes(value, delimiter)
}

fn quote_string(value: &str) -> String {
    let mut output = String::with_capacity(value.len() + 2);
    quote_into(&mut output, value);
    output
}

fn quote_into(output: &mut String, value: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    output.reserve(value.len() + 2);
    output.push('"');
    let mut start = 0;
    for (index, byte) in value.bytes().enumerate() {
        if byte >= 0x20 && byte != b'"' && byte != b'\\' {
            continue;
        }
        output.push_str(&value[start..index]);
        match byte {
            b'"' => output.push_str("\\\""),
            b'\\' => output.push_str("\\\\"),
            b'\n' => output.push_str("\\n"),
            b'\r' => output.push_str("\\r"),
            b'\t' => output.push_str("\\t"),
            _ => {
                output.push_str("\\u00");
                output.push(char::from(HEX[usize::from(byte >> 4)]));
                output.push(char::from(HEX[usize::from(byte & 15)]));
            }
        }
        start = index + 1;
    }
    output.push_str(&value[start..]);
    output.push('"');
}

// ---------------------------------------------------------------------------
// Lazy-row instrumentation
// ---------------------------------------------------------------------------

