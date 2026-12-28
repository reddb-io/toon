use std::cmp::Ordering;

use reddb_io_toon::{Array, Value};

use super::super::ast::Expr;
use super::super::eval::{self, is_truthy, number_value, value_kind, Env};
use super::super::ordering::compare_key_json;
use super::Builtin;

pub(super) const BUILTINS: &[Builtin] = &[
    Builtin::new("all", 0, |a, v, e| call_all_any(a, v, e, true)),
    Builtin::new("all", 1, |a, v, e| call_all_any(a, v, e, true)),
    Builtin::new("all", 2, |a, v, e| call_all_any(a, v, e, true)),
    Builtin::new("any", 0, |a, v, e| call_all_any(a, v, e, false)),
    Builtin::new("any", 1, |a, v, e| call_all_any(a, v, e, false)),
    Builtin::new("any", 2, |a, v, e| call_all_any(a, v, e, false)),
    Builtin::new("contains", 1, call_contains),
    Builtin::new("first", 0, |a, v, e| endpoint(a, v, e, false)),
    Builtin::new("first", 1, |a, v, e| endpoint(a, v, e, false)),
    Builtin::new("flatten", 0, call_flatten),
    Builtin::new("flatten", 1, call_flatten),
    Builtin::new("group_by", 1, eval::call_group_by),
    Builtin::new("index", 1, |a, v, e| {
        search_results(a, v, e, SearchResult::First)
    }),
    Builtin::new("indices", 1, |a, v, e| {
        search_results(a, v, e, SearchResult::All)
    }),
    Builtin::new("inside", 1, call_inside),
    Builtin::new("last", 0, |a, v, e| endpoint(a, v, e, true)),
    Builtin::new("last", 1, |a, v, e| endpoint(a, v, e, true)),
    Builtin::new("limit", 2, call_limit),
    Builtin::new("map", 1, eval::call_map),
    Builtin::new("max", 0, call_max),
    Builtin::new("max_by", 1, eval::call_max_by),
    Builtin::new("min", 0, call_min),
    Builtin::new("min_by", 1, eval::call_min_by),
    Builtin::new("nth", 1, call_nth),
    Builtin::new("nth", 2, call_nth),
    Builtin::new("range", 1, call_range),
    Builtin::new("range", 2, call_range),
    Builtin::new("range", 3, call_range),
    Builtin::new("reverse", 0, call_reverse),
    Builtin::new("rindex", 1, |a, v, e| {
        search_results(a, v, e, SearchResult::Last)
    }),
    Builtin::new("sort", 0, call_sort),
    Builtin::new("sort_by", 1, eval::call_sort_by),
    Builtin::new("transpose", 0, call_transpose),
    Builtin::new("unique", 0, eval::call_unique),
    Builtin::new("unique_by", 1, call_unique_by),
    Builtin::new("until", 2, |a, v, e| iterate_condition(a, v, e, false)),
    Builtin::new("while", 2, |a, v, e| iterate_condition(a, v, e, true)),
];

fn call_sort(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    let mut values = array_values(input, "number cannot be sorted, as it is not an array")?;
    values.sort_by(compare_values);
    Ok(vec![Value::Array(Array::List(values))])
}

fn call_reverse(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    let mut values = match input {
        Value::Array(array) => array.values(),
        _ => return Err(cannot_index_with_number(input)),
    };
    values.reverse();
    Ok(vec![Value::Array(Array::List(values))])
}

fn call_min(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    min_max(input, false).map(|value| vec![value])
}

fn call_max(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    min_max(input, true).map(|value| vec![value])
}

fn min_max(input: &Value, max: bool) -> Result<Value, String> {
    let values = array_values(input, "value cannot be iterated over")?;
    let selected = if max {
        values.into_iter().max_by(compare_values)
    } else {
        values.into_iter().min_by(compare_values)
    };
    Ok(selected.unwrap_or(Value::Null))
}

fn call_unique_by(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let mut keyed = eval::keyed_array_values(input, &arguments[0], env)?;
    keyed.sort_by(|left, right| compare_key_json(&left.0, &right.0));
    keyed.dedup_by(|left, right| left.0 == right.0);
    Ok(vec![Value::Array(Array::List(
        keyed.into_iter().map(|(_, value)| value).collect(),
    ))])
}

fn call_flatten(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let depth = if arguments.is_empty() {
        usize::MAX
    } else {
        let depth = single_value(&arguments[0], input, env, "flatten depth")?;
        let number = as_number(&depth, "flatten depth must be a number")?;
        if number < 0.0 {
            return Err("flatten depth must not be negative".to_owned());
        }
        number.ceil() as usize
    };
    let values = array_values(input, "Cannot iterate over number")?;
    let mut flattened = Vec::new();
    flatten_values(values, depth, &mut flattened);
    Ok(vec![Value::Array(Array::List(flattened))])
}

fn flatten_values(values: Vec<Value>, depth: usize, output: &mut Vec<Value>) {
    for value in values {
        if depth > 0 {
            if let Value::Array(array) = value {
                flatten_values(array.values(), depth.saturating_sub(1), output);
                continue;
            }
        }
        output.push(value);
    }
}

