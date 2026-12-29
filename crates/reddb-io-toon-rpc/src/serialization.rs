use crate::error::{ErrorCode, RpcError};
use crate::protocol::{Call, Message, Notification, Request, Response, TOONRPC_VERSION};
use crate::types::{Id, Params};
use reddb_io_toon::{Array, Document, Value as ToonValue};
use serde::Deserialize;
use serde_json::Value;

const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

pub fn from_wire(raw: &[u8]) -> Result<Message, RpcError> {
    let toon_value = decode_wire_value(raw)?;
    if let ToonValue::Array(Array::List(entries)) = toon_value {
        return Ok(message_from_toon_batch(entries));
    }
    let value = match validated_json(toon_value) {
        Ok(value) => value,
        Err(reason) => return Ok(Message::Invalid(reason)),
    };
    Ok(if !value.is_object() {
        Message::Invalid("request must be an object or non-empty array".into())
    } else if value.get("method").is_some() {
        Message::Single(toon_call(value))
    } else if value.get("result").is_some() || value.get("error").is_some() {
        match serde_json::from_value(value) {
            Ok(response) => Message::SingleResponse(response),
            Err(error) => Message::Invalid(error.to_string()),
        }
    } else {
        Message::Invalid("request is missing method".into())
    })
}

/// Decode one response without classifying request-shaped unknown members first.
pub fn response_from_wire(raw: &[u8]) -> Result<Response, RpcError> {
    response_from_toon(decode_wire_value(raw)?)
}

/// Validate one already-decoded response document, such as a batch entry.
pub(crate) fn response_from_toon(toon_value: ToonValue) -> Result<Response, RpcError> {
    let value = validated_json(toon_value).map_err(RpcError::InvalidRequest)?;
    serde_json::from_value(value).map_err(|error| RpcError::InvalidRequest(error.to_string()))
}

pub(crate) fn decode_wire_value(raw: &[u8]) -> Result<ToonValue, RpcError> {
    let text = std::str::from_utf8(raw)
        .map_err(|e| RpcError::ParseError(format!("invalid UTF-8: {}", e)))?;
    reddb_io_toon::decode(text)
        .map_err(|e| RpcError::ParseError(format!("TOON parse error: {}", e.message())))
}

fn validated_json(value: ToonValue) -> Result<Value, String> {
    validate_toon_value(&value)?;
    Ok(value.into_json_value())
}

fn message_from_toon_batch(entries: Vec<ToonValue>) -> Message {
    if entries.is_empty() {
        return Message::Invalid("empty batch".into());
    }

    let validated = entries.into_iter().map(validated_json).collect::<Vec<_>>();
    let responses = validated
        .iter()
        .map(|entry| {
            let value = entry.as_ref().ok()?;
            if value.get("method").is_some()
                || (value.get("result").is_none() && value.get("error").is_none())
            {
                return None;
            }
            Response::deserialize(value).ok()
        })
        .collect::<Option<Vec<_>>>();
    if let Some(responses) = responses {
        return Message::BatchResponse(responses);
    }
    Message::Batch(
        validated
            .into_iter()
            .map(|entry| match entry {
                Ok(value) if value.is_object() => toon_call(value),
                Ok(_) => Call::Invalid("batch entry must be an object".into()),
                Err(reason) => Call::Invalid(reason),
            })
            .collect(),
    )
}

pub fn to_wire(msg: &Message) -> Result<Vec<u8>, RpcError> {
    validate_outbound_message(msg).map_err(RpcError::SerializationError)?;
    let json_value = serde_json::to_value(msg)
        .map_err(|e| RpcError::SerializationError(format!("JSON serialize error: {}", e)))?;
    validate_core_value(&json_value).map_err(RpcError::SerializationError)?;

    encode_value(ToonValue::from_json_value(json_value))
}

