use std::collections::HashMap;
use std::sync::Arc;

use crate::error::{Error, ErrorCode, RpcError};
use crate::protocol::{Call, Message, Response};
use crate::types::{Id, Params, Value};

type Handler = dyn Fn(Params, Id) -> Result<Value, RpcError> + Send + Sync;

#[derive(Clone)]
pub struct Dispatcher {
    methods: Arc<HashMap<String, Arc<Handler>>>,
    max_batch_length: usize,
}

impl Dispatcher {
    pub fn new() -> Self {
        Self {
            methods: Arc::new(HashMap::new()),
            max_batch_length: crate::limits::DEFAULT_MAX_BATCH_LENGTH,
        }
    }

    /// Refuse a batch longer than this with a single Invalid Request.
    pub fn with_max_batch_length(mut self, max_batch_length: usize) -> Self {
        self.max_batch_length = max_batch_length;
        self
    }

    pub fn max_batch_length(&self) -> usize {
        self.max_batch_length
    }

    pub fn register<F>(&mut self, method: impl Into<String>, handler: F)
    where
        F: Fn(Params, Id) -> Result<Value, RpcError> + Send + Sync + 'static,
    {
        Arc::make_mut(&mut self.methods).insert(method.into(), Arc::new(handler));
    }

    pub fn dispatch(&self, raw: &[u8]) -> Result<Vec<u8>, RpcError> {
        let msg = match crate::from_wire(raw) {
            Ok(msg) => msg,
            Err(RpcError::ParseError(_)) => {
                return crate::to_wire(&Message::SingleResponse(protocol_error(
                    ErrorCode::ParseError,
                )))
            }
            Err(error) => return Err(error),
        };
        if let Message::Single(call) = msg {
            return self
                .handle_call(call)
                .map_or_else(|| Ok(Vec::new()), encode_single_response);
        }
        let (mut responses, is_batch) = self.handle_message(msg);

        if responses.is_empty() {
            return Ok(vec![]);
        }
        if !is_batch {
            return encode_single_response(responses.pop().unwrap());
        }
        let responses = responses.into_iter().map(preflight_batch_entry).collect();
        crate::to_wire(&Message::BatchResponse(responses))
    }

    /// Dispatch an already-parsed `Message`, returning the list of typed
    /// `Response` values (no wire serialization), for callers that want to
    /// re-encode in a different wire format.
    pub fn dispatch_message(&self, msg: Message) -> Result<Vec<Response>, RpcError> {
        Ok(self.handle_message(msg).0)
    }

    fn handle_message(&self, msg: Message) -> (Vec<Response>, bool) {
        let invalid = || protocol_error(ErrorCode::InvalidRequest);
        let responses = match msg {
            Message::Single(call) => return (self.handle_call(call).into_iter().collect(), false),
            Message::Batch(calls) if calls.is_empty() => return (vec![invalid()], false),
            Message::Batch(calls) if calls.len() <= self.max_batch_length => calls
                .into_iter()
                .filter_map(|call| self.handle_call(call))
                .collect(),
            Message::BatchResponse(responses) if responses.len() <= self.max_batch_length => {
                responses.into_iter().map(|_| invalid()).collect()
            }
            Message::Batch(_) | Message::BatchResponse(_) => {
                return (vec![batch_too_large()], false)
            }
            Message::SingleResponse(_) | Message::Invalid(_) => return (vec![invalid()], false),
        };
        (responses, true)
    }

    pub(crate) fn handle_call(&self, call: Call) -> Option<Response> {
        let req = match call {
            Call::Request(req) => req,
            Call::Invalid(_) => return Some(protocol_error(ErrorCode::InvalidRequest)),
            Call::Notification(notification) => {
                if let Some(handler) = self.methods.get(&notification.method) {
                    let _ = handler(notification.params, Id::Null);
                }
                return None;
            }
        };
        let Some(handler) = self.methods.get(&req.method) else {
            return Some(Response::error(
                Error::new(ErrorCode::MethodNotFound),
                req.id,
            ));
        };
        Some(match handler(req.params, req.id.clone()) {
            Ok(result) if crate::serialization::validate_core_value(&result).is_ok() => {
                Response::success(result, req.id)
            }
            Ok(_) => Response::error(Error::new(ErrorCode::InternalError), req.id),
            Err(error) => Response::error(error_from_handler(error), req.id),
        })
    }
}

fn protocol_error(code: ErrorCode) -> Response {
    Response::error(Error::new(code), Id::Null)
}

fn batch_too_large() -> Response {
    let error = Error::with_message(
        ErrorCode::InvalidRequest,
        "Invalid Request: batch too large",
    );
    Response::error(error, Id::Null)
}

fn error_from_handler(error: RpcError) -> Error {
    match error {
        RpcError::InvalidParams(message) => Error::with_message(ErrorCode::InvalidParams, message),
        RpcError::ServerError(offset, message) if ErrorCode::is_valid_server_offset(offset) => {
            Error::with_message(ErrorCode::ServerError(offset), message)
        }
        RpcError::ApplicationError(code, message) if !ErrorCode::is_reserved_code(code) => {
            Error::with_message(ErrorCode::Other(code), message)
        }
        RpcError::ResponseError(error) if handler_response_error_is_valid(&error) => error,
        _ => Error::new(ErrorCode::InternalError),
    }
}

fn handler_response_error_is_valid(error: &Error) -> bool {
    let code_is_valid = match error.code {
        ErrorCode::InvalidParams | ErrorCode::InternalError => true,
        ErrorCode::ServerError(offset) => ErrorCode::is_valid_server_offset(offset),
        ErrorCode::Other(code) => !ErrorCode::is_reserved_code(code),
        _ => false,
    };
    code_is_valid
        && error.data.as_ref().map_or(true, |data| {
            crate::serialization::validate_core_value(data).is_ok()
        })
}

fn encode_single_response(response: Response) -> Result<Vec<u8>, RpcError> {
    if crate::serialization::validate_response_depth(&response, false).is_err() {
        return crate::to_wire(&Message::SingleResponse(replace_with_internal_error(
            response,
        )));
    }
    let id = response.id.clone();
    let encoded = match response.result {
        Some(result) => crate::serialization::encode_validated_result(result, &response.id),
        None => crate::to_wire(&Message::SingleResponse(response)),
    };
    encoded.or_else(|_| {
        crate::to_wire(&Message::SingleResponse(Response::error(
            Error::new(ErrorCode::InternalError),
            id,
        )))
    })
}

fn preflight_batch_entry(response: Response) -> Response {
    if crate::serialization::validate_response_depth(&response, true).is_err() {
        return replace_with_internal_error(response);
    }
    let message = Message::BatchResponse(vec![response.clone()]);
    if crate::to_wire(&message).is_ok() {
        response
    } else {
        replace_with_internal_error(response)
    }
}

fn replace_with_internal_error(response: Response) -> Response {
    let mut pending: Vec<_> = response
        .result
        .into_iter()
        .chain(response.error.and_then(|e| e.data))
        .collect();
    while let Some(mut value) = pending.pop() {
        match &mut value {
            Value::Array(values) => pending.append(values),
            Value::Object(object) => {
                pending.extend(std::mem::take(object).into_values());
            }
            _ => {}
        }
    }
    Response::error(Error::new(ErrorCode::InternalError), response.id)
}

impl Default for Dispatcher {
    fn default() -> Self {
        Self::new()
    }
}
