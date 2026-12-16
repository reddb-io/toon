// Event-based streaming decoder (ADR 0006), targeting TOON spec v4.1.
//
// The Rust twin of `packages/toon/src/decode/stream.ts`: consumes a document,
// produces the six JSON-semantic events, each carrying its 1-based source
// line. Errors are fail-fast positioned `ParseError`s; strict-mode policy is
// resolved at this public boundary. The shared event-sequence fixtures under
// `tests/corpus/events/` are the parity contract between the two ports.

use std::collections::HashSet;
use std::cell::Cell;
use std::io::Cursor;
use std::sync::mpsc::{sync_channel, Receiver, SyncSender};
use std::thread::JoinHandle;

#[derive(Debug, Clone, PartialEq)]
pub enum ToonEvent {
    StartObject { line: usize },
    EndObject { line: usize },
    /// The declared count, saturated at `usize::MAX` if it cannot be represented.
    /// This is a hint only. Count items until `EndArray` and never reserve by this value.
    StartArray { length: usize, line: usize },
    EndArray { line: usize },
    Key { key: String, line: usize },
    Primitive { value: Value, line: usize },
}

#[derive(Debug, Clone)]
pub struct DecodeStreamOptions {
    /// TOON syntax, independent of strict validation.
    pub profile: ToonProfile,
    /// Spaces per indentation level. Must be at least one.
    pub indent: usize,
    pub strict: bool,
    /// Reconstruct cyclic discriminated arrays instead of returning metadata.
    pub cyclic_discriminated_arrays: bool,
    /// Decode primitive-array columns, recursive child tables, and matrices.
    pub object_array_columns: bool,
    /// Maximum nesting depth. `0` disables the guard for trusted input.
    pub max_depth: usize,
    /// Rejects input longer than this many bytes. `0` means unlimited.
    pub max_input_bytes: usize,
    /// Rejects an array header declaring more items. `0` means unlimited.
    pub max_array_length: usize,
    /// Rejects an object, or a tabular field list, with more keys. `0` means unlimited.
    pub max_keys: usize,
}

impl Default for DecodeStreamOptions {
    fn default() -> Self {
        Self {
            profile: ToonProfile::default(),
            indent: DEFAULT_INDENT,
            strict: true,
            cyclic_discriminated_arrays: false,
            object_array_columns: true,
            max_depth: DEFAULT_MAX_DEPTH,
            max_input_bytes: 0,
            max_array_length: 0,
            max_keys: 0,
        }
    }
}

struct StreamCtx {
    indent_size: usize,
    strict: bool,
    extensions: bool,
    object_array_columns: bool,
    max_depth: usize,
    max_input_bytes: usize,
    max_array_length: usize,
    max_keys: usize,
    truncation_span: Cell<Option<ArraySpanState>>,
}

impl StreamCtx {
    fn new(options: &DecodeStreamOptions) -> Self {
        Self {
            indent_size: options.indent,
            strict: options.strict,
            extensions: options.profile == ToonProfile::RedDb,
            object_array_columns: options.object_array_columns,
            max_depth: options.max_depth,
            max_input_bytes: options.max_input_bytes,
            max_array_length: options.max_array_length,
            max_keys: options.max_keys,
            truncation_span: Cell::new(None),
        }
    }
}

#[derive(Clone, Copy)]
struct ArraySpanState {
    line: usize,
    declared: DeclaredLength,
    actual: usize,
    unit: &'static str,
}

fn check_stream_count(
    ctx: &StreamCtx,
    line: usize,
    declared: DeclaredLength,
    actual: usize,
    unit: &'static str,
    span_unit: &'static str,
) -> Result<(), ParseError> {
    if !ctx.strict || declared == DeclaredLength::Exact(actual) {
        return Ok(());
    }
    ctx.truncation_span.set(Some(ArraySpanState {
        line,
        declared,
        actual,
        unit: span_unit,
    }));
    Err(stream_count_error(line, declared, actual, unit))
}

#[derive(Debug, Clone)]
struct StreamLine {
    number: usize,
    depth: usize,
    column: usize,
    content: String,
    /// A blank line appeared between the previous content line and this one.
    blank_before: bool,
    /// The first such blank line, which a blank-line error points at.
    blank_line: usize,
}

