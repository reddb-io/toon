use std::collections::{BTreeMap, HashMap};
use std::fmt;
use std::io::{BufRead, Write};

/// TOON syntax for a document. TOONL has a separate record grammar.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ToonProfile {
    /// Use standard TOON fields without RedDB extension markers.
    Canonical,
    /// Preserve historical RedDB input. Encoding extensions remain opt-in.
    #[default]
    RedDb,
}

impl std::str::FromStr for ToonProfile {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "canonical" => Ok(Self::Canonical),
            "reddb" => Ok(Self::RedDb),
            _ => Err("Invalid profile. Expected canonical or reddb"),
        }
    }
}

/// Spaces per indentation level unless [`DecodeOptions::indent`] says otherwise.
pub const DEFAULT_INDENT: usize = 2;

/// Default maximum nesting depth for decoding and fallible encoding.
///
/// A value of `0` in [`DecodeOptions::max_depth`] or [`EncodeOptions::max_depth`]
/// disables the guard for trusted input.
pub const DEFAULT_MAX_DEPTH: usize = 1000;

/// The default document delimiter used by the encoder (spec §11.1).
const DOCUMENT_DELIMITER: char = ',';
const CYCLIC_TABLE_DELIMITER: char = '|';
const TOONL_TAGGED_LANE_LIMIT: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TruncationKind {
    Complete,
    ArrayLengthMismatch,
    UnterminatedNesting,
    ToonlTrailerCountMismatch,
    ToonlMissingTrailer,
    Invalid,
}

impl TruncationKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Complete => "complete",
            Self::ArrayLengthMismatch => "array_length_mismatch",
            Self::UnterminatedNesting => "unterminated_nesting",
            Self::ToonlTrailerCountMismatch => "toonl_trailer_count_mismatch",
            Self::ToonlMissingTrailer => "toonl_missing_trailer",
            Self::Invalid => "invalid",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TruncationReport {
    pub complete: bool,
    pub kind: TruncationKind,
    pub line: Option<usize>,
    /// Absent if there is no declared count or it exceeds `usize::MAX`.
    pub declared: Option<usize>,
    pub actual: Option<usize>,
    pub message: Option<String>,
}

impl TruncationReport {
    pub fn complete() -> Self {
        Self {
            complete: true,
            kind: TruncationKind::Complete,
            line: None,
            declared: None,
            actual: None,
            message: None,
        }
    }