fn encode_value(value: ToonValue) -> Result<Vec<u8>, RpcError> {
    reddb_io_toon::encode(&value)
        .map(String::into_bytes)
        .map_err(|e| RpcError::SerializationError(format!("TOON encode error: {e}")))
}

fn envelope() -> Document {
    let mut doc = Document::default();
    doc.set("toonrpc", ToonValue::String(TOONRPC_VERSION.to_owned()));
    doc
}

fn toon_id(id: &Id) -> ToonValue {
    match id {
        Id::Null => ToonValue::Null,
        Id::String(value) => ToonValue::String(value.clone()),
        Id::Number(value) => ToonValue::Number(value.to_string()),
    }
}

pub(crate) fn encode_client_call(
    method: &str,
    params: Params,
    id: Option<&Id>,
) -> Result<Vec<u8>, RpcError> {
    validate_version_and_method(TOONRPC_VERSION, method).map_err(RpcError::SerializationError)?;
    if let Some(Id::Number(value)) = id {
        if value.unsigned_abs() > MAX_SAFE_INTEGER as u64 {
            return Err(RpcError::SerializationError(format!(
                "core integer is outside the safe range: {value}"
            )));
        }
    }
    let mut doc = envelope();
    doc.set("method", ToonValue::String(method.to_owned()));
    let params = match params {
        Params::Absent => None,
        Params::ByPosition(values) => Some(Value::Array(values)),
        Params::ByName(values) => Some(Value::Object(values)),
    };
    if let Some(params) = params {
        validate_core_value(&params).map_err(RpcError::SerializationError)?;
        doc.set("params", ToonValue::from_json_value(params));
    }
    if let Some(id) = id {
        doc.set("id", toon_id(id));
    }
    encode_value(ToonValue::Object(doc))
}

pub(crate) fn encode_validated_result(result: Value, id: &Id) -> Result<Vec<u8>, RpcError> {
    let mut doc = envelope();
    doc.set("result", ToonValue::from_json_value(result));
    doc.set("id", toon_id(id));
    encode_value(ToonValue::Object(doc))
}

fn validate_outbound_message(message: &Message) -> Result<(), String> {
    match message {
        Message::Single(call) => validate_outbound_call(call),
        Message::Batch(calls) if calls.is_empty() => Err("request batch must not be empty".into()),
        Message::Batch(calls) => calls.iter().try_for_each(validate_outbound_call),
        Message::SingleResponse(response) => validate_outbound_response(response),
        Message::BatchResponse(responses) if responses.is_empty() => {
            Err("response batch must not be empty".into())
        }
        Message::BatchResponse(responses) => {
            responses.iter().try_for_each(validate_outbound_response)
        }
        Message::Invalid(_) => Err("cannot encode an invalid RPC document".into()),
    }
}

fn validate_outbound_call(call: &Call) -> Result<(), String> {
    match call {
        Call::Request(request) => validate_version_and_method(&request.toonrpc, &request.method),
        Call::Notification(notification) => {
            validate_version_and_method(&notification.toonrpc, &notification.method)
        }
        Call::Invalid(_) => Err("cannot encode an invalid request".into()),
    }
}

fn validate_version_and_method(version: &str, method: &str) -> Result<(), String> {
    if version != TOONRPC_VERSION {
        return Err("invalid toonrpc version".into());
    }
    if method.is_empty() {
        return Err("method must be a non-empty string".into());
    }
    Ok(())
}

fn validate_outbound_response(response: &Response) -> Result<(), String> {
    if response.toonrpc != TOONRPC_VERSION {
        return Err("invalid toonrpc version".into());
    }
    match (&response.result, &response.error) {
        (Some(_), None) => Ok(()),
        (None, Some(error)) => validate_outbound_error_code(error.code),
        _ => Err("response must contain exactly one of result and error".into()),
    }
}