impl StreamLine {
    fn assert_depth(&self, expected: usize) -> Result<(), ParseError> {
        if self.depth != expected {
            let reason = if self.depth < expected {
                "invalid indentation"
            } else {
                "over-indented line"
            };
            return Err(stream_error(self.number, reason).with_column(self.column));
        }
        Ok(())
    }
}

fn validate_decode_indent(indent: usize) -> Result<(), ParseError> {
    if indent == 0 {
        return Err(stream_error(1, "invalid indentation"));
    }
    Ok(())
}

fn stream_error(line: usize, message: &'static str) -> ParseError {
    ParseError::from(ParseErrorData {
        line,
        message,
        limit: None,
        column: None,
        counts: None,
    })
}

fn stream_limit_error(line: usize, message: &'static str, limit: usize) -> ParseError {
    ParseError::from(ParseErrorData {
        line,
        message,
        limit: Some(limit),
        column: None,
        counts: None,
    })
}

fn stream_count_error(
    line: usize,
    expected: DeclaredLength,
    found: usize,
    unit: &'static str,
) -> ParseError {
    ParseError::from(ParseErrorData {
        line,
        message: "array count mismatch",
        limit: None,
        column: None,
        counts: Some(CountMismatch {
            expected,
            found,
            unit,
        }),
    })
}

fn stream_depth_error(line: usize, max_depth: usize) -> ParseError {
    ParseError::from(ParseErrorData {
        line,
        message: "maximum nesting depth exceeded",
        limit: Some(max_depth),
        column: None,
        counts: None,
    })
}

// #region Header grammar (§6)

#[derive(Debug, Clone)]
struct StreamFieldNode {
    name: String,
    children: Option<Vec<StreamFieldNode>>,
    list_delimiter: Option<char>,
    fixed_len: Option<usize>,
}

#[derive(Debug, Clone)]
struct StreamHeader {
    key: Option<String>,
    length: DeclaredLength,
    delimiter: char,
    fields: Option<Vec<StreamFieldNode>>,
    keyed: bool,
    inline: Option<String>,
}

/// §6 puts no upper bound on the digit sequence. An unrepresentable
/// declaration is always unmet, even when the configured limit is usize::MAX.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DeclaredLength {
    Exact(usize),
    Overflow,
}

impl DeclaredLength {
    fn parse(segment: &str, line: usize) -> Result<Self, ParseError> {
        // Validate the entire token, including any suffix after integer overflow.
        if segment.is_empty()
            || (segment.len() > 1 && segment.starts_with('0'))
            || !segment.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err(stream_error(line, "invalid array length"));
        }
        Ok(segment.parse::<usize>().map_or(Self::Overflow, Self::Exact))
    }

    fn exact(self) -> Option<usize> {
        match self {
            Self::Exact(value) => Some(value),
            Self::Overflow => None,
        }
    }
}

impl fmt::Display for DeclaredLength {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Exact(value) => write!(f, "{value}"),
            Self::Overflow => write!(f, "more than {}", usize::MAX),
        }
    }
}

/// §5.2 classifies headers by the first unquoted bracket and colon.
/// Once recognized, a malformed header is an error in either mode.
fn parse_stream_header(content: &str, line: usize, extensions: bool) -> Result<Option<StreamHeader>, ParseError> {
    let bracket = match find_unquoted(content, '[') {
        Some(index) => index,
        None => return Ok(None),
    };
    match find_unquoted(content, ':') {
        Some(colon) if bracket < colon => {}
        _ => return Ok(None),
    }

    let key_text = &content[..bracket];
    if key_text.ends_with([' ', '\t']) {
        return Err(stream_error(
            line,
            "whitespace between key and bracket segment",
        ));
    }
    let close = content[bracket..]
        .find(']')
        .map(|offset| bracket + offset)
        .ok_or_else(|| stream_error(line, "unterminated bracket segment"))?;

    let mut segment = &content[bracket + 1..close];
    let mut keyed = false;
    let mut delimiter = ',';
    // A colon immediately after the length marks a keyed header (§9.5).
    if let Some(segment_colon) = segment.find(':') {
        let after = &segment[segment_colon + 1..];
        segment = &segment[..segment_colon];
        keyed = true;
        match after {
            "" => {}
            "\t" => delimiter = '\t',
            "|" => delimiter = '|',
            _ => return Err(stream_error(line, "malformed bracket segment")),
        }
    } else if segment.ends_with('\t') || segment.ends_with('|') {
        delimiter = segment.chars().last().unwrap();
        segment = &segment[..segment.len() - 1];
    }
    let length = DeclaredLength::parse(segment, line)?;

    let mut rest = &content[close + 1..];
    let mut fields = None;
    if rest.starts_with('{') {
        let end_brace = match_stream_brace(rest, line)?;
        fields = Some(parse_stream_field_list(&rest[1..end_brace], delimiter, line, extensions, None)?);
        rest = &rest[end_brace + 1..];
    }
    if keyed && fields.is_none() {
        return Err(stream_error(line, "keyed header requires a field list"));
    }
    if !rest.starts_with(':') {
        return Err(stream_error(line, "expected colon after array header"));
    }
    let inline_content = trim_u0020(&rest[1..]);
    if (fields.is_some() || keyed) && !inline_content.is_empty() {
        return Err(stream_error(
            line,
            "unexpected content after fields-bearing header colon",
        ));
    }
    let key = if key_text.is_empty() {
        None
    } else {
        Some(decode_stream_key(key_text, line)?)
    };
    Ok(Some(StreamHeader {
        key,
        length,
        delimiter,
        fields,
        keyed,
        inline: if inline_content.is_empty() {
            None
        } else {
            Some(inline_content.to_owned())
        },
    }))
}

