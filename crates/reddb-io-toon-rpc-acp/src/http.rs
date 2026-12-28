//! REST transport for the legacy ACP-style contract — agents and runs over HTTP.
//!
//! The wire shapes served here are pinned by `docs/acp-legacy-openapi.yaml`.
//! They are this repository's own legacy contract, not IBM/BeeAI's Agent
//! Communication Protocol and not Zed's Agent Client Protocol.
//!
//! - `GET    /agents`              — list all agents
//! - `POST   /agents/{name}/runs`  — start a new run
//! - `GET    /runs/{id}`           — fetch a retained run by id
//! - `DELETE /runs/{id}`           — cancel a live run, or release a finished one
//!
//! Responses are JSON by default. Clients that send `Accept: application/toon`
//! get TOON-encoded responses (the wire format that powers toon-rpc).

use crate::runs::{is_terminal, RunStore, DEFAULT_MAX_RUNS};
use crate::types::{AgentRunInput, AgentSummary, ACP_API_VERSION};
use crate::AcpService;
use http::{Method, Request, Response, StatusCode};
use http_body_util::BodyExt;
use hyper::body::Incoming;
use parking_lot::Mutex;
use reddb_io_toon::Value as ToonValue;
use serde_json::{json, Value};
use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use tokio::net::TcpListener;

type RunsMap = Arc<Mutex<RunStore>>;

/// Server-side limits for the legacy ACP HTTP surface.
#[derive(Debug, Clone)]
pub struct AcpHttpConfig {
    /// Maximum number of runs retained for later `GET /runs/{id}` reads.
    pub max_runs: usize,
}

impl Default for AcpHttpConfig {
    fn default() -> Self {
        Self {
            max_runs: DEFAULT_MAX_RUNS,
        }
    }
}

/// Run the ACP server over HTTP until the process is killed.
pub async fn serve_http<S: AcpService>(
    service: S,
    addr: SocketAddr,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let listener = TcpListener::bind(addr).await?;
    println!("[toon-rpc-acp] HTTP server listening on http://{}", addr);
    println!(
        "[toon-rpc-acp] try: curl -H 'Accept: application/toon' http://{}/agents",
        addr
    );
    serve_listener(service, listener, AcpHttpConfig::default()).await
}

/// Serve the ACP HTTP surface on an already-bound listener.
///
/// Tests and embedders use this to bind an ephemeral port and learn its
/// address before any request is made.
pub async fn serve_listener<S: AcpService>(
    service: S,
    listener: TcpListener,
    config: AcpHttpConfig,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let service = Arc::new(service);
    let runs: RunsMap = Arc::new(Mutex::new(RunStore::new(config.max_runs)));

    loop {
        let (stream, _) = listener.accept().await?;
        let service = service.clone();
        let runs = runs.clone();

        tokio::spawn(async move {
            let connection = hyper_util::rt::TokioIo::new(stream);
            let svc = hyper::service::service_fn(move |req| {
                handle_request(req, service.clone(), runs.clone())
            });

            if let Err(e) = hyper::server::conn::http1::Builder::new()
                .serve_connection(connection, svc)
                .await
            {
                eprintln!("[toon-rpc-acp] connection error: {}", e);
            }
        });
    }
}

async fn handle_request<S: AcpService>(
    req: Request<Incoming>,
    service: Arc<S>,
    runs: RunsMap,
) -> Result<Response<String>, Infallible> {
    let toon = req
        .headers()
        .get("Accept")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|s| s.contains("application/toon"));
    let (status, value) = match route(req, service, runs).await {
        Ok(value) => (StatusCode::OK, value),
        Err((status, message)) => (status, json!({"error": message})),
    };

    let (content_type, body) = if toon {
        match reddb_io_toon::encode(&ToonValue::from_json_value(value)) {
            Ok(body) => ("application/toon", body),
            Err(_) => {
                return Ok(Response::builder()
                    .status(StatusCode::INTERNAL_SERVER_ERROR)
                    .body("toon encode error".to_string())
                    .unwrap())
            }
        }
    } else {
        ("application/json", value.to_string())
    };
    Ok(Response::builder()
        .status(status)
        .header("Content-Type", content_type)
        .body(body)
        .unwrap())
}

