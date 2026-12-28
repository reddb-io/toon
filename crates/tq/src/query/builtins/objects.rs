use reddb_io_toon::{Array, Value};

use super::super::ast::Expr;
use super::super::eval;
use super::super::eval::Env;
use super::Builtin;

pub(super) const BUILTINS: &[Builtin] = &[
    Builtin::new("from_entries", 0, |_, v, _| {
        Ok(vec![eval::from_entries(v)?])
    }),
    Builtin::new("has", 1, eval::call_has),
    Builtin::new("keys", 0, |_, v, _| Ok(vec![eval::keys(v, true)?])),
    Builtin::new("keys_unsorted", 0, |_, v, _| {
        Ok(vec![eval::keys(v, false)?])
    }),
    Builtin::new("to_entries", 0, |_, v, _| Ok(vec![eval::to_entries(v)?])),
    Builtin::new("walk", 1, call_walk),
    Builtin::new("with_entries", 1, call_with_entries),
];

fn call_with_entries(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    let entries = eval::to_entries(input)?;
    let mapped = eval::call_map(arguments, &entries, env)?;
    Ok(vec![eval::from_entries(&mapped[0])?])
}

fn call_walk(arguments: &[Expr], input: &Value, env: &Env) -> Result<Vec<Value>, String> {
    walk_value(input, &arguments[0], env)
}

fn walk_value(input: &Value, filter: &Expr, env: &Env) -> Result<Vec<Value>, String> {
    let walked = match input {
        Value::Array(array) => {
            let mut values = Vec::new();
            for value in array.values() {
                values.extend(walk_value(&value, filter, env)?);
            }
            Value::Array(Array::List(values))
        }
        Value::Object(document) => {
            let serde_json::Value::Object(map) = document.to_json_value() else {
                unreachable!("document serializes as object");
            };
            let mut walked = serde_json::Map::new();
            for (key, value) in map {
                if let Some(value) = walk_value(&Value::from_json_value(value), filter, env)?
                    .into_iter()
                    .next()
                {
                    walked.insert(key, value.to_json_value());
                }
            }
            Value::from_json_value(serde_json::Value::Object(walked))
        }
        value => value.clone(),
    };
    filter.eval(&walked, env)
}