fn validate_outbound_error_code(code: ErrorCode) -> Result<(), String> {
    match code {
        ErrorCode::ServerError(offset) if !ErrorCode::is_valid_server_offset(offset) => {
            Err("server error offset must be between 0 and 99".into())
        }
        _ => Ok(()),
    }
}

fn toon_call(value: Value) -> Call {
    decode_call(value, "toonrpc", TOONRPC_VERSION)
}

/// Decode one request entry that is already a JSON value.
pub(crate) fn decode_call(value: Value, version_key: &str, version: &str) -> Call {
    let Value::Object(mut object) = value else {
        return Call::Invalid("request must be an object".into());
    };
    if object.get(version_key).and_then(Value::as_str) != Some(version) {
        return Call::Invalid("invalid toonrpc version".into());
    }

    let method = match object.remove("method") {
        Some(Value::String(method)) if !method.is_empty() => method,
        _ => return Call::Invalid("method must be a non-empty string".into()),
    };
    let params = match object.remove("params") {
        None => Params::Absent,
        Some(Value::Array(values)) => Params::ByPosition(values),
        Some(Value::Object(values)) => Params::ByName(values),
        Some(_) => return Call::Invalid("params must be an array or object".into()),
    };

    match object.remove("id") {
        Some(value) => match decode_id(value) {
            Ok(id) => Call::Request(Request::new(method, params, id)),
            Err(reason) => Call::Invalid(reason),
        },
        None => Call::Notification(Notification::new(method, params)),
    }
}

fn decode_id(value: Value) -> Result<Id, String> {
    match value {
        Value::Null => Ok(Id::Null),
        Value::String(value) => Ok(Id::String(value)),
        Value::Number(value) => value
            .as_i64()
            .filter(|value| value.unsigned_abs() <= MAX_SAFE_INTEGER as u64)
            .map(Id::Number)
            .ok_or_else(|| "id must be a safe integer, string, or null".into()),
        _ => Err("id must be a safe integer, string, or null".into()),
    }
}

fn validate_toon_value(value: &ToonValue) -> Result<(), String> {
    match value {
        ToonValue::Array(Array::List(values)) => values.iter().try_for_each(validate_toon_value),
        ToonValue::Object(object) => object.values().try_for_each(validate_toon_value),
        ToonValue::Number(raw) => validate_number(raw),
        ToonValue::Bool(_) | ToonValue::Null | ToonValue::String(_) => Ok(()),
    }
}

pub(crate) fn validate_core_value(value: &Value) -> Result<(), String> {
    let mut pending = vec![value];
    while let Some(value) = pending.pop() {
        match value {
            Value::Array(values) => pending.extend(values),
            Value::Object(object) => pending.extend(object.values()),
            Value::Number(number) => {
                if !number.as_f64().is_some_and(|n| {
                    n.is_finite() && (n.fract() != 0.0 || n.abs() <= MAX_SAFE_INTEGER)
                }) {
                    validate_number(&number.to_string())?;
                }
            }
            Value::Bool(_) | Value::Null | Value::String(_) => {}
        }
    }
    Ok(())
}

pub(crate) fn validate_response_depth(response: &Response, in_batch: bool) -> Result<(), String> {
    let mut pending = Vec::new();
    let depth = usize::from(in_batch);
    if depth + usize::from(response.error.is_some()) > reddb_io_toon::DEFAULT_MAX_DEPTH {
        return Err("maximum TOON nesting depth exceeded".into());
    }
    fn object_member(value: &Value, depth: usize) -> Option<(&Value, usize)> {
        match value {
            Value::Object(_) => Some((value, depth + 1)),
            Value::Array(_) => Some((value, depth)),
            _ => None,
        }
    }
    if let Some(result) = &response.result {
        pending.extend(object_member(result, depth));
    }
    if let Some(data) = response.error.as_ref().and_then(|e| e.data.as_ref()) {
        pending.extend(object_member(data, depth + 1));
    }
    while let Some((value, depth)) = pending.pop() {
        if depth > reddb_io_toon::DEFAULT_MAX_DEPTH {
            return Err("maximum TOON nesting depth exceeded".into());
        }
        match value {
            Value::Object(object) => {
                pending.extend(object.values().filter_map(|v| object_member(v, depth)))
            }
            Value::Array(values) => pending.extend(
                values
                    .iter()
                    .filter(|value| value.is_object() || value.is_array())
                    .map(|value| (value, depth + 1)),
            ),
            _ => {}
        }
    }
    Ok(())
}