type RouteResult = Result<Value, (StatusCode, String)>;

async fn route<S: AcpService>(
    req: Request<Incoming>,
    service: Arc<S>,
    runs: RunsMap,
) -> RouteResult {
    let path = req.uri().path();
    match (req.method(), path) {
        (&Method::GET, "/") => Ok(json!({
            "apiVersion": ACP_API_VERSION,
            "transport": "toon-rpc",
            "endpoints": ["/agents", "/agents/{name}/runs", "/runs/{id}"]
        })),
        (&Method::GET, "/agents") => {
            let agents: Vec<_> = service
                .list_agents()
                .into_iter()
                .map(|a| AgentSummary {
                    name: a.name,
                    description: a.description,
                    version: a.version,
                })
                .collect();
            Ok(json!(agents))
        }
        (&Method::POST, path) if path.starts_with("/agents/") && path.ends_with("/runs") => {
            let agent = path
                .trim_start_matches("/agents/")
                .trim_end_matches("/runs")
                .to_owned();
            create_run(req.into_body(), service, runs, agent).await
        }
        (&Method::GET | &Method::DELETE, path) if path.starts_with("/runs/") => {
            let id = path.trim_start_matches("/runs/");
            let missing = || (StatusCode::NOT_FOUND, format!("run not found: {id}"));
            if req.method() == Method::GET {
                return runs
                    .lock()
                    .get(id)
                    .map(|run| json!(run))
                    .ok_or_else(missing);
            }
            let terminal = runs
                .lock()
                .get(id)
                .map(|run| is_terminal(&run.status))
                .ok_or_else(missing)?;
            cancel_run(service, runs, id, terminal).await
        }
        _ => Err((StatusCode::NOT_FOUND, "not found".into())),
    }
}

async fn create_run<S: AcpService>(
    body: Incoming,
    service: Arc<S>,
    runs: RunsMap,
    agent_name: String,
) -> RouteResult {
    let body = body
        .collect()
        .await
        .map_err(|_| (StatusCode::BAD_REQUEST, "body error".into()))?;
    let input: AgentRunInput = serde_json::from_slice(&body.to_bytes())
        .map_err(|e| (StatusCode::BAD_REQUEST, format!("invalid body: {e}")))?;
    if service.get_agent(&agent_name).is_none() {
        return Err((
            StatusCode::NOT_FOUND,
            format!("agent not found: {agent_name}"),
        ));
    }

    // `AcpService::run` is a synchronous, caller-defined agent body: it may
    // block for the whole length of an agent run. Running it inline would pin
    // a tokio worker for that duration and stall every other connection, so it
    // goes to the blocking pool. The trait stays synchronous on purpose — this
    // contract is terminal, and an async trait method would break every
    // existing implementor for no wire-visible gain.
    let mut run = tokio::task::spawn_blocking(move || service.run(&agent_name, input.parts))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("agent run panicked: {e}"),
            )
        })?;
    run.agent_run_id = uuid::Uuid::new_v4().to_string();
    let value = json!(run);
    runs.lock().insert(run.agent_run_id.clone(), run);
    Ok(value)
}

async fn cancel_run<S: AcpService>(
    service: Arc<S>,
    runs: RunsMap,
    id: &str,
    terminal: bool,
) -> RouteResult {
    // A finished run has nothing to cancel: releasing it is bookkeeping, and
    // must not be routed through a `cancel` hook that is allowed to fail.
    if terminal {
        let status = runs.lock().remove(id).map(|run| run.status);
        return Ok(json!({"status": status, "runId": id}));
    }
    let cancel_id = id.to_owned();
    tokio::task::spawn_blocking(move || service.cancel(&cancel_id))
        .await
        .map_err(|e| {
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("cancel panicked: {e}"),
            )
        })?
        .map_err(|e| (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    runs.lock().remove(id);
    Ok(json!({"status": "cancelled", "runId": id}))
}