/// Byte index of the matching `}` for a field list starting at `{`, ignoring
/// quoted names.
fn match_stream_brace(text: &str, line: usize) -> Result<usize, ParseError> {
    let mut depth = 0i32;
    let mut in_quotes = false;
    let mut skip_next = false;
    for (i, ch) in text.char_indices() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if in_quotes {
            match ch {
                '\\' => skip_next = true,
                '"' => in_quotes = false,
                _ => {}
            }
            continue;
        }
        match ch {
            '"' => in_quotes = true,
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return Ok(i);
                }
            }
            _ => {}
        }
    }
    Err(stream_error(line, "malformed tabular header fields"))
}

/// Preserve first-line error ordering for incomplete quoted object values.
fn check_stream_value_quote(text: &str, line: usize) -> Result<(), ParseError> {
    let token = text.trim_start_matches(' ').as_bytes();
    if token.first() != Some(&b'"') {
        return Ok(());
    }
    let mut i = 1;
    while i < token.len() {
        let Some(offset) = memchr::memchr2(b'"', b'\\', &token[i..]) else {
            break;
        };
        i += offset;
        if token[i] == b'"' {
            return Ok(());
        }
        i += 2;
    }
    Err(unterminated_string(line))
}

fn count_stream_leaves(fields: &[StreamFieldNode]) -> usize {
    fields
        .iter()
        .map(|f| match &f.children {
            None => 1,
            Some(children) => count_stream_leaves(children),
        })
        .sum()
}

/// Duplicate field names within one field list are a header defect (§9.3, §14.2).
fn assert_no_duplicate_stream_fields(
    fields: &[StreamFieldNode],
    line: usize,
    ctx: &StreamCtx,
) -> Result<(), ParseError> {
    let mut seen = HashSet::new();
    for field in fields {
        if !seen.insert(field.name.clone()) && ctx.strict {
            return Err(stream_error(line, "duplicate field name in header"));
        }
        if let Some(children) = &field.children {
            assert_no_duplicate_stream_fields(children, line, ctx)?;
        }
    }
    Ok(())
}

// #endregion

/// Splits on the active delimiter, quote-aware, preserving empty tokens and
/// trimming exactly U+0020 around each token (§11.2). Content that trims to
/// nothing is zero cells.
fn split_stream_cells(content: &str, delimiter: char) -> Vec<&str> {
    if trim_u0020(content).is_empty() {
        return Vec::new();
    }
    if let Some(delimiter) = ascii_needle(delimiter) {
        return split_stream_cells_ascii(content, delimiter);
    }
    let mut cells = Vec::new();
    let mut start = 0usize;
    let mut in_quotes = false;
    let mut skip_next = false;
    for (i, ch) in content.char_indices() {
        if skip_next {
            skip_next = false;
            continue;
        }
        if in_quotes {
            match ch {
                '\\' => skip_next = true,
                '"' => in_quotes = false,
                _ => {}
            }
            continue;
        }
        if ch == '"' {
            in_quotes = true;
        } else if ch == delimiter {
            cells.push(trim_u0020(&content[start..i]));
            start = i + ch.len_utf8();
        }
    }
    cells.push(trim_u0020(&content[start..]));
    cells
}

