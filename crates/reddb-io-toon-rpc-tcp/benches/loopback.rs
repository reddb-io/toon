use reddb_io_toon_rpc::{
    CallOptions, Client, ClientError, ClientOptions, Dispatcher, Error, ErrorCode, Id, Params,
    RpcError,
};
use reddb_io_toon_rpc_tcp::{connect_tcp, TcpServer};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

fn record(key: usize, mixed: bool) -> Value {
    json!({"key":key,"text":"r\u{e9}cit\n\u{1f980}".repeat(if mixed && key%127==0 {8192}else{1})})
}

async fn batch(
    clients: &[Client],
    width: usize,
    mixed: bool,
    start: usize,
) -> Vec<(Duration, Duration)> {
    let submitted = Instant::now();
    let mut work = Vec::new();
    for (k, c) in clients.iter().enumerate() {
        for i in 0..width {
            let key = start + k * width + i;
            let t = Instant::now();
            let id = if key % 2 == 0 {
                Id::Number(key as i64)
            } else {
                Id::String(key.to_string())
            };
            let params = Params::ByName(
                [
                    ("name".into(), json!(if mixed { "lookup" } else { "small" })),
                    ("arguments".into(), json!({"key":key})),
                ]
                .into_iter()
                .collect(),
            );
            let f = c.call_with(
                "tools/call",
                params,
                CallOptions {
                    id: Some(id),
                    timeout: Some(Duration::from_secs(10)),
                },
            );
            work.push(tokio::spawn(async move {
                let res = f.await;
                if mixed && key % 17 == 0 {
                    let Err(ClientError::Rpc(e)) = res else {
                        panic!("incorrect error: {:?}", res)
                    };
                    assert_eq!(e.code, ErrorCode::ServerError(1));
                    assert_eq!(e.data, Some(json!({"key":key})));
                } else {
                    assert_eq!(res.unwrap(), record(key, mixed))
                }
                let end = Instant::now();
                (end - t, end - submitted)
            }));
        }
    }
    let mut samples = Vec::with_capacity(work.len());
    for job in work {
        samples.push(job.await.unwrap());
    }
    for c in clients {
        assert_eq!(c.pending_call_count(), 0);
    }
    samples
}

#[tokio::main(flavor = "multi_thread", worker_threads = 4)]
async fn main() {
    let mut d = Dispatcher::new();
    d.register("tools/call", |params, _| {
        let Params::ByName(p) = params else {
            panic!("named args")
        };
        let mixed = p["name"] == "lookup";
        let key = p["arguments"]["key"].as_u64().unwrap() as usize;
        if mixed && key % 17 == 0 {
            return Err(RpcError::ResponseError(Error {
                code: ErrorCode::ServerError(1),
                message: "missing".to_string(),
                data: Some(json!({"key":key})),
            }));
        }
        Ok(record(key, mixed))
    });
    let server = TcpServer::bind("127.0.0.1:0", d).await.unwrap();
    let addr = server.local_addr().unwrap();
    let server_task = tokio::spawn(server.serve());
    let mut cases = [(1, 1, false), (4, 64, false), (4, 64, true)];
    for iteration in 0..3 {
        for (connections, width, mixed) in cases.iter().copied() {
            let mut clients = Vec::new();
            for _ in 0..connections {
                clients.push(Client::duplex(
                    connect_tcp(addr).await.unwrap(),
                    ClientOptions::default(),
                ));
            }
            let cap = connections * width;
            for start in (0..512).step_by(cap) {
                batch(&clients, width, mixed, start).await;
            }
            let count = if cap == 1 { 4_096 } else { 65_536 };
            let mut s = Vec::with_capacity(count);
            let begin = Instant::now();
            for start in (0..count).step_by(cap) {
                s.extend(batch(&clients, width, mixed, start).await);
            }
            let seconds = begin.elapsed().as_secs_f64();
            let mut queued: Vec<_> = s.iter().map(|p| p.1).collect();
            queued.sort_unstable();
            s.sort_unstable();
            let rank = |per_mille: usize| (s.len() * per_mille).div_ceil(1000) - 1;
            let q = |p| s[rank(p)].0.as_secs_f64() * 1e3;
            let burst = |p| queued[rank(p)].as_secs_f64() * 1e3;
            println!(
                "{}",
                json!({
                    "iteration":iteration,"connections":connections,"width":width,
                    "concurrent":cap,"mixed":mixed,"count":s.len(),
                    "rate":(s.len() as f64/seconds).round() as u64,
                    "p50":q(500),"p95":q(950),"p99":q(990),"p999":q(999),
                    "burstP99":burst(990),"burstP999":burst(999)
                })
            );
            for c in clients {
                c.close().await.unwrap();
            }
        }
        cases.reverse();
    }
    server_task.abort()
}