fn validate_number(raw: &str) -> Result<(), String> {
    let number = raw
        .parse::<f64>()
        .map_err(|_| format!("invalid core number: {raw}"))?;
    if !number.is_finite() {
        return Err(format!("core number must be finite: {raw}"));
    }
    if number.fract() == 0.0 && number.abs() > MAX_SAFE_INTEGER {
        return Err(format!("core integer is outside the safe range: {raw}"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn client_codec_matches_public_wire_bytes_and_errors() {
        for id in [
            None,
            Some(Id::Null),
            Some(Id::Number(-9_007_199_254_740_991)),
            Some(Id::String("id,\n\u{1f525}".into())),
            Some(Id::Number(9_007_199_254_740_992)),
        ] {
            for params in [
                Params::Absent,
                Params::ByName(Default::default()),
                Params::ByPosition(vec![json!({"z": 1.25, "a": ["\u{e1}", "\u{1f525}", null]})]),
                Params::ByName(
                    [("key".into(), json!(9_007_199_254_740_992_i64))]
                        .into_iter()
                        .collect(),
                ),
            ] {
                for method in ["tools/call", ""] {
                    let call = match id.clone() {
                        Some(id) => Call::Request(Request::new(method.into(), params.clone(), id)),
                        None => {
                            Call::Notification(Notification::new(method.into(), params.clone()))
                        }
                    };
                    assert_eq!(
                        encode_client_call(method, params.clone(), id.as_ref())
                            .map_err(|e| e.to_string()),
                        to_wire(&Message::Single(call)).map_err(|e| e.to_string())
                    );
                }
            }
        }
    }

    #[test]
    fn decoded_batches_preserve_nested_values_and_per_entry_errors() {
        let request = Request::new(
            "tools/call".into(),
            Params::ByPosition(vec![json!({"x": ["a\nb", true, null, -0.25]})]),
            Id::String("key".into()),
        );
        let call = Message::Single(Call::Request(request.clone()));
        let entry = decode_wire_value(&to_wire(&call).unwrap()).unwrap();
        let batch = ToonValue::Array(Array::List(vec![
            entry,
            ToonValue::Number("9007199254740992".into()),
        ]));
        assert_eq!(
            from_wire(&encode_value(batch).unwrap()).unwrap(),
            Message::Batch(vec![
                Call::Request(request),
                Call::Invalid("core integer is outside the safe range: 9007199254740992".into())
            ])
        );

        let responses = Message::BatchResponse(vec![
            Response::success(json!({"rows": [{"name": "a\nb"}]}), Id::Number(9)),
            Response::success(Value::Null, Id::String("key".into())),
        ]);
        assert_eq!(from_wire(&to_wire(&responses).unwrap()).unwrap(), responses);
    }

    #[test]
    fn result_codec_matches_public_wire_bytes() {
        for id in [
            Id::Null,
            Id::String("id,\n\u{1f525}".into()),
            Id::Number(-25),
        ] {
            for value in [
                Value::Null,
                json!({"z": "x: y", "a": 12, "b": ["\u{e1}rvore", true, "\u{1f525}"]}),
                json!([{"a": 123}, {"a": -0.25}]),
            ] {
                let response = Response::success(value.clone(), id.clone());
                assert_eq!(
                    encode_validated_result(value, &id).unwrap(),
                    to_wire(&Message::SingleResponse(response)).unwrap()
                );
            }
        }
    }
}