struct StreamReader<R> {
    input: R,
    lookahead: Option<StreamLine>,
    next_number: usize,
    last_number: Option<usize>,
    /// Number of the first blank line since the last content line; 0 = none.
    blank_pending: usize,
    at_eof: bool,
    /// Depth of open header spans — blank lines inside one are strict errors (§12).
    span_active: usize,
    /// Bytes consumed so far, LFs included, for `max_input_bytes`.
    bytes_read: usize,
}

impl<R: BufRead> StreamReader<R> {
    fn new(input: R) -> Self {
        Self {
            input,
            lookahead: None,
            next_number: 1,
            last_number: None,
            blank_pending: 0,
            at_eof: false,
            span_active: 0,
            bytes_read: 0,
        }
    }

    fn fill(&mut self, ctx: &StreamCtx) -> Result<(), ParseError> {
        while self.lookahead.is_none() && !self.at_eof {
            let number = self.next_number;
            let mut raw = String::new();
            let read = self
                .input
                .read_line(&mut raw)
                .map_err(|_| stream_error(number, "failed to read input"))?;
            if read == 0 {
                self.at_eof = true;
                break;
            }
            self.bytes_read += read;
            if ctx.max_input_bytes != 0 && self.bytes_read > ctx.max_input_bytes {
                return Err(stream_limit_error(
                    number,
                    INPUT_BYTES_EXCEEDED,
                    ctx.max_input_bytes,
                ));
            }
            self.next_number += 1;
            if raw.ends_with('\n') {
                raw.pop();
            }
            let mut text = raw.as_str();
            if number == 1 {
                text = text.strip_prefix('\u{feff}').unwrap_or(text);
            }
            text = text.strip_suffix('\r').unwrap_or(text);
            text = text.trim_end_matches(' ');
            if is_comment_line(text) {
                continue;
            }
            let mut offset = 0;
            let mut tabs = 0usize;
            let mut spaces = 0usize;
            for character in text.chars() {
                match character {
                    ' ' => spaces += 1,
                    '\t' => {
                        if ctx.strict {
                            return Err(stream_error(number, "tab used as indentation")
                                .with_column(offset + 1));
                        }
                        tabs += 1;
                    }
                    _ => break,
                }
                offset += character.len_utf8();
            }
            // A spaces-and-tabs line is blank in tolerant mode (§14.4).
            // Strict mode has already rejected tabs in the indentation.
            if offset == text.len() {
                if self.blank_pending == 0 {
                    self.blank_pending = number;
                }
                continue;
            }
            let mut depth = if spaces % ctx.indent_size == 0 {
                spaces / ctx.indent_size
            } else if ctx.strict {
                return Err(stream_error(number, "invalid indentation").with_column(spaces + 1));
            } else {
                spaces / ctx.indent_size
            };
            depth += tabs;
            if ctx.max_depth != 0 && depth > ctx.max_depth {
                return Err(stream_depth_error(number, ctx.max_depth));
            }
            check_stream_header_depth(&text[offset..], number, ctx.max_depth)?;
            self.lookahead = Some(StreamLine {
                number,
                depth,
                column: offset + 1,
                content: text[offset..].to_owned(),
                blank_before: self.blank_pending != 0,
                blank_line: self.blank_pending,
            });
            self.blank_pending = 0;
        }
        Ok(())
    }

    fn peek(&mut self, ctx: &StreamCtx) -> Result<Option<StreamLine>, ParseError> {
        self.fill(ctx)?;
        Ok(self.lookahead.clone())
    }

    // §14.4: only the first content line can move a nested scope deeper.
    // Its opening depth still determines when the scope ends.
    fn content_depth(&mut self, minimum: usize, ctx: &StreamCtx) -> Result<usize, ParseError> {
        self.fill(ctx)?;
        let Some(first) = &self.lookahead else {
            return Ok(minimum);
        };
        if first.depth <= minimum {
            return Ok(minimum);
        }
        if ctx.strict {
            first.assert_depth(minimum)?;
        }
        Ok(first.depth)
    }

    fn take(&mut self, ctx: &StreamCtx) -> Result<StreamLine, ParseError> {
        self.fill(ctx)?;
        let line = self
            .lookahead
            .take()
            .expect("take is only called after successful lookahead");
        self.last_number = Some(line.number);
        if ctx.strict && self.span_active > 0 && line.blank_before {
            return Err(stream_error(line.blank_line, "blank line inside a header span"));
        }
        Ok(line)
    }
    fn last_number(&self, fallback: usize) -> usize {
        self.last_number.unwrap_or(fallback)
    }
}