    fn truncated(
        kind: TruncationKind,
        line: usize,
        declared: Option<usize>,
        actual: Option<usize>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            complete: false,
            kind,
            line: Some(line),
            declared,
            actual,
            message: Some(message.into()),
        }
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        serde_json::json!({
            "complete": self.complete,
            "kind": self.kind.as_str(),
            "line": self.line,
            "declared": self.declared,
            "actual": self.actual,
            "message": self.message,
        })
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Document {
    fields: Vec<Field>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Field {
    key: String,
    value: Value,
}

/// A positioned decode failure. The data sits behind one pointer so the
/// `Result` every level of the recursive grammar returns stays pointer-sized.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParseError(Box<ParseErrorData>);

#[derive(Debug, Clone, PartialEq, Eq)]
struct ParseErrorData {
    line: usize,
    message: &'static str,
    /// The configured bound a limit error tripped (`maxDepth`, `maxInputBytes`, …).
    limit: Option<usize>,
    /// 1-based column, when the decoder knows where on the line it failed.
    column: Option<usize>,
    /// The declared and actual sizes behind a length mismatch.
    counts: Option<CountMismatch>,
}

/// A declared length and what the input held, worded like the TypeScript
/// decoder: `expected 3 tabular rows, but got 2`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct CountMismatch {
    expected: DeclaredLength,
    found: usize,
    unit: &'static str,
}

/// A stable, coarse classification of a [`ParseError`], shared with the
/// TypeScript decoder's `kind` so callers can branch without parsing messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[non_exhaustive]
pub enum ErrorKind {
    /// Malformed TOON that fits no narrower kind.
    Syntax,
    /// Indentation that is not a multiple of the indent size, a tab, or a jump.
    Indentation,
    /// A declared array length disagrees with the items that follow.
    LengthMismatch,
    /// A repeated object key or header field in strict mode.
    DuplicateKey,
    /// Nesting deeper than `max_depth`.
    DepthLimit,
    /// Input beyond `max_input_bytes`, `max_array_length` or `max_keys`.
    InputLimit,
    /// The input could not be read or its consumer went away.
    Io,
}

impl ErrorKind {
    /// The kebab-case name the TypeScript decoder reports as `kind`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Syntax => "syntax",
            Self::Indentation => "indentation",
            Self::LengthMismatch => "length-mismatch",
            Self::DuplicateKey => "duplicate-key",
            Self::DepthLimit => "depth-limit",
            Self::InputLimit => "input-limit",
            Self::Io => "io",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EncodeError {
    message: &'static str,
    max_depth: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Value {
    Array(Array),
    Bool(bool),
    Null,
    Number(String),
    Object(Document),
    String(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Array {
    List(Vec<Value>),
}





#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToonlError {
    line: usize,
    message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToonlCursor {
    pub byte_offset: u64,
    pub active_header_line: String,
    pub rows_since_header: usize,
    pub anchor: Option<ToonlCursorAnchor>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToonlCursorAnchor {
    pub byte_offset: u64,
    pub bytes: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToonlCursorInvalidation {
    Truncated { byte_offset: u64, file_size: u64 },
    AnchorMismatch { byte_offset: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ToonlResumeError {
    Invalid(ToonlCursorInvalidation),
    Parse(ToonlError),
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ToonlStream {
    segments: Vec<ToonlSegment>,
    interleaved_segments: Vec<ToonlSegment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToonlSegment {
    lane: Option<String>,
    delimiter: char,
    fields: Vec<String>,
    header_fields: String,
    rows: Vec<Vec<String>>,
}

/// A single TOONL segment with a fixed schema.
///
/// For multi-segment record streams, prefer [`encode_toonl_values`] or
/// [`ToonlWriter`]; those APIs canonicalize each record shape to the first field
/// order seen for that shape, as required by TOONL v0.2 R3.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToonlEncoder {
    delimiter: char,
    fields: Vec<String>,
    header_fields: String,
    output: String,
    row_count: usize,
    cadence: ToonlCadence,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct OpenToonlSegment {
    delimiter: char,
    fields: Vec<String>,
    header_fields: String,
    row_count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ToonlHeaderLine {
    delimiter: char,
    fields: Vec<String>,
    header_fields: String,
    continuation: bool,
    tag: Option<String>,
}

#[derive(Debug)]
pub struct ToonlRowReader<R> {
    reader: R,
    line: String,
    line_number: usize,
    byte_offset: u64,
    active_header_line: Option<String>,
    rows_since_header: usize,
    anchor: Option<ToonlCursorAnchor>,
    current: Option<OpenToonlSegment>,
    tagged_lanes: HashMap<String, OpenToonlSegment>,
    finished: bool,
}

pub type Record = Value;
pub type ToonlReader<R> = ToonlRowReader<R>;

/// Streaming TOONL writer for record values.
///
/// Field order is canonicalized per record shape using the first order seen for
/// that shape. Later records with the same field set but a different call-site
/// order reuse the original order and stay in the same segment when possible.
#[derive(Debug)]
pub struct ToonlWriter<W> {
    writer: W,
    delimiter: char,
    fields: Option<Vec<String>>,
    unique_fields: bool,
    header_fields: Option<String>,
    fields_by_shape: BTreeMap<Vec<String>, Vec<String>>,
    tagged_lanes: HashMap<String, TaggedToonlWriterLane>,
    row_count: usize,
    cadence: ToonlCadence,
    finished: bool,
}

#[derive(Debug, Default)]
struct TaggedToonlWriterLane {
    fields: Option<Vec<String>>,
    unique_fields: bool,
    fields_from_record: bool,
    fields_by_shape: BTreeMap<Vec<String>, Vec<String>>,
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

impl Document {
    /// Parses a v4.4 document whose root is an object.
    pub fn parse(input: &str) -> Result<Self, ParseError> {
        Self::parse_with_options(input, &DecodeOptions::default())
    }

    pub fn parse_with_options(input: &str, options: &DecodeOptions) -> Result<Self, ParseError> {
        match decode_with_options(input, options)? {
            Value::Object(document) => Ok(document),
            _ => Err(stream_error(1, "expected `key: value`")),
        }
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.fields
            .iter()
            .find(|field| field.key == key)
            .map(|field| &field.value)
    }

    pub fn values(&self) -> impl Iterator<Item = &Value> {
        self.fields.iter().map(|field| &field.value)
    }

    /// The fields in document order. Reading a key alongside its value keeps a
    /// caller that walks the whole object off the deep `to_json_value` path,
    /// so untouched tabular arrays stay undecoded.
    pub fn entries(&self) -> impl Iterator<Item = (&str, &Value)> {
        self.fields
            .iter()
            .map(|field| (field.key.as_str(), &field.value))
    }

    /// Inserts or replaces `key`, keeping document order and appending a key
    /// the document did not already carry.
    pub fn set(&mut self, key: &str, value: Value) {
        match self.fields.iter_mut().find(|field| field.key == key) {
            Some(field) => field.value = value,
            None => self.fields.push(Field {
                key: key.to_owned(),
                value,
            }),
        }
    }

    /// Removes `key` if the document carries it.
    pub fn remove(&mut self, key: &str) {
        self.fields.retain(|field| field.key != key);
    }

    pub fn len(&self) -> usize {
        self.fields.len()
    }

    pub fn is_empty(&self) -> bool {
        self.fields.is_empty()
    }

    pub fn to_canonical_toon(&self) -> String {
        self.try_to_canonical_toon().expect("TOON encoding failed")
    }

    pub fn to_toon_with_options(&self, options: EncodeOptions) -> String {
        self.try_to_toon_with_options(options)
            .expect("TOON encoding failed")
    }

    pub fn try_to_canonical_toon(&self) -> Result<String, EncodeError> {
        encode(&Value::Object(self.clone()))
    }

    pub fn try_to_toon_with_options(&self, options: EncodeOptions) -> Result<String, EncodeError> {
        encode_with_options(&Value::Object(self.clone()), options)
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        let mut map = serde_json::Map::new();
        for field in &self.fields {
            map.insert(field.key.clone(), field.value.to_json_value());
        }
        serde_json::Value::Object(map)
    }

}

pub fn detect_toonl_truncation(input: &str) -> TruncationReport {
    let mut open: Option<(usize, usize)> = None;
    for (offset, raw_line) in input.lines().enumerate() {
        let line_number = offset + 1;
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if line.is_empty() {
            continue;
        }
        if line.starts_with("[=") && line.ends_with(']') {
            let declared = line[2..line.len() - 1].parse::<usize>().ok();
            let Some((_, actual)) = open.take() else {
                return TruncationReport::truncated(
                    TruncationKind::Invalid,
                    line_number,
                    declared,
                    None,
                    "trailer without header",
                );
            };
            if declared != Some(actual) {
                return TruncationReport::truncated(
                    TruncationKind::ToonlTrailerCountMismatch,
                    line_number,
                    declared,
                    Some(actual),
                    format!(
                        "trailer declared {} rows but received {actual}",
                        declared
                            .map(|value| value.to_string())
                            .unwrap_or_else(|| "invalid".to_owned())
                    ),
                );
            }
            continue;
        }
        if line.starts_with('[') && line.ends_with(':') && open.is_none() {
            open = Some((line_number, 0));
            continue;
        }
        if let Some((_, actual)) = open.as_mut() {
            *actual += 1;
        }
    }

    if let Some((line, actual)) = open {
        return TruncationReport::truncated(
            TruncationKind::ToonlMissingTrailer,
            line,
            None,
            Some(actual),
            format!("stream ended without a trailer after {actual} rows"),
        );
    }
    TruncationReport::complete()
}

impl ParseError {
    pub fn line(&self) -> usize {
        self.0.line
    }

    pub fn message(&self) -> &'static str {
        self.0.message
    }

    /// 1-based column, when the decoder knows it.
    pub fn column(&self) -> Option<usize> {
        self.0.column
    }

    /// The configured bound a limit error tripped.
    pub fn limit(&self) -> Option<usize> {
        self.0.limit
    }

    /// The coarse kind of failure, stable across message wording changes.
    pub fn kind(&self) -> ErrorKind {
        match self.0.message {
            "over-indented line" | "invalid indentation" | "tab used as indentation" => {
                ErrorKind::Indentation
            }
            "array count mismatch"
            | "array row length mismatch"
            | "array length mismatch"
            | "cyclic array length mismatch"
            | "cyclic array group length mismatch" => ErrorKind::LengthMismatch,
            "duplicate object key" | "duplicate field name in header" => ErrorKind::DuplicateKey,
            DEPTH_EXCEEDED => ErrorKind::DepthLimit,
            INPUT_BYTES_EXCEEDED | ARRAY_LENGTH_EXCEEDED | KEYS_EXCEEDED => ErrorKind::InputLimit,
            "failed to read input" | "event consumer disconnected" => ErrorKind::Io,
            _ => ErrorKind::Syntax,
        }
    }

    /// The full reason, identical to the TypeScript decoder's `reason`: the
    /// counts of a length mismatch and the bound a limit error tripped are
    /// spelled out (`expected 3 tabular rows, but got 2`), where [`message`]
    /// stays a fixed category string.
    ///
    /// [`message`]: ParseError::message
    pub fn detail(&self) -> String {
        if let Some(counts) = &self.0.counts {
            return format!(
                "expected {} {}, but got {}",
                counts.expected, counts.unit, counts.found
            );
        }
        match self.0.limit {
            Some(limit) if self.0.message == DEPTH_EXCEEDED => {
                format!("{} (maxDepth {limit})", self.0.message)
            }
            Some(limit) => format!("{} ({limit})", self.0.message),
            None => self.0.message.to_owned(),
        }
    }

    fn with_column(mut self, column: usize) -> Self {
        self.0.column = Some(column);
        self
    }
}

const DEPTH_EXCEEDED: &str = "maximum nesting depth exceeded";
const INPUT_BYTES_EXCEEDED: &str = "input exceeds maxInputBytes";
const ARRAY_LENGTH_EXCEEDED: &str = "array length exceeds maxArrayLength";
const KEYS_EXCEEDED: &str = "object exceeds maxKeys";

impl fmt::Display for ParseError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "line {}: {}", self.0.line, self.detail())
    }
}

impl std::error::Error for ParseError {}

impl From<ParseErrorData> for ParseError {
    fn from(data: ParseErrorData) -> Self {
        Self(Box::new(data))
    }
}

impl EncodeError {
    pub fn message(&self) -> &'static str {
        self.message
    }
}

impl fmt::Display for EncodeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.message)?;
        if let Some(max_depth) = self.max_depth {
            write!(formatter, " (maxDepth {max_depth})")?;
        }
        Ok(())
    }
}

impl std::error::Error for EncodeError {}

impl Value {
    pub fn parse_toon(input: &str) -> Result<Self, ParseError> {
        decode(input)
    }

    /// Decodes TOON v4.4 per spec §5 root-form discovery.
    pub fn parse_with_options(input: &str, options: &DecodeOptions) -> Result<Self, ParseError> {
        decode_with_options(input, options)
    }

    /// Reads JSON text into the TOON model. Integers of any size keep their
    /// digits: a document holding one beyond `i64`/`u64` takes a lossless
    /// reader, and everything else goes straight through serde_json.
    pub fn from_json_str(input: &str) -> Result<Self, serde_json::Error> {
        if has_long_digit_run(input) {
            return lossless_json_value(input);
        }
        serde_json::from_str(input).map(Self::from_json_value)
    }

    pub fn from_json_value(value: serde_json::Value) -> Self {
        match value {
            serde_json::Value::Array(values) => Self::Array(Array::List(
                values.into_iter().map(Self::from_json_value).collect(),
            )),
            serde_json::Value::Bool(value) => Self::Bool(value),
            serde_json::Value::Null => Self::Null,
            serde_json::Value::Number(value) => Self::Number(value.to_string()),
            serde_json::Value::Object(map) => {
                let fields = map
                    .into_iter()
                    .map(|(key, value)| Field {
                        key,
                        value: Self::from_json_value(value),
                    })
                    .collect();
                Self::Object(Document { fields })
            }
            serde_json::Value::String(value) => Self::String(value),
        }
    }

    /// Sorts every object's fields lexicographically, including objects nested in arrays.
    pub fn sort_object_keys(&mut self) {
        match self {
            Self::Array(Array::List(values)) => {
                values.iter_mut().for_each(Self::sort_object_keys);
            }
            Self::Object(document) => {
                for field in &mut document.fields {
                    field.value.sort_object_keys();
                }
                document
                    .fields
                    .sort_by(|left, right| left.key.cmp(&right.key));
            }
            Self::Bool(_) | Self::Null | Self::Number(_) | Self::String(_) => {}
        }
    }

    pub fn to_canonical_toon(&self) -> String {
        self.try_to_canonical_toon().expect("TOON encoding failed")
    }

    pub fn to_toon_with_options(&self, options: EncodeOptions) -> String {
        self.try_to_toon_with_options(options)
            .expect("TOON encoding failed")
    }

    pub fn try_to_canonical_toon(&self) -> Result<String, EncodeError> {
        encode(self)
    }

    pub fn try_to_toon_with_options(&self, options: EncodeOptions) -> Result<String, EncodeError> {
        encode_with_options(self, options)
    }

    pub fn into_json_value(self) -> serde_json::Value {
        match self {
            Self::String(text) => serde_json::Value::String(text),
            Self::Array(Array::List(values)) => serde_json::Value::Array(
                values.into_iter().map(Self::into_json_value).collect(),
            ),
            Self::Object(document) => {
                let mut map = serde_json::Map::with_capacity(document.len());
                for field in document.fields {
                    map.insert(field.key, field.value.into_json_value());
                }
                serde_json::Value::Object(map)
            }
            other => other.to_json_value(),
        }
    }

    pub fn to_json_value(&self) -> serde_json::Value {
        match self {
            Self::Array(array) => array.to_json_value(),
            Self::Bool(value) => serde_json::Value::Bool(*value),
            Self::Null => serde_json::Value::Null,
            Self::Number(value) => serde_json::from_str(&canonical_number(value))
                .ok()
                .filter(serde_json::Value::is_number)
                .unwrap_or_else(|| serde_json::Value::String(value.clone())),
            Self::Object(document) => document.to_json_value(),
            Self::String(value) => serde_json::Value::String(value.clone()),
        }
    }

    pub fn to_json_string(&self, compact: bool) -> Result<String, serde_json::Error> {
        let value = self.to_json_value();
        if compact {
            serde_json::to_string(&value)
        } else {
            serde_json::to_string_pretty(&value)
        }
    }

    pub fn as_object(&self) -> Option<&Document> {
        match self {
            Self::Object(document) => Some(document),
            _ => None,
        }
    }

    pub fn as_array(&self) -> Option<&Array> {
        match self {
            Self::Array(array) => Some(array),
            _ => None,
        }
    }

    fn is_primitive(&self) -> bool {
        !matches!(self, Self::Array(_) | Self::Object(_))
    }
}

impl ToonlError {
    fn from_parse_error(error: ParseError) -> Self {
        Self {
            line: error.line(),
            message: error.message().to_owned(),
        }
    }

    pub fn line(&self) -> usize {
        self.line
    }

    pub fn message(&self) -> &str {
        &self.message
    }
}

impl fmt::Display for ToonlError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.line == 0 {
            write!(formatter, "{}", self.message)
        } else {
            write!(formatter, "line {}: {}", self.line, self.message)
        }
    }
}

impl std::error::Error for ToonlError {}

impl ToonlCursor {
    pub fn new<T: Into<String>>(
        byte_offset: u64,
        active_header_line: T,
        rows_since_header: usize,
    ) -> Self {
        Self {
            byte_offset,
            active_header_line: active_header_line.into(),
            rows_since_header,
            anchor: None,
        }
    }

    pub fn to_json_string(&self) -> String {
        let mut cursor = serde_json::json!({
            "byteOffset": self.byte_offset,
            "activeHeaderLine": self.active_header_line,
            "rowsSinceHeader": self.rows_since_header,
        });
        if let Some(anchor) = &self.anchor {
            cursor["anchor"] = serde_json::json!({
                "byteOffset": anchor.byte_offset,
                "bytes": anchor.bytes,
            });
        }
        cursor.to_string()
    }

    pub fn from_json_str(input: &str) -> Result<Self, ToonlError> {
        let value: serde_json::Value = serde_json::from_str(input)
            .map_err(|error| toonl_error(0, format!("invalid cursor JSON: {error}")))?;
        let invalid = |field| toonl_error(0, format!("invalid cursor {field}"));
        if !value.is_object() {
            return Err(invalid("JSON"));
        }
        let byte_offset = value["byteOffset"].as_u64().ok_or_else(|| invalid("byteOffset"))?;
        let active_header_line = value["activeHeaderLine"]
            .as_str()
            .ok_or_else(|| invalid("activeHeaderLine"))?
            .to_owned();
        let rows_since_header = value["rowsSinceHeader"]
            .as_u64()
            .and_then(|value| usize::try_from(value).ok())
            .ok_or_else(|| invalid("rowsSinceHeader"))?;
        let anchor = value.get("anchor")
            .map(|anchor| {
                Ok(ToonlCursorAnchor {
                    byte_offset: anchor["byteOffset"].as_u64().ok_or_else(|| invalid("anchor"))?,
                    bytes: anchor["bytes"].as_str().ok_or_else(|| invalid("anchor"))?.to_owned(),
                })
            })
            .transpose()?;
        Ok(Self {
            byte_offset,
            active_header_line,
            rows_since_header,
            anchor,
        })
    }
}

impl fmt::Display for ToonlCursorInvalidation {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Truncated { .. } => write!(formatter, "TOONL cursor invalidated by truncation"),
            Self::AnchorMismatch { .. } => {
                write!(formatter, "TOONL cursor invalidated by anchor mismatch")
            }
        }
    }
}

impl std::error::Error for ToonlCursorInvalidation {}

impl fmt::Display for ToonlResumeError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(error) => write!(formatter, "{error}"),
            Self::Parse(error) => write!(formatter, "{error}"),
        }
    }
}