fn call_range(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let numbers = arguments
        .iter()
        .map(|argument| {
            argument
                .eval(input, env)?
                .into_iter()
                .map(|value| as_number(&value, "Range bounds must be numeric"))
                .collect::<Result<Vec<_>, _>>()
        })
        .collect::<Result<Vec<_>, _>>()?;
    let (starts, ends, steps): (&[f64], &[f64], &[f64]) = match numbers.as_slice() {
        [end] => (&[0.0], end, &[1.0]),
        [start, end] => (start, end, &[1.0]),
        [start, end, step] => (start, end, step),
        _ => unreachable!(),
    };
    let mut output = Vec::new();
    for &start in starts {
        for &end in ends {
            for &step in steps {
                append_range(start, end, step, &mut output)?;
            }
        }
    }
    Ok(output)
}

fn append_range(
    mut current: f64,
    end: f64,
    step: f64,
    output: &mut Vec<Value>,
) -> Result<(), String> {
    while (step > 0.0 && current < end) || (step < 0.0 && current > end) {
        output.push(number_value(current)?);
        current += step;
        if output.len() > 1_000_000 {
            return Err("range produced too many values for the eager evaluator".to_owned());
        }
    }
    Ok(())
}

fn endpoint(args: &[Expr], input: &Value, env: &Env, last: bool) -> Result<Vec<Value>, String> {
    if let Some(filter) = args.first() {
        let mut values = filter.eval(input, env)?.into_iter();
        let selected = if last {
            values.next_back()
        } else {
            values.next()
        };
        return Ok(selected.into_iter().collect());
    }
    let values = match input {
        Value::Null => return Ok(vec![Value::Null]),
        Value::Array(Array::List(values)) => values,
        _ => return Err(cannot_index_with_number(input)),
    };
    let selected = if last { values.last() } else { values.first() };
    Ok(vec![selected.cloned().unwrap_or(Value::Null)])
}

fn call_nth(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let index = single_value(&arguments[0], input, env, "nth index")?;
    let number = as_number(&index, "nth index must be a number")?;
    if arguments.len() == 1 {
        if matches!(input, Value::Null) {
            return Ok(vec![Value::Null]);
        }
        let values = match input {
            Value::Array(Array::List(values)) => values,
            _ => return Err(cannot_index_with_number(input)),
        };
        let index = if number < 0.0 {
            values.len().checked_sub((-number).trunc() as usize)
        } else {
            Some(number.trunc() as usize)
        };
        return Ok(vec![index
            .and_then(|index| values.get(index).cloned())
            .unwrap_or(Value::Null)]);
    }
    if number < 0.0 {
        return Err("nth doesn't support negative indices".to_owned());
    }
    Ok(arguments[1]
        .eval(input, env)?
        .into_iter()
        .nth(number.ceil() as usize)
        .into_iter()
        .collect())
}

fn call_limit(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let count = single_value(&arguments[0], input, env, "limit count")?;
    let count = as_number(&count, "limit count must be numeric")?;
    let values = arguments[1].eval(input, env)?;
    if count < 0.0 {
        return Ok(values);
    }
    Ok(values.into_iter().take(count.ceil() as usize).collect())
}

fn iterate_condition(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
    emit_while_true: bool,
) -> Result<Vec<Value>, String> {
    let mut pending = vec![input.clone()];
    let mut output = Vec::new();
    let mut iterations = 0_usize;
    while let Some(value) = pending.pop() {
        let condition = arguments[0].eval(&value, env)?;
        let truthy = condition.iter().any(is_truthy);
        let continue_iterating = if emit_while_true { truthy } else { !truthy };
        if (emit_while_true && truthy) || (!emit_while_true && !continue_iterating) {
            output.push(value.clone());
        }
        if continue_iterating {
            let mut next = arguments[1].eval(&value, env)?;
            next.reverse();
            pending.extend(next);
        }
        iterations += 1;
        if iterations > 1_000_000 {
            return Err("iteration limit exceeded in eager evaluator".to_owned());
        }
    }
    Ok(output)
}

fn call_all_any(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
    all: bool,
) -> Result<Vec<Value>, String> {
    let generated = match arguments {
        [] | [_] => match input {
            Value::Array(array) => array.values(),
            _ => return Err(format!("Cannot iterate over {}", value_kind(input))),
        },
        [generator, _] => generator.eval(input, env)?,
        _ => unreachable!("all/any arity is checked by dispatch"),
    };
    let mut result = all;
    for value in generated {
        let satisfied = if let Some(condition) = arguments.last() {
            condition
                .eval(&value, env)?
                .iter()
                .all(|item| is_truthy(item) == all)
        } else {
            is_truthy(&value) == all
        };
        if !satisfied {
            result = !all;
        }
    }
    Ok(vec![Value::Bool(result)])
}

fn call_contains(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    arguments[0]
        .eval(input, env)?
        .into_iter()
        .map(|value| contains_value(input, &value).map(Value::Bool))
        .collect()
}

