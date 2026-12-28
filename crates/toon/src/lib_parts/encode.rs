// ---------------------------------------------------------------------------
// The TOON v4.4 encoder (issue #210)
// ---------------------------------------------------------------------------
//
// A faithful port of the TypeScript reference encoder (`encode/serialize.ts`,
// `encode/shape.ts`, `encode/replacer.ts`): keyed tabular form, recursive
// nested field groups, and v4.4 quoting are unconditional, with no opt-in flag.
// The output carries no trailing newline and round-trips through the one event
// decoder ([`decode_with_options`]).

/// A path segment handed to an [`EncodeReplacer`], mirroring the TypeScript
/// `(string | number)[]`: object keys arrive as [`PathSegment::Key`] and array
/// indices as [`PathSegment::Index`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PathSegment {
    Key(String),
    Index(usize),
}

/// A JSON-style replacer applied before shape detection and emission, mirroring
/// the second argument of `JSON.stringify`. It is called for the root (with an
/// empty key) and for every descendant. Returning [`None`] omits the entry (the
/// TypeScript `undefined`); at the root [`None`] keeps the original value.
pub type EncodeReplacer<'a> = dyn Fn(&str, &Value, &[PathSegment]) -> Option<Value> + 'a;

/// Options for [`encode_with_options`]. Canonical v4.4 forms are unconditional;
/// the surviving wire-efficiency extensions remain explicit opt-ins.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EncodeOptions {
    /// Canonical syntax suppresses all RedDB extension flags.
    pub profile: ToonProfile,
    /// Active delimiter for array and tabular rows: comma, pipe, or tab.
    pub delimiter: char,
    /// Spaces per indentation level. Must be at least one.
    pub indent_size: usize,
    /// Emit primitive-array columns in otherwise tabular object arrays.
    pub primitive_array_columns: bool,
    /// Emit recursive child tables and fixed-width matrix columns.
    pub object_array_columns: bool,
    /// Emit cyclic discriminated-array wire for repeated event streams.
    pub cyclic_discriminated_arrays: bool,
    /// Maximum nesting depth. `0` disables the guard for trusted input.
    pub max_depth: usize,
}

impl Default for EncodeOptions {
    fn default() -> Self {
        Self {
            profile: ToonProfile::default(),
            delimiter: DOCUMENT_DELIMITER,
            indent_size: DEFAULT_INDENT,
            primitive_array_columns: false,
            object_array_columns: false,
            cyclic_discriminated_arrays: false,
            max_depth: DEFAULT_MAX_DEPTH,
        }
    }
}

/// Encodes a value as TOON v4.4 with explicit options.
pub fn encode_with_options(value: &Value, options: EncodeOptions) -> Result<String, EncodeError> {
    encode_inner(value, options, None)
}

/// Encodes a value after applying a JSON-style replacer, mirroring the TS
/// `encode(input, { replacer })`.
pub fn encode_with_replacer(
    value: &Value,
    options: EncodeOptions,
    replacer: &EncodeReplacer,
) -> Result<String, EncodeError> {
    encode_inner(value, options, Some(replacer))
}

fn encode_inner(
    value: &Value,
    mut options: EncodeOptions,
    replacer: Option<&EncodeReplacer>,
) -> Result<String, EncodeError> {
    validate_encode_delimiter(options.delimiter)?;
    if options.indent_size == 0 {
        return Err(EncodeError {
            message: "invalid indentation",
            max_depth: None,
        });
    }
    if options.profile == ToonProfile::Canonical {
        options.primitive_array_columns = false;
        options.object_array_columns = false;
        options.cyclic_discriminated_arrays = false;
    }
    let replaced = replacer.map(|callback| apply_replacer(value, callback));
    let value = replaced.as_ref().unwrap_or(value);
    if options.max_depth != 0 {
        validate_encode_depth_recursive(value, 0, options.max_depth)?;
    }
    let mut output = String::new();
    if options.cyclic_discriminated_arrays {
        if let Value::Object(document) = value {
            if write_cyclic_discriminated_arrays(
                &mut output,
                document,
                options.delimiter,
                options.max_depth,
            )? {
                output.truncate(output.trim_end_matches('\n').len());
                return Ok(output);
            }
        }
    }
    let mut encoder = DocumentEncoder { options, output };
    encoder.write_value(value, Position::Root, 0);
    Ok(encoder.output)
}

fn validate_encode_depth_recursive(value: &Value, depth: usize, max_depth: usize) -> Result<(), EncodeError> {
    if depth > max_depth {
        return Err(EncodeError {
            message: "maximum nesting depth exceeded",
            max_depth: Some(max_depth),
        });
    }
    match value {
        Value::Object(document) => {
            for field in &document.fields {
                if !field.value.is_primitive() {
                    let child_depth = depth + usize::from(matches!(field.value, Value::Object(_)));
                    validate_encode_depth_recursive(&field.value, child_depth, max_depth)?;
                }
            }
        }
        Value::Array(Array::List(items)) => {
            for item in items.iter().filter(|v| !v.is_primitive()) {
                validate_encode_depth_recursive(item, depth + 1, max_depth)?;
            }
        }
        _ => {}
    }
    Ok(())
}

