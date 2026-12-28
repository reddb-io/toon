use std::time::Duration;

use reddb_io_toon_rpc::{
    response_from_wire, serve_framed, CallOptions, Client, ClientOptions, Dispatcher,
    FramedTransport, Id, Params, RpcError,
};
use serde_json::{json, Value};

fn record(key: usize) -> Value {
    json!({"key": key, "text": "récit\n🦀".repeat(if key % 127 == 0 {8192} else {1})})
}

#[tokio::test]
async fn a_framed_stream_correlates_concurrent_tool_calls_under_backpressure() {
    let mut dispatcher = Dispatcher::new();
    dispatcher.register("tools/call", |params, _| {
        let Params::ByName(args) = params else {
            return Err(RpcError::InvalidParams("expected a lookup".into()));
        };
        assert_eq!(args["name"], "lookup");
        Ok(record(args["key"].as_u64().unwrap() as usize))
    });
    let (requests, replies) = tokio::io::duplex(997);
    let (read, write) = tokio::io::split(requests);
    let server = tokio::spawn(async move {
        serve_framed(read, write, &dispatcher).await.unwrap();
    });
    let (read, write) = tokio::io::split(replies);
    let client = Client::duplex(FramedTransport::new(read, write), ClientOptions::default());
    tokio::time::timeout(Duration::from_secs(30), async {
        for start in (0..512).step_by(64) {
            let mut pending = Vec::new();
            for key in start..start + 64 {
                let id = if key % 2 == 0 {
                    Id::Number(key as i64)
                } else {
                    Id::String(key.to_string())
                };
                let params = Params::ByName(
                    [("name".into(), json!("lookup")), ("key".into(), json!(key))]
                        .into_iter()
                        .collect(),
                );
                pending.push(client.call_with(
                    "tools/call",
                    params,
                    CallOptions {
                        id: Some(id),
                        timeout: None,
                    },
                ));
            }
            assert_eq!(client.pending_call_count(), 64);
            let tasks: Vec<_> = pending.into_iter().map(tokio::spawn).collect();
            for (index, task) in tasks.into_iter().enumerate() {
                assert_eq!(task.await.unwrap().unwrap(), record(start + index));
            }
            assert_eq!(client.pending_call_count(), 0);
        }
        client.close().await.unwrap();
        server.await.unwrap();
    })
    .await
    .unwrap();
}

#[test]
fn cloned_dispatchers_keep_independent_tool_registrations() {
    let mut original = Dispatcher::new();
    original.register("tools/call", |_, _| Ok(json!("first")));
    let mut second = original.clone();
    second.register("tools/call", |_, _| Ok(json!("second")));
    let req = b"toonrpc: \"1.0\"\nmethod: tools/call\nid: 42";
    for (server, expected) in [(original, "first"), (second, "second")] {
        let output = server.dispatch(req).unwrap();
        let response = response_from_wire(&output).unwrap();
        assert_eq!(response.result, Some(json!(expected)));
        assert_eq!(response.id, Id::Number(42));
    }
}
