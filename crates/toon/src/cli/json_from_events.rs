//! Renders the canonical decode event stream as JSON text, one piece at a
//! time, with no field buffering on the strict path. Mirrors the
//! upstream `@toon-format/cli` writer, including its `indent: 0` compact form.
//!
//! The TypeScript twin is `packages/toon/src/cli/json-from-events.ts`.

use std::collections::HashMap;

use crate::{ToonEvent, Value};

use super::errors::CliError;
use super::io::{CliIo, OutputSink};

#[derive(PartialEq)]
enum Expected {
    ArrayItem,
    ObjectKey,
    ObjectValue,
}

struct Context {
    expected: Expected,
    needs_comma: bool,
}

/// One slot per key, in first occurrence order. Buffer events instead of
/// JSON values to retain number tokens exactly and share the strict writer.
#[derive(Default)]
struct ObjectFields {
    positions: HashMap<String, usize>,
    fields: Vec<Vec<ToonEvent>>,
    current: usize,
}

impl ObjectFields {
    fn select(&mut self, key: &str) {
        self.current = *self.positions.entry(key.to_owned()).or_insert_with(|| {
            self.fields.push(Vec::new());
            self.fields.len() - 1
        });
        self.fields[self.current].clear();
    }
}

/// The event-driven JSON writer. One instance renders one document.
pub struct JsonWriter {
    stack: Vec<Context>,
    objects: Vec<ObjectFields>,
    indent: usize,
}

impl JsonWriter {
    pub fn new(indent: usize) -> Self {
        Self {
            stack: Vec::new(),
            objects: Vec::new(),
            indent,
        }
    }

    /// Delay fields only until their object closes. A top-level array can
    /// release each row without waiting for the remaining rows.
    pub fn write_lenient_event(
        &mut self,
        event: ToonEvent,
        sink: &mut OutputSink,
        io: &mut dyn CliIo,
    ) -> Result<(), CliError> {
        let start = matches!(event, ToonEvent::StartObject { .. });
        match &event {
            ToonEvent::Key { key, .. } => {
                self.objects
                    .last_mut()
                    .ok_or_else(|| mismatched("key outside object"))?
                    .select(key);
            }
            ToonEvent::EndObject { .. } => {
                let object = self
                    .objects
                    .pop()
                    .ok_or_else(|| mismatched("unexpected object end"))?;
                for field in object.fields {
                    if let Some(parent) = self.objects.last_mut() {
                        parent.fields[parent.current].extend(field);
                    } else {
                        for item in field {
                            self.write_event(&item, sink, io)?;
                        }
                    }
                }
            }
            _ => {}
        }
        if let Some(parent) = self.objects.last_mut() {
            parent.fields[parent.current].push(event);
        } else {
            self.write_event(&event, sink, io)?;
        }
        if start {
            self.objects.push(ObjectFields::default());
        }
        Ok(())
    }

    pub fn write_event(
        &mut self,
        event: &ToonEvent,
        sink: &mut OutputSink,
        io: &mut dyn CliIo,
    ) -> Result<(), CliError> {
        match event {
            ToonEvent::StartObject { .. } | ToonEvent::StartArray { .. } => {
                self.value_prefix(sink, io)?;
                let (bracket, expected) = if matches!(event, ToonEvent::StartObject { .. }) {
                    ("{", Expected::ObjectKey)
                } else {
                    ("[", Expected::ArrayItem)
                };
                sink.write(bracket, io)?;
                self.stack.push(Context {
                    expected,
                    needs_comma: false,
                });
            }
            ToonEvent::EndObject { .. } => self.close("}", sink, io)?,
            ToonEvent::EndArray { .. } => self.close("]", sink, io)?,
            ToonEvent::Key { key, .. } => {
                let Some(context) = self
                    .stack
                    .last_mut()
                    .filter(|c| c.expected != Expected::ArrayItem)
                else {
                    return Err(mismatched("key event outside of object context"));
                };
                context.expected = Expected::ObjectValue;
                let separated = std::mem::replace(&mut context.needs_comma, true);
                self.separator(separated, sink, io)?;
                sink.write(&quote(key), io)?;
                sink.write(if self.indent > 0 { ": " } else { ":" }, io)?;
            }
            ToonEvent::Primitive { value, .. } => {
                if self
                    .stack
                    .last()
                    .is_some_and(|c| c.expected == Expected::ObjectKey)
                {
                    return Err(mismatched("primitive event without a preceding key"));
                }
                self.value_prefix(sink, io)?;
                let rendered = match value {
                    // A finite number token's canonical form is JSON number text;
                    // writing it keeps every digit, which a serde_json round
                    // trip would squeeze through an f64.
                    Value::Number(token) if token.parse::<f64>().is_ok_and(f64::is_finite) => {
                        crate::canonical_number(token)
                    }
                    _ => serde_json::to_string(&value.to_json_value())
                        .map_err(|error| CliError::with_cause("Failed to write JSON", error))?,
                };
                sink.write(&rendered, io)?;
                self.value_complete();
            }
        }
        Ok(())
    }

    /// Reports whether the stream closed every container it opened.
    pub fn finish(&self) -> Result<(), CliError> {
        if self.stack.is_empty() {
            return Ok(());
        }
        Err(mismatched(
            "incomplete event stream: unclosed objects or arrays",
        ))
    }

    fn close(
        &mut self,
        bracket: &str,
        sink: &mut OutputSink,
        io: &mut dyn CliIo,
    ) -> Result<(), CliError> {
        let context = self
            .stack
            .pop()
            .filter(|c| (c.expected == Expected::ArrayItem) == (bracket == "]"))
            .ok_or_else(|| mismatched("mismatched container end event"))?;
        if context.needs_comma {
            self.newline_indent(sink, io)?;
        }
        sink.write(bracket, io)?;
        self.value_complete();
        Ok(())
    }

    /// Writes the comma and indentation an array element needs before itself.
    /// Object members are prefixed by their key event instead.
    fn value_prefix(&mut self, sink: &mut OutputSink, io: &mut dyn CliIo) -> Result<(), CliError> {
        match self.stack.last() {
            Some(c) if c.expected == Expected::ArrayItem => self.separator(c.needs_comma, sink, io),
            _ => Ok(()),
        }
    }

    fn separator(
        &self,
        separated: bool,
        sink: &mut OutputSink,
        io: &mut dyn CliIo,
    ) -> Result<(), CliError> {
        if separated {
            sink.write(",", io)?;
        }
        self.newline_indent(sink, io)
    }

    fn newline_indent(&self, sink: &mut OutputSink, io: &mut dyn CliIo) -> Result<(), CliError> {
        if self.indent == 0 {
            return Ok(());
        }
        sink.write("\n", io)?;
        sink.write(&" ".repeat(self.stack.len() * self.indent), io)
    }

    fn value_complete(&mut self) {
        if let Some(context) = self.stack.last_mut() {
            context.needs_comma = true;
            if context.expected != Expected::ArrayItem {
                context.expected = Expected::ObjectKey;
            }
        }
    }
}

/// `JSON.stringify(text)` for an object key.
fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| format!("\"{text}\""))
}

/// An event sequence the writer cannot render is a defect in the decoder, not
/// input the user can fix — but it still has to leave the process cleanly.
fn mismatched(reason: &str) -> CliError {
    CliError::new(format!("Failed to render JSON: {reason}"))
}