#[derive(Clone, Copy, PartialEq)]
enum Position<'a> {
    Root,
    Item,
    Field(&'a str),
}

struct DocumentEncoder {
    options: EncodeOptions,
    output: String,
}

impl DocumentEncoder {
    fn next_line(&mut self, depth: usize) {
        self.output.push('\n');
        self.output.extend(std::iter::repeat(' ').take(depth * self.options.indent_size));
    }

    /// The first field of a list item may carry a tabular, primitive-array, or
    /// keyed header on the hyphen line, with its body indented two levels deeper.
    fn write_value(&mut self, value: &Value, position: Position<'_>, depth: usize) {
        if let Position::Field(name) = position {
            self.write_key(name);
        } else if position == Position::Item {
            self.output.push('-');
            if value.as_object().is_some_and(Document::is_empty) {
                return;
            }
            self.output.push(' ');
        }
        let field = matches!(position, Position::Field(_));
        match value {
            Value::Object(document) => {
                if position != Position::Item && document.len() >= 2 {
                    let entries = document.fields.iter().map(|f| (Some(f.key.as_str()), &f.value));
                    if self.write_table(entries, depth, true) {
                        return;
                    }
                }
                if field {
                    self.output.push(':');
                }
                let child_depth = depth + usize::from(position != Position::Root);
                for (index, entry) in document.fields.iter().enumerate() {
                    if field || index > 0 {
                        self.next_line(child_depth);
                    }
                    self.write_value(&entry.value, Position::Field(&entry.key), child_depth);
                }
            }
            Value::Array(Array::List(items)) => {
                if items.is_empty() && position != Position::Item {
                    self.output.push_str(if field { ": []" } else { "[]" });
                    return;
                }
                let inline = items.iter().all(Value::is_primitive);
                if !inline && position != Position::Item
                    && self.write_table(items.iter().map(|v| (None, v)), depth, false)
                {
                    return;
                }
                self.write_header(items.len(), None, false);
                if inline && !items.is_empty() {
                    self.output.push(' ');
                    self.write_cells(items, None);
                } else {
                    for item in items {
                        self.next_line(depth + 1);
                        self.write_value(item, Position::Item, depth + 1);
                    }
                }
            }
            // A document-leading U+FEFF is a byte-order mark the decoder removes
            // (§12), so a root string beginning with one is quoted to keep it.
            Value::String(text) if position == Position::Root && text.starts_with('\u{feff}') => {
                quote_into(&mut self.output, text);
            }
            _ => {
                if field {
                    self.output.push_str(": ");
                }
                self.write_primitive(value, None);
            }
        }
    }