fn is_stream_key_value(content: &str, line: usize) -> Result<bool, ParseError> {
    let Some(colon) = find_unquoted(content, ':') else {
        return Ok(false);
    };
    check_stream_value_quote(&content[colon + 1..], line)?;
    Ok(true)
}

/// §7.4: decoders accept any token as a key; quoted keys unescape per §7.1.
fn decode_stream_key(token: &str, line: usize) -> Result<String, ParseError> {
    if token.starts_with('"') {
        parse_quoted_string(token, line)
    } else {
        Ok(token.to_owned())
    }
}

/// §14.3: duplicate sibling keys are a strict-mode error; non-strict is LWW.
fn record_stream_key(
    seen: &mut HashSet<String>,
    key: &str,
    line: usize,
    ctx: &StreamCtx,
) -> Result<(), ParseError> {
    if !seen.insert(key.to_owned()) && ctx.strict {
        return Err(stream_error(line, "duplicate object key"));
    }
    if ctx.max_keys != 0 && seen.len() > ctx.max_keys {
        return Err(stream_limit_error(line, KEYS_EXCEEDED, ctx.max_keys));
    }
    Ok(())
}

/// Applies `max_array_length` and `max_keys` to a parsed header.
fn check_header_limits(
    header: Option<StreamHeader>,
    line: usize,
    ctx: &StreamCtx,
) -> Result<Option<StreamHeader>, ParseError> {
    if let Some(header) = &header {
        if ctx.max_array_length != 0
            && header.length.exact().map_or(true, |n| n > ctx.max_array_length)
        {
            return Err(stream_limit_error(
                line,
                ARRAY_LENGTH_EXCEEDED,
                ctx.max_array_length,
            ));
        }
        if let Some(fields) = &header.fields {
            if ctx.max_keys != 0 && fields.len() > ctx.max_keys {
                return Err(stream_limit_error(line, KEYS_EXCEEDED, ctx.max_keys));
            }
        }
    }
    Ok(header)
}

fn decode_events_into<R: BufRead, S: EventSink>(
    input: R,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    validate_decode_indent(ctx.indent_size)?;
    let mut reader = StreamReader::new(input);

    let first = match reader.peek(ctx)? {
        None => {
            out.emit(ToonEvent::StartObject { line: 1 })?;
            out.emit(ToonEvent::EndObject { line: 1 })?;
            return Ok(());
        }
        Some(line) => line,
    };
    if first.depth != 0 {
        return Err(stream_error(first.number, "invalid indentation").with_column(first.column));
    }

    // Root form discovery (§5).
    if first.content == "[]" {
        reader.take(ctx)?;
        out.emit(ToonEvent::StartArray {
            length: 0,
            line: first.number,
        })?;
        out.emit(ToonEvent::EndArray { line: first.number })?;
        return expect_stream_end(&mut reader, ctx);
    }

    let header = check_header_limits(
        parse_stream_header(&first.content, first.number, ctx.extensions)?,
        first.number,
        ctx,
    )?;

    if let Some(header) = header {
        if header.key.is_none() {
            reader.take(ctx)?;
            if header.keyed {
                emit_keyed_object(&mut reader, &first, &header, ctx, out)?;
            } else {
                emit_array(&mut reader, &first, &header, ctx, out)?;
            }
            return expect_stream_end(&mut reader, ctx);
        }
        // fall through to object parsing with this line as the first entry
    } else if !is_stream_key_value(&first.content, first.number)? {
        reader.take(ctx)?;
        if reader.peek(ctx)?.is_none() {
            out.emit(ToonEvent::Primitive {
                value: parse_scalar(trim_u0020(&first.content), first.number)?,
                line: first.number,
            })?;
            return Ok(());
        }
        out.emit(ToonEvent::StartObject { line: first.number })?;
        let mut seen = HashSet::new();
        return emit_entry(&mut reader, &first, &first.content, 0, ctx, &mut seen, out);
    }

    reader.take(ctx)?;
    // Root-form disambiguation and lexical validation require one additional
    // classified line. This is the decoder's only two-line lookahead point.
    let _ = reader.peek(ctx)?;
    emit_object_from_first(&mut reader, first, ctx, out)?;
    expect_stream_end(&mut reader, ctx)
}

