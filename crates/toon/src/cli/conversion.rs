//! The two conversions the `toon` CLI performs, over the canonical
//! event-stream codec: JSON to TOON and TOON back to JSON. Results go to
//! stdout or to `--output`; every diagnostic goes to stderr, so a pipeline
//! stays clean. The TypeScript twin is
//! `packages/toon/src/cli/conversion.ts`.

use std::path::PathBuf;

use crate::{
    decode_event_reader, encode_with_options, DecodeStreamOptions, EncodeOptions, ParseError, Value,
};

use super::errors::CliError;
use super::io::{
    format_input_label, open_line_reader, read_input, relative_label, CliIo, InputSource,
    OutputSink, Recorder, INVALID_UTF8,
};
use super::json_from_events::JsonWriter;
use super::token_stats::format_statistics;

/// What both conversions need: where the document comes from, where it goes,
/// and the indentation both codecs are configured with.
pub struct Conversion {
    pub input: InputSource,
    pub output: Option<PathBuf>,
    pub indent_size: usize,
    pub profile: crate::ToonProfile,
}

pub fn encode_to_toon(
    config: &Conversion,
    delimiter: char,
    stats: bool,
    io: &mut dyn CliIo,
) -> Result<(), CliError> {
    let json = read_input(&config.input, io)?;
    let value = Value::from_json_str(&json)
        .map_err(|error| CliError::with_cause(format!("Failed to parse JSON: {error}"), error))?;

    let toon = encode_with_options(
        &value,
        EncodeOptions {
            profile: config.profile,
            delimiter,
            indent_size: config.indent_size,
            ..EncodeOptions::default()
        },
    )
    .map_err(|error| CliError::with_cause(format!("Failed to encode TOON: {error}"), error))?;

    let mut sink = OutputSink::open(config.output.as_deref())?;
    sink.write(&toon, io)?;
    sink.finish(io)?;

    report_written("Encoded", config, io);

    if stats {
        io.stderr(&format_statistics(&json, &toon));
    }
    Ok(())
}

pub fn decode_to_json(
    config: &Conversion,
    strict: bool,
    io: &mut dyn CliIo,
) -> Result<(), CliError> {
    let (reader, recorder) = open_line_reader(&config.input, io)?;
    let events = decode_event_reader(
        reader,
        &DecodeStreamOptions {
            profile: config.profile,
            indent: config.indent_size,
            strict,
            ..DecodeStreamOptions::default()
        },
    );

    let mut writer = JsonWriter::new(config.indent_size);
    let mut sink = OutputSink::open(config.output.as_deref())?;

    for event in events {
        let event = event.map_err(|error| describe_decode_failure(&error, &recorder))?;
        if strict {
            writer.write_event(&event, &mut sink, io)?;
        } else {
            writer.write_lenient_event(event, &mut sink, io)?;
        }
    }
    writer.finish()?;
    sink.finish(io)?;

    report_written("Decoded", config, io);
    Ok(())
}

/// Validates the input without producing a result: stdout stays empty and the
/// verdict goes to stderr, so `toon --check` gates a pipeline on its exit
/// code. TOON is decoded in full; JSON is parsed and encoded, proving it is
/// TOON-able.
pub fn check_input(
    config: &Conversion,
    decode: bool,
    delimiter: char,
    strict: bool,
    io: &mut dyn CliIo,
) -> Result<(), CliError> {
    let label = format_input_label(&config.input, io.cwd());
    if decode {
        let (reader, recorder) = open_line_reader(&config.input, io)?;
        let events = decode_event_reader(
            reader,
            &DecodeStreamOptions {
                profile: config.profile,
                indent: config.indent_size,
                strict,
                ..DecodeStreamOptions::default()
            },
        );
        for event in events {
            event.map_err(|error| describe_decode_failure(&error, &recorder))?;
        }
        io.stderr(&format!("✔ Valid TOON `{label}`\n"));
        return Ok(());
    }

    let json = read_input(&config.input, io)?;
    let value = Value::from_json_str(&json)
        .map_err(|error| CliError::with_cause(format!("Failed to parse JSON: {error}"), error))?;
    encode_with_options(
        &value,
        EncodeOptions {
            profile: config.profile,
            delimiter,
            indent_size: config.indent_size,
            ..EncodeOptions::default()
        },
    )
    .map_err(|error| CliError::with_cause(format!("Failed to encode TOON: {error}"), error))?;
    io.stderr(&format!("✔ Valid JSON `{label}`\n"));
    Ok(())
}

/// The byte reader can fail before the grammar sees a line of text.
fn describe_decode_failure(error: &ParseError, recorder: &Recorder) -> CliError {
    if recorder.saw_invalid_utf8() {
        return CliError::new(INVALID_UTF8);
    }
    let line = error.line();
    CliError::decode(line, &error.detail(), recorder.line(line).as_deref())
}

fn report_written(verb: &str, config: &Conversion, io: &mut dyn CliIo) {
    let Some(output) = &config.output else {
        return;
    };
    let input_label = format_input_label(&config.input, io.cwd());
    let output_label = relative_label(io.cwd(), output);
    io.stderr(&format!("✔ {verb} `{input_label}` → `{output_label}`\n"));
}
