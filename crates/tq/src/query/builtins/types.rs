use reddb_io_toon::Value;

use super::super::ast::Expr;
use super::super::eval::{self, Env};
use super::Builtin;

fn select(value: &Value, keep: bool) -> Result<Vec<Value>, String> {
    Ok(if keep {
        vec![value.clone()]
    } else {
        Vec::new()
    })
}

fn iterable(value: &Value) -> bool {
    matches!(value, Value::Array(_) | Value::Object(_))
}

pub(super) const BUILTINS: &[Builtin] = &[
    Builtin::new("arrays", 0, |_, v, _| {
        select(v, matches!(v, Value::Array(_)))
    }),
    Builtin::new("booleans", 0, |_, v, _| {
        select(v, matches!(v, Value::Bool(_)))
    }),
    Builtin::new("infinite", 0, |_, _, _| {
        Ok(vec![Value::Number("inf".into())])
    }),
    Builtin::new("isnan", 0, |_, v, _| numeric_test(v, f64::is_nan)),
    Builtin::new("isinfinite", 0, |_, v, _| numeric_test(v, f64::is_infinite)),
    Builtin::new("iterables", 0, |_, v, _| select(v, iterable(v))),
    Builtin::new("length", 0, |_, v, _| Ok(vec![eval::length(v)?])),
    Builtin::new("nan", 0, |_, _, _| Ok(vec![Value::Number("NaN".into())])),
    Builtin::new("nulls", 0, |_, v, _| select(v, matches!(v, Value::Null))),
    Builtin::new("numbers", 0, |_, v, _| {
        select(v, matches!(v, Value::Number(_)))
    }),
    Builtin::new("objects", 0, |_, v, _| {
        select(v, matches!(v, Value::Object(_)))
    }),
    Builtin::new("scalars", 0, |_, v, _| select(v, !iterable(v))),
    Builtin::new("strings", 0, |_, v, _| {
        select(v, matches!(v, Value::String(_)))
    }),
    Builtin::new("toarray", 0, call_toarray).divergent("`toarray/0` is not defined by jq 1.7.1"),
    Builtin::new("type", 0, |_, v, _| {
        Ok(vec![Value::String(eval::value_kind(v).into())])
    }),
    Builtin::new("values", 0, |_, v, _| select(v, !matches!(v, Value::Null))),
];

fn numeric_test(value: &Value, test: fn(f64) -> bool) -> Result<Vec<Value>, String> {
    Ok(vec![Value::Bool(
        matches!(value, Value::Number(n) if n.parse().is_ok_and(test)),
    )])
}

fn call_toarray(_: &[Expr], input: &Value, _: &Env) -> Result<Vec<Value>, String> {
    let array = match input {
        Value::Array(_) => input.clone(),
        _ => Value::Array(reddb_io_toon::Array::List(vec![input.clone()])),
    };
    Ok(vec![array])
}