fn expect_stream_end<R: BufRead>(
    reader: &mut StreamReader<R>,
    ctx: &StreamCtx,
) -> Result<(), ParseError> {
    // Even in tolerant mode, success here would discard the unread tail.
    if let Some(trailing) = reader.peek(ctx)? {
        return Err(stream_error(trailing.number, "expected end of document"));
    }
    Ok(())
}

// #region Objects (§8)

fn emit_object_from_first<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    first: StreamLine,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    out.emit(ToonEvent::StartObject { line: first.number })?;
    let mut seen = HashSet::new();
    let content = first.content.clone();
    emit_entry(reader, &first, &content, 0, ctx, &mut seen, out)?;
    loop {
        let line = match reader.peek(ctx)? {
            None => break,
            Some(line) => line,
        };
        line.assert_depth(0)?;
        reader.take(ctx)?;
        let content = line.content.clone();
        emit_entry(reader, &line, &content, 0, ctx, &mut seen, out)?;
    }
    out.emit(ToonEvent::EndObject {
        line: reader.last_number(first.number),
    })?;
    Ok(())
}

fn emit_object<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    minimum: usize,
    start_line: usize,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    let depth = reader.content_depth(minimum, ctx)?;
    out.emit(ToonEvent::StartObject { line: start_line })?;
    let mut seen = HashSet::new();
    loop {
        let line = match reader.peek(ctx)? {
            None => break,
            Some(line) => line,
        };
        if line.depth < minimum {
            break;
        }
        line.assert_depth(depth)?;
        reader.take(ctx)?;
        let content = line.content.clone();
        emit_entry(reader, &line, &content, depth, ctx, &mut seen, out)?;
    }
    out.emit(ToonEvent::EndObject {
        line: reader.last_number(start_line),
    })?;
    Ok(())
}

/// One object entry whose content sits at `depth` (possibly carried on a
/// hyphen line, §10).
#[allow(clippy::too_many_arguments)]
fn emit_entry<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    line: &StreamLine,
    content: &str,
    depth: usize,
    ctx: &StreamCtx,
    seen: &mut HashSet<String>,
    out: &mut S,
) -> Result<(), ParseError> {
    let header = check_header_limits(parse_stream_header(content, line.number, ctx.extensions)?, line.number, ctx)?;
    if let Some(header) = header {
        let key = header.key.as_ref().ok_or_else(|| {
            stream_error(
                line.number,
                "keyless header is only valid at the root or as a list item",
            )
        })?;
        record_stream_key(seen, key, line.number, ctx)?;
        out.emit(ToonEvent::Key {
            key: key.clone(),
            line: line.number,
        })?;
        let standing = StreamLine {
            depth,
            ..line.clone()
        };
        if header.keyed {
            emit_keyed_object(reader, &standing, &header, ctx, out)?;
        } else {
            emit_array(reader, &standing, &header, ctx, out)?;
        }
        return Ok(());
    }

    let colon = find_unquoted(content, ':')
        .ok_or_else(|| stream_error(line.number, "missing colon after key"))?;
    let key = decode_stream_key(trim_u0020(&content[..colon]), line.number)?;
    let rest = trim_u0020(&content[colon + 1..]);
    record_stream_key(seen, &key, line.number, ctx)?;
    out.emit(ToonEvent::Key {
        key,
        line: line.number,
    })?;

    if rest.is_empty() {
        let child = reader.peek(ctx)?;
        if let Some(child) = child {
            if child.depth > depth {
                return emit_object(reader, depth + 1, child.number, ctx, out);
            }
        }
        out.emit(ToonEvent::StartObject { line: line.number })?;
        out.emit(ToonEvent::EndObject { line: line.number })?;
        return Ok(());
    }
    if rest == "[]" {
        out.emit(ToonEvent::StartArray {
            length: 0,
            line: line.number,
        })?;
        out.emit(ToonEvent::EndArray { line: line.number })?;
        return Ok(());
    }
    out.emit(ToonEvent::Primitive {
        value: parse_scalar(rest, line.number)?,
        line: line.number,
    })?;
    Ok(())
}

// #endregion

// #region Arrays (§9.1, §9.2, §9.4) and list items (§10)

