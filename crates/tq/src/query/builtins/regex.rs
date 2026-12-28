use reddb_io_toon::{Array, Value};
use regex::{Captures, Regex, RegexBuilder};
use serde_json::Value as Json;

use super::super::ast::Expr;
use super::super::eval::Env;
use super::Builtin;

pub(super) const BUILTINS: &[Builtin] = &[
    Builtin::new("capture", 1, call_capture),
    Builtin::new("capture", 2, call_capture),
    Builtin::new("gsub", 2, call_gsub),
    Builtin::new("gsub", 3, call_gsub),
    Builtin::new("match", 1, call_match),
    Builtin::new("match", 2, call_match),
    Builtin::new("scan", 1, call_scan),
    Builtin::new("scan", 2, call_scan),
    Builtin::new("split", 2, call_split),
    Builtin::new("splits", 1, call_splits),
    Builtin::new("splits", 2, call_splits),
    Builtin::new("sub", 2, call_sub),
    Builtin::new("sub", 3, call_sub),
    Builtin::new("test", 1, call_test),
    Builtin::new("test", 2, call_test),
];

fn call_gsub(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    substitute(arguments, input, env, true)
}

fn collect_matches(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
    scan: bool,
    render: fn(&str, &Regex, &Captures<'_>) -> Value,
) -> Result<Vec<Value>, String> {
    let value = string_input(input)?;
    let (regex, flags) = evaluated_regex_and_flags(arguments, input, env)?;
    let limit = if scan || flags.contains('g') {
        usize::MAX
    } else {
        1
    };
    let skip_empty = flags.contains('n');
    Ok(regex
        .captures_iter(value)
        .filter(|captures| !skip_empty || !captures[0].is_empty())
        .take(limit)
        .map(|captures| render(value, &regex, &captures))
        .collect())
}

fn call_capture(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    collect_matches(arguments, input, env, false, |_, regex, captures| {
        named_capture_object(regex, captures)
    })
}

fn call_test(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let value = string_input(input)?;
    let (regex, flags) = evaluated_regex_and_flags(arguments, input, env)?;
    let matched = if flags.contains('n') {
        regex.find_iter(value).any(|matched| !matched.is_empty())
    } else {
        regex.is_match(value)
    };
    Ok(vec![Value::Bool(matched)])
}

fn call_match(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    collect_matches(arguments, input, env, false, match_object)
}

fn call_scan(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    collect_matches(arguments, input, env, true, |_, _, captures| {
        if captures.len() == 1 {
            return Value::String(captures[0].to_owned());
        }
        let values = captures
            .iter()
            .skip(1)
            .map(|m| m.map_or(Value::Null, |m| Value::String(m.as_str().to_owned())))
            .collect();
        Value::Array(Array::List(values))
    })
}

fn call_splits(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let value = string_input(input)?;
    let (regex, flags) = evaluated_regex_and_flags(arguments, input, env)?;
    Ok(regex_split(value, &regex, flags.contains('n'))
        .into_iter()
        .map(Value::String)
        .collect())
}

fn call_split(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    call_splits(arguments, input, env).map(|parts| vec![Value::Array(Array::List(parts))])
}

fn call_sub(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    substitute(arguments, input, env, false)
}

fn substitute(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
    global: bool,
) -> Result<Vec<Value>, String> {
    let value = string_input(input)?;
    let (regex, flags) = evaluated_pattern(&arguments[0], arguments.get(2), input, env)?;
    let replace_all = global || flags.contains('g');
    let mut end = 0;
    let mut pieces = Vec::new();
    for captures in regex.captures_iter(value) {
        let matched = captures.get(0).expect("capture zero is the whole match");
        if flags.contains('n') && matched.is_empty() {
            continue;
        }
        let capture_value = named_capture_object(&regex, &captures);
        let replacements = arguments[1]
            .eval(&capture_value, env)?
            .into_iter()
            .map(|replacement| match replacement {
                Value::String(replacement) => Ok(replacement),
                _ => Err("string and replacement cannot be added".to_owned()),
            })
            .collect::<Result<Vec<_>, _>>()?;
        if replacements.is_empty() {
            return Ok(Vec::new());
        }
        pieces.push((&value[end..matched.start()], replacements));
        end = matched.end();
        if !replace_all {
            break;
        }
    }
    let tail = &value[end..];
    let output_count = pieces
        .iter()
        .map(|(_, replacements)| replacements.len())
        .max()
        .unwrap_or(1);
    let mut outputs = Vec::new();
    for index in 0..output_count {
        let mut output = String::new();
        for (literal, replacements) in &pieces {
            let replacement = if replacements.len() == 1 {
                &replacements[0]
            } else if let Some(replacement) = replacements.get(index) {
                replacement
            } else {
                continue;
            };
            output.push_str(literal);
            output.push_str(replacement);
        }
        output.push_str(tail);
        outputs.push(Value::String(output));
    }
    Ok(outputs)
}

fn named_capture_object(regex: &Regex, captures: &Captures<'_>) -> Value {
    let pairs = regex
        .capture_names()
        .zip(captures.iter())
        .filter_map(|(name, matched)| {
            Some((name?.to_owned(), Json::from(matched.map(|m| m.as_str()))))
        });
    Value::from_json_value(Json::Object(pairs.collect()))
}

fn regex_split(value: &str, regex: &Regex, ignore_empty_matches: bool) -> Vec<String> {
    let mut output = Vec::new();
    let mut end = 0;
    for matched in regex.find_iter(value) {
        if ignore_empty_matches && matched.is_empty() {
            continue;
        }
        output.push(value[end..matched.start()].to_owned());
        end = matched.end();
    }
    output.push(value[end..].to_owned());
    output
}

fn evaluated_regex_and_flags(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
) -> Result<(Regex, String), String> {
    evaluated_pattern(&arguments[0], arguments.get(1), input, env)
}

fn evaluated_pattern(
    pattern: &Expr,
    flags: Option<&Expr>,
    input: &Value,
    env: &Env,
) -> Result<(Regex, String), String> {
    let pattern = string_argument(pattern, input, env, "regex")?;
    let flags = flags
        .map(|argument| string_argument(argument, input, env, "flags"))
        .transpose()?
        .unwrap_or_default();
    compile_regex(&pattern, &flags).map(|regex| (regex, flags))
}

fn match_fields(value: &str, matched: Option<regex::Match<'_>>) -> serde_json::Map<String, Json> {
    let fields = match matched {
        Some(m) => [
            ("offset", Json::from(value[..m.start()].chars().count())),
            ("length", Json::from(m.as_str().chars().count())),
            ("string", Json::from(m.as_str())),
        ],
        None => [
            ("offset", (-1).into()),
            ("string", Json::Null),
            ("length", 0.into()),
        ],
    };
    fields.into_iter().map(|(k, v)| (k.into(), v)).collect()
}

fn match_object(value: &str, regex: &Regex, captures: &Captures<'_>) -> Value {
    let mut object = match_fields(value, captures.get(0));
    let groups = regex
        .capture_names()
        .zip(captures.iter())
        .skip(1)
        .map(|(name, matched)| {
            let mut group = match_fields(value, matched);
            group.insert("name".into(), name.into());
            Json::Object(group)
        });
    object.insert("captures".into(), Json::Array(groups.collect()));
    Value::from_json_value(Json::Object(object))
}

fn compile_regex(pattern: &str, flags: &str) -> Result<Regex, String> {
    let mut builder = RegexBuilder::new(pattern);
    for flag in flags.chars() {
        match flag {
            'g' | 'n' => {}
            'i' => {
                builder.case_insensitive(true);
            }
            // jq names these from the matched text's perspective: `m` lets
            // dot cross lines. Rust already gives `s` its whole-text anchor
            // semantics by default; `p` combines those two modes.
            's' => {}
            'm' | 'p' => {
                builder.dot_matches_new_line(true);
            }
            'x' => {
                builder.ignore_whitespace(true);
            }
            // Rust's engine is leftmost-first. Accept jq's longest flag; for
            // patterns whose alternatives agree it is byte-for-byte identical.
            'l' => {}
            _ => return Err(format!("{flags} is not a valid modifier string")),
        }
    }
    builder
        .build()
        .map_err(|error| format!("Regex failure: {error}"))
}

fn string_input(input: &Value) -> Result<&str, String> {
    match input {
        Value::String(value) => Ok(value),
        _ => Err("value cannot be matched, as it is not a string".to_owned()),
    }
}

fn string_argument(
    expression: &Expr,
    input: &Value,
    env: &Env,
    name: &str,
) -> Result<String, String> {
    match expression.eval(input, env)?.as_slice() {
        [Value::String(value)] => Ok(value.clone()),
        [_] => Err(format!("{name} is not a string")),
        _ => Err(format!("{name} must produce one value")),
    }
}