impl std::error::Error for ToonlResumeError {}

impl ToonlStream {
    pub fn parse(input: &str) -> Result<Self, ToonlError> {
        let mut lanes: Vec<Vec<ToonlSegment>> = Vec::new();
        let mut tagged = HashMap::<String, usize>::new();
        let mut anonymous = None;
        let mut current: Option<usize> = None;
        let mut interleaved_segments = Vec::new();

        for (offset, raw_line) in input.lines().enumerate() {
            let line_number = offset + 1;
            let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
            if line.is_empty() {
                continue;
            }
            if line.starts_with("- ") {
                return Err(toonl_error(line_number, "reserved line prefix"));
            }
            if let Some(expected) = toonl_trailer_count(line, line_number)? {
                let lane = current.take()
                    .ok_or_else(|| toonl_error(line_number, "trailer without header"))?;
                let segment = lanes[lane].last().expect("active lane has a segment");
                if segment.rows.len() != expected {
                    return Err(toonl_error(line_number, "trailer count mismatch"));
                }
                continue;
            }
            if let Some(header) = parse_toonl_header(line, line_number)? {
                if header.continuation {
                    let active = current.and_then(|lane| lanes[lane].last())
                        .map(|s| (s.delimiter, s.header_fields.as_str()));
                    ensure_continuation_matches(active, &header, line_number)?;
                    continue;
                }
                let lane = if let Some(tag) = &header.tag {
                    if let Some(&lane) = tagged.get(tag) {
                        lane
                    } else {
                        if tagged.len() >= TOONL_TAGGED_LANE_LIMIT {
                            return Err(toonl_error(line_number, "too many tagged lanes"));
                        }
                        tagged.insert(tag.clone(), lanes.len());
                        lanes.len()
                    }
                } else {
                    let lane = *anonymous.get_or_insert(lanes.len());
                    current = Some(lane);
                    lane
                };
                if lane == lanes.len() {
                    lanes.push(Vec::new());
                }
                lanes[lane].push(ToonlSegment {
                    lane: header.tag,
                    delimiter: header.delimiter,
                    fields: header.fields,
                    header_fields: header.header_fields,
                    rows: Vec::new(),
                });
                continue;
            }
            let (lane, row_text) = match toonl_tagged_row_prefix(line, line_number)? {
                Some((tag, row)) => match tagged.get(tag) {
                    Some(&lane) => (lane, row),
                    None => (current.ok_or_else(|| toonl_error(line_number, "unknown tag"))?, line),
                },
                None => (current.ok_or_else(|| toonl_error(line_number, "row before header"))?, line),
            };
            let segment = lanes[lane].last_mut().expect("active lane has a segment");
            let row = parse_toonl_row(row_text, segment.delimiter, segment.fields.len(), line_number)?;
            segment.rows.push(row.clone());
            append_interleaved_toonl_row(&mut interleaved_segments, segment, row);
        }

        let segments: Vec<_> = lanes.into_iter().flatten().collect();
        if tagged.is_empty() && interleaved_segments.len() != segments.len() {
            interleaved_segments = segments.clone();
        }
        Ok(Self {
            segments,
            interleaved_segments,
        })
    }

    pub fn segments(&self) -> &[ToonlSegment] {
        &self.segments
    }

    pub fn row_values(&self) -> Result<Vec<Value>, ToonlError> {
        let mut values = Vec::new();
        for segment in &self.segments {
            for row in &segment.rows {
                values.push(segment.row_value(row, 0)?);
            }
        }
        Ok(values)
    }

    fn closed_documents(&self, interleaved: bool) -> impl Iterator<Item = String> + '_ {
        let segments = if interleaved { &self.interleaved_segments } else { &self.segments };
        segments.iter().map(ToonlSegment::to_closed_toon_document)
    }

    pub fn close_transform_documents(&self) -> Result<Vec<String>, ToonlError> {
        Ok(self.closed_documents(false).collect())
    }

    pub fn close_transform_interleaved_documents(&self) -> Result<Vec<String>, ToonlError> {
        Ok(self.closed_documents(true).collect())
    }
}