fn emit_array<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    header: &StreamLine,
    info: &StreamHeader,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    out.emit(ToonEvent::StartArray {
        length: info.length.exact().unwrap_or(usize::MAX),
        line: header.number,
    })?;

    if let Some(fields) = &info.fields {
        assert_no_duplicate_stream_fields(fields, header.number, ctx)?;
        if ctx.extensions && has_complex_stream_fields(fields) {
            return emit_complex_tabular_rows(reader, header, info, fields, ctx, out);
        }
        return emit_tabular_rows(reader, header, info, fields, ctx, out);
    }

    if let Some(inline) = &info.inline {
        let values = split_stream_cells(inline, info.delimiter);
        check_stream_count(
            ctx,
            header.number,
            info.length,
            values.len(),
            "inline-form values",
            "items",
        )?;
        for value in values {
            out.emit(ToonEvent::Primitive {
                value: parse_scalar(value, header.number)?,
                line: header.number,
            })?;
        }
        out.emit(ToonEvent::EndArray {
            line: header.number,
        })?;
        return Ok(());
    }

    // Only at item depth does a leading hyphen introduce a list item.
    let item_depth = reader.content_depth(header.depth + 1, ctx)?;
    let mut items = 0usize;
    loop {
        let line = match reader.peek(ctx)? {
            None => break,
            Some(line) => line,
        };
        if line.depth <= header.depth {
            break;
        }
        line.assert_depth(item_depth)?;
        if !line.content.starts_with("- ") && line.content != "-" {
            break;
        }
        reader.take(ctx)?;
        if items == 0 {
            reader.span_active += 1;
        }
        items += 1;
        emit_list_item(reader, &line, ctx, out)?;
    }
    if items > 0 {
        reader.span_active -= 1;
    }

    let end_line = reader.last_number(header.number);
    check_stream_count(ctx, end_line, info.length, items, "list items", "rows")?;
    out.emit(ToonEvent::EndArray { line: end_line })?;
    Ok(())
}

fn emit_list_item<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    line: &StreamLine,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    if line.content == "-" {
        out.emit(ToonEvent::StartObject { line: line.number })?;
        out.emit(ToonEvent::EndObject { line: line.number })?;
        return Ok(());
    }
    let trimmed = trim_u0020(&line.content[2..]).to_owned();

    if trimmed == "[]" {
        out.emit(ToonEvent::StartArray {
            length: 0,
            line: line.number,
        })?;
        out.emit(ToonEvent::EndArray { line: line.number })?;
        return Ok(());
    }

    let header = check_header_limits(parse_stream_header(&trimmed, line.number, ctx.extensions)?, line.number, ctx)?;

    if let Some(header) = &header {
        if header.key.is_none() {
            // A keyless non-keyed, non-fields header on a hyphen line is the
            // item itself; a fields-bearing or keyed one is only valid at the
            // root (§6, §10).
            if header.keyed || header.fields.is_some() {
                return Err(stream_error(
                    line.number,
                    "keyless fields-bearing header is only valid at the root",
                ));
            }
            return emit_array(reader, line, header, ctx, out);
        }
    }

    let is_object_item = header.is_some() || is_stream_key_value(&trimmed, line.number)?;
    if is_object_item {
        // Object as list item: the first field stands at depth d+1 (§10).
        out.emit(ToonEvent::StartObject { line: line.number })?;
        let mut seen = HashSet::new();
        emit_entry(reader, line, &trimmed, line.depth + 1, ctx, &mut seen, out)?;
        loop {
            let next = match reader.peek(ctx)? {
                None => break,
                Some(next) => next,
            };
            if next.depth != line.depth + 1 {
                break;
            }
            // At field depth a leading hyphen belongs to the key (§5.2).
            reader.take(ctx)?;
            let content = next.content.clone();
            emit_entry(reader, &next, &content, line.depth + 1, ctx, &mut seen, out)?;
        }
        out.emit(ToonEvent::EndObject {
            line: reader.last_number(line.number),
        })?;
        return Ok(());
    }

    out.emit(ToonEvent::Primitive {
        value: parse_scalar(&trimmed, line.number)?,
        line: line.number,
    })?;
    Ok(())
}

// #endregion

// #region Tabular rows (§9.3)