fn call_inside(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    arguments[0]
        .eval(input, env)?
        .into_iter()
        .map(|value| contains_value(&value, input).map(Value::Bool))
        .collect()
}

fn contains_value(container: &Value, sought: &Value) -> Result<bool, String> {
    match (container, sought) {
        (Value::String(container), Value::String(sought)) => Ok(container.contains(sought)),
        (Value::Array(Array::List(available)), Value::Array(Array::List(items))) => {
            Ok(items.iter().all(|item| {
                available
                    .iter()
                    .any(|candidate| contains_value(candidate, item).unwrap_or(false))
            }))
        }
        (Value::Object(container), Value::Object(sought)) => {
            let serde_json::Value::Object(sought) = sought.to_json_value() else {
                unreachable!("object serializes as object");
            };
            for (key, value) in sought {
                let Some(candidate) = container.get(&key) else {
                    return Ok(false);
                };
                if !contains_value(candidate, &Value::from_json_value(value))? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        (Value::Null, Value::Null)
        | (Value::Bool(_), Value::Bool(_))
        | (Value::Number(_), Value::Number(_)) => {
            Ok(container.to_json_value() == sought.to_json_value())
        }
        _ => Err("values cannot have their containment checked".to_owned()),
    }
}

enum SearchResult {
    All,
    First,
    Last,
}

fn search_results(
    arguments: &[Expr],
    input: &Value,
    env: &Env,
    result: SearchResult,
) -> Result<Vec<Value>, String> {
    arguments[0]
        .eval(input, env)?
        .into_iter()
        .map(|sought| {
            if matches!(input, Value::Null) {
                return Ok(Value::Null);
            }
            let indices = find_indices(input, &sought)?;
            Ok(match result {
                SearchResult::All => Value::Array(Array::List(
                    indices
                        .into_iter()
                        .map(|index| Value::Number(index.to_string()))
                        .collect(),
                )),
                SearchResult::First | SearchResult::Last => {
                    let index = if matches!(result, SearchResult::First) {
                        indices.first()
                    } else {
                        indices.last()
                    };
                    index
                        .map(|i| Value::Number(i.to_string()))
                        .unwrap_or(Value::Null)
                }
            })
        })
        .collect()
}

fn find_indices(input: &Value, sought: &Value) -> Result<Vec<usize>, String> {
    match (input, sought) {
        (Value::String(input), Value::String(sought)) => {
            let input = input.chars().collect::<Vec<_>>();
            let sought = sought.chars().collect::<Vec<_>>();
            Ok(subslice_indices(&input, &sought))
        }
        (Value::Array(Array::List(input)), Value::Array(Array::List(sought))) => {
            Ok(subslice_indices(input, sought))
        }
        (Value::Array(Array::List(input)), sought) => {
            Ok(subslice_indices(input, std::slice::from_ref(sought)))
        }
        (Value::String(_), _) => Err("Cannot index string with number".to_owned()),
        _ => Err("Cannot index value".to_owned()),
    }
}

fn subslice_indices<T: PartialEq>(input: &[T], sought: &[T]) -> Vec<usize> {
    if sought.is_empty() || sought.len() > input.len() {
        return Vec::new();
    }
    input
        .windows(sought.len())
        .enumerate()
        .filter_map(|(index, window)| (window == sought).then_some(index))
        .collect()
}

fn call_transpose(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    let rows = match input {
        Value::Array(array) => array.values(),
        _ => return Err(cannot_index_with_number(input)),
    };
    let rows = rows
        .into_iter()
        .map(|row| match row {
            Value::Array(array) => Ok(array.values()),
            value => Err(cannot_index_with_number(&value)),
        })
        .collect::<Result<Vec<_>, _>>()?;
    let width = rows.iter().map(Vec::len).max().unwrap_or(0);
    let columns = (0..width)
        .map(|column| {
            Value::Array(Array::List(
                rows.iter()
                    .map(|row| row.get(column).cloned().unwrap_or(Value::Null))
                    .collect(),
            ))
        })
        .collect();
    Ok(vec![Value::Array(Array::List(columns))])
}

fn array_values(input: &Value, error: &str) -> Result<Vec<Value>, String> {
    match input {
        Value::Array(array) => Ok(array.values()),
        _ => Err(error.to_owned()),
    }
}

fn single_value(filter: &Expr, input: &Value, env: &Env, name: &str) -> Result<Value, String> {
    let values = filter.eval(input, env)?;
    match values.as_slice() {
        [value] => Ok(value.clone()),
        _ => Err(format!("{name} must produce one value")),
    }
}

fn as_number(value: &Value, error: &str) -> Result<f64, String> {
    match value {
        Value::Number(value) => value.parse().map_err(|_| error.to_owned()),
        _ => Err(error.to_owned()),
    }
}

fn cannot_index_with_number(value: &Value) -> String {
    format!("Cannot index {} with number", value_kind(value))
}

fn compare_values(left: &Value, right: &Value) -> Ordering {
    compare_key_json(&left.to_json_value(), &right.to_json_value())
}