    fn write_header(&mut self, len: usize, columns: Option<&[Column<'_>]>, keyed: bool) {
        let delimiter = self.options.delimiter;
        self.output.push('[');
        self.output.push_str(&len.to_string());
        if keyed {
            self.output.push(':');
        }
        if delimiter != DOCUMENT_DELIMITER {
            self.output.push(delimiter);
        }
        self.output.push(']');
        if let Some(fields) = columns {
            self.write_fields(fields);
        }
        self.output.push(':');
    }

    fn write_fields(&mut self, fields: &[Column<'_>]) {
        self.output.push('{');
        for (i, field) in fields.iter().enumerate() {
            if i != 0 {
                self.output.push(self.options.delimiter);
            }
            self.write_key(field.name);
            match &field.kind {
                ColumnKind::List(sep) => self.output.push_str(&format!("[{sep}]")),
                ColumnKind::Fixed(len) => {
                    let marker = delimiter_prefix_text(self.options.delimiter);
                    self.output.push_str(&format!("[{len}{marker}]"));
                }
                ColumnKind::Nested(children) | ColumnKind::ChildTable(children) => self.write_fields(children),
                ColumnKind::Scalar => {}
            }
        }
        self.output.push('}');
    }

    fn write_table<'a>(
        &mut self,
        rows: impl ExactSizeIterator<Item = (Option<&'a str>, &'a Value)> + Clone,
        depth: usize,
        keyed: bool,
    ) -> bool {
        let values = rows.clone().map(|(_, value)| value).collect::<Vec<_>>();
        let Some(fields) = tabular_shape(&values, &self.options) else {
            return false;
        };
        self.write_header(rows.len(), Some(&fields), keyed);
        for (key, row) in rows {
            self.write_row(row, &fields, depth + 1, key);
        }
        true
    }

    fn write_row(&mut self, row: &Value, fields: &[Column<'_>], depth: usize, key: Option<&str>) {
        self.next_line(depth);
        if let Some(key) = key {
            self.write_key(key);
            self.output.push_str(": ");
        }
        let mut children = Vec::new();
        self.write_columns(row, fields, &mut children);
        for (values, columns) in children {
            for child in values {
                self.write_row(child, columns, depth + 1, None);
            }
        }
    }

    fn write_columns<'a>(
        &mut self,
        row: &'a Value,
        fields: &'a [Column<'a>],
        children: &mut Vec<(&'a [Value], &'a [Column<'a>])>,
    ) {
        for (i, field) in fields.iter().enumerate() {
            if i != 0 {
                self.output.push(self.options.delimiter);
            }
            let cell = match row {
                Value::Object(doc) => doc.get(field.name).expect("validated column"),
                _ => row,
            };
            match &field.kind {
                ColumnKind::Scalar => self.write_primitive(cell, None),
                ColumnKind::Nested(columns) => self.write_columns(cell, columns, children),
                ColumnKind::ChildTable(columns) => {
                    let values = cell.as_array().expect("validated child table").as_slice();
                    self.output.push_str(&values.len().to_string());
                    children.push((values, columns));
                }
                ColumnKind::Fixed(_) => self.write_cells(cell.as_array().unwrap().as_slice(), None),
                ColumnKind::List(sep) => self.write_cells(cell.as_array().unwrap().as_slice(), Some(*sep)),
            }
        }
    }

    fn write_cells(&mut self, values: &[Value], list_delimiter: Option<char>) {
        let active = self.options.delimiter;
        for (i, value) in values.iter().enumerate() {
            if i != 0 {
                self.output.push(list_delimiter.unwrap_or(active));
            }
            self.write_primitive(value, list_delimiter);
        }
    }

    fn write_key(&mut self, name: &str) {
        if is_bare_key(name) {
            self.output.push_str(name);
        } else {
            quote_into(&mut self.output, name);
        }
    }

    /// Like [`primitive_text`], but strings use the canonical v4.4 quoting rule.
    fn write_primitive(&mut self, value: &Value, list_delimiter: Option<char>) {
        let delimiter = self.options.delimiter;
        if let Value::String(text) = value {
            if canonical_needs_quotes(text, delimiter)
                || list_delimiter.is_some_and(|sep| text.contains(sep))
            {
                quote_into(&mut self.output, text);
            } else {
                self.output.push_str(text);
            }
        } else {
            self.output.push_str(&primitive_text(value, delimiter));
        }
    }
}

// ---------------------------------------------------------------------------
// Lexical helpers
// ---------------------------------------------------------------------------

/// The §7.2 quoting checklist as the v4.4 reference encoder applies it:
/// whitespace is tested against ASCII space and tab only (the TS
/// `/^[ \t]|[ \t]$/`), so a value padded with non-ASCII whitespace such as
/// U+00A0 stays bare, and a leading `#` is quoted so it never reads as a comment.
fn canonical_needs_quotes(value: &str, delimiter: char) -> bool {
    value.is_empty()
        || value.starts_with([' ', '\t'])
        || value.ends_with([' ', '\t'])
        || matches!(value, "true" | "false" | "null")
        || is_numeric_like(value)
        || value.bytes().any(|byte| {
            matches!(byte, 0..=31 | b':' | b'"' | b'\\' | b'[' | b']' | b'{' | b'}')
                || (delimiter.is_ascii() && byte == delimiter as u8)
        })
        || (!delimiter.is_ascii() && value.contains(delimiter))
        || value.starts_with('-')
        || value.starts_with('#')
}

// ---------------------------------------------------------------------------
// Replacer
// ---------------------------------------------------------------------------

/// Applies the JSON-style replacer before shape detection and emission,
/// mirroring the TypeScript `applyReplacer`.
fn apply_replacer(root: &Value, replacer: &EncodeReplacer) -> Value {
    match replacer("", root, &[]) {
        None => transform_children(root, replacer, &[]),
        Some(replaced) => transform_children(&replaced, replacer, &[]),
    }
}

fn transform_children(value: &Value, replacer: &EncodeReplacer, path: &[PathSegment]) -> Value {
    match value {
        Value::Array(array) => transform_array(array.as_slice(), replacer, path),
        Value::Object(document) => transform_object(document, replacer, path),
        _ => value.clone(),
    }
}

fn transform_object(document: &Document, replacer: &EncodeReplacer, path: &[PathSegment]) -> Value {
    let mut fields = Vec::new();
    for field in &document.fields {
        let mut child_path = path.to_vec();
        child_path.push(PathSegment::Key(field.key.clone()));
        if let Some(replaced) = replacer(&field.key, &field.value, &child_path) {
            fields.push(Field {
                key: field.key.clone(),
                value: transform_children(&replaced, replacer, &child_path),
            });
        }
    }
    Value::Object(Document { fields })
}

fn transform_array(values: &[Value], replacer: &EncodeReplacer, path: &[PathSegment]) -> Value {
    let mut result = Vec::new();
    for (index, item) in values.iter().enumerate() {
        let mut child_path = path.to_vec();
        child_path.push(PathSegment::Index(index));
        if let Some(replaced) = replacer(&index.to_string(), item, &child_path) {
            result.push(transform_children(&replaced, replacer, &child_path));
        }
    }
    Value::Array(Array::List(result))
}