fn emit_tabular_rows<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    header: &StreamLine,
    info: &StreamHeader,
    fields: &[StreamFieldNode],
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    let leaf_count = count_stream_leaves(fields);
    let row_depth = reader.content_depth(header.depth + 1, ctx)?;
    let mut rows = 0usize;
    loop {
        let line = match reader.peek(ctx)? {
            None => break,
            Some(line) => line,
        };
        if line.depth <= header.depth {
            break;
        }
        line.assert_depth(row_depth)?;
        if !is_stream_row(&line.content, info.delimiter) {
            break;
        }
        reader.take(ctx)?;
        if rows == 0 {
            reader.span_active += 1;
        }
        rows += 1;
        let cells = split_stream_cells(&line.content, info.delimiter);
        assert_row_width(cells.len(), leaf_count, line.number, "row cells")?;
        let mut cursor = 0usize;
        emit_row_object(fields, &cells, &mut cursor, line.number, out)?;
    }
    if rows > 0 {
        reader.span_active -= 1;
    }
    let end_line = reader.last_number(header.number);
    check_stream_count(ctx, end_line, info.length, rows, "tabular rows", "rows")?;
    out.emit(ToonEvent::EndArray { line: end_line })?;
    Ok(())
}

/// Row/key-value disambiguation at row depth (§9.3).
fn is_stream_row(content: &str, delimiter: char) -> bool {
    let Some(colon) = find_unquoted(content, ':') else {
        return true;
    };
    find_unquoted(content, delimiter).is_some_and(|index| index < colon)
}

fn emit_row_object<S: EventSink>(
    fields: &[StreamFieldNode],
    cells: &[&str],
    cursor: &mut usize,
    line: usize,
    out: &mut S,
) -> Result<(), ParseError> {
    out.emit(ToonEvent::StartObject { line })?;
    for field in fields {
        out.emit(ToonEvent::Key {
            key: field.name.clone(),
            line,
        })?;
        match &field.children {
            None => {
                let cell = cells[*cursor];
                *cursor += 1;
                out.emit(ToonEvent::Primitive {
                    value: parse_scalar(cell, line)?,
                    line,
                })?;
            }
            Some(children) => emit_row_object(children, cells, cursor, line, out)?,
        }
    }
    out.emit(ToonEvent::EndObject { line })?;
    Ok(())
}

// #endregion

// #region Keyed tabular objects (§9.5)

fn emit_keyed_object<R: BufRead, S: EventSink>(
    reader: &mut StreamReader<R>,
    header: &StreamLine,
    info: &StreamHeader,
    ctx: &StreamCtx,
    out: &mut S,
) -> Result<(), ParseError> {
    let fields = info
        .fields
        .as_ref()
        .expect("keyed header always carries fields");
    assert_no_duplicate_stream_fields(fields, header.number, ctx)?;
    let leaf_count = count_stream_leaves(fields);
    out.emit(ToonEvent::StartObject {
        line: header.number,
    })?;
    let entry_depth = reader.content_depth(header.depth + 1, ctx)?;
    let mut seen = HashSet::new();
    let mut rows = 0usize;
    loop {
        let line = match reader.peek(ctx)? {
            None => break,
            Some(line) => line,
        };
        if line.depth <= header.depth {
            break;
        }
        line.assert_depth(entry_depth)?;
        let colon = find_unquoted(&line.content, ':')
            .ok_or_else(|| stream_error(line.number, "expected a keyed entry row"))?;
        reader.take(ctx)?;
        if rows == 0 {
            reader.span_active += 1;
        }
        rows += 1;
        let key = decode_stream_key(trim_u0020(&line.content[..colon]), line.number)?;
        record_stream_key(&mut seen, &key, line.number, ctx)?;
        out.emit(ToonEvent::Key {
            key,
            line: line.number,
        })?;
        let cells = split_stream_cells(&line.content[colon + 1..], info.delimiter);
        assert_row_width(cells.len(), leaf_count, line.number, "entry row cells")?;
        let mut cursor = 0usize;
        emit_row_object(fields, &cells, &mut cursor, line.number, out)?;
    }
    if rows > 0 {
        reader.span_active -= 1;
    }
    let end_line = reader.last_number(header.number);
    check_stream_count(ctx, end_line, info.length, rows, "entry rows", "rows")?;
    out.emit(ToonEvent::EndObject { line: end_line })?;
    Ok(())
}

// #endregion

// §14.4 makes declared lengths advisory in tolerant mode. Row widths stay exact.
fn assert_row_width(
    got: usize,
    expected: usize,
    line: usize,
    unit: &'static str,
) -> Result<(), ParseError> {
    if got != expected {
        return Err(stream_count_error(line, DeclaredLength::Exact(expected), got, unit));
    }
    Ok(())
}
