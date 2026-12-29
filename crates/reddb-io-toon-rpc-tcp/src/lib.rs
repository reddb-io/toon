//! TOON-RPC over TCP and Unix sockets, framed per spec §8.1.
//!
//! Each connection carries length-prefixed frames in both directions. The
//! server dispatches every request document in order and answers with one
//! frame per non-empty response; a framing error closes the connection, since
//! the stream has no point to resynchronize from.

use reddb_io_toon_rpc::Shutdown;
use reddb_io_toon_rpc::{serve_framed_with, Dispatcher, FramedTransport, Limits, RpcError};
use tokio::net::{tcp, TcpStream, ToSocketAddrs};
#[cfg(test)]
use {std::net::SocketAddr, tokio::net::TcpListener};

/// A client transport over one TCP connection.
pub type TcpTransport = FramedTransport<tcp::OwnedReadHalf, tcp::OwnedWriteHalf>;

/// Connect to a TOON-RPC TCP server.
pub async fn connect_tcp(addr: impl ToSocketAddrs) -> Result<TcpTransport, RpcError> {
    let stream = TcpStream::connect(addr)
        .await
        .map_err(|error| RpcError::TransportError(error.to_string()))?;
    let _ = stream.set_nodelay(true);
    let (reader, writer) = stream.into_split();
    Ok(FramedTransport::new(reader, writer))
}

reddb_io_toon_rpc::define_rpc_server! {
    /// A TCP server bound to an address the caller chose.
    TcpServer(Dispatcher) {
        new: std::convert::identity,
        with_limits: |dispatcher, _| dispatcher,
        /// Serve until `signal` resolves, then let open connections answer the
        /// document in hand and close, within the shutdown grace period.
        serve: serve_stream,
    }
}

#[cfg(windows)]
fn tune_response_buffer(stream: &TcpStream) {
    const MIN_SEND_BUFFER: usize = 128 * 1024;
    let socket = socket2::SockRef::from(stream);
    if socket
        .send_buffer_size()
        .is_ok_and(|size| size < MIN_SEND_BUFFER)
    {
        let _ = socket.set_send_buffer_size(MIN_SEND_BUFFER);
    }
}

async fn serve_stream(
    stream: TcpStream,
    dispatcher: Dispatcher,
    limits: Limits,
    shutdown: Shutdown,
) {
    let _ = stream.set_nodelay(true);
    #[cfg(windows)]
    tune_response_buffer(&stream);
    let dispatcher = dispatcher.with_max_batch_length(limits.max_batch_length);
    let (reader, writer) = stream.into_split();
    let _ = serve_framed_with(reader, writer, &dispatcher, &limits, shutdown).await;
}

#[cfg(unix)]
pub use unix::{connect_unix, UnixServer, UnixTransport};

#[cfg(unix)]
mod unix {
    use std::future::Future;
    use std::io;
    use std::path::{Path, PathBuf};

    use reddb_io_toon_rpc::{
        serve_framed_with, serve_until, Dispatcher, FramedTransport, Limits, RpcError,
    };
    use tokio::net::{unix, UnixListener, UnixStream};

    /// A client transport over one Unix socket connection.
    pub type UnixTransport = FramedTransport<unix::OwnedReadHalf, unix::OwnedWriteHalf>;

    /// Connect to a TOON-RPC Unix socket server.
    pub async fn connect_unix(path: impl AsRef<Path>) -> Result<UnixTransport, RpcError> {
        let stream = UnixStream::connect(path)
            .await
            .map_err(|error| RpcError::TransportError(error.to_string()))?;
        let (reader, writer) = stream.into_split();
        Ok(FramedTransport::new(reader, writer))
    }

    /// A Unix socket server. Binding replaces a stale socket file.
    pub struct UnixServer {
        listener: UnixListener,
        path: PathBuf,
        dispatcher: Dispatcher,
        limits: Limits,
    }

    impl UnixServer {
        pub fn bind(path: impl Into<PathBuf>, dispatcher: Dispatcher) -> io::Result<Self> {
            let path = path.into();
            match std::fs::remove_file(&path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            let listener = UnixListener::bind(&path)?;
            Ok(Self {
                listener,
                path,
                dispatcher,
                limits: Limits::default(),
            })
        }

        pub fn with_limits(mut self, limits: Limits) -> Self {
            self.limits = limits;
            self
        }

        pub fn path(&self) -> &Path {
            &self.path
        }

        /// Serve until accepting fails.
        pub async fn serve(self) -> io::Result<()> {
            self.serve_with_shutdown(std::future::pending()).await
        }

        /// Serve until `signal` resolves; see `TcpServer::serve_with_shutdown`.
        pub async fn serve_with_shutdown(self, signal: impl Future<Output = ()>) -> io::Result<()> {
            let limits = self.limits;
            let dispatcher = self
                .dispatcher
                .with_max_batch_length(limits.max_batch_length);
            let listener = self.listener;
            serve_until(
                limits.max_connections,
                limits.shutdown_grace,
                || async { listener.accept().await.map(|(stream, _)| stream) },
                |stream: UnixStream, shutdown| {
                    let (dispatcher, limits) = (dispatcher.clone(), limits.clone());
                    async move {
                        let (reader, writer) = stream.into_split();
                        let _ =
                            serve_framed_with(reader, writer, &dispatcher, &limits, shutdown).await;
                    }
                },
                signal,
            )
            .await
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use reddb_io_toon_rpc::{Client, ClientError, ClientOptions, ErrorCode, Params};
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn dispatcher() -> Dispatcher {
        let mut dispatcher = Dispatcher::new();
        dispatcher.register("echo", |params, _id| match params {
            Params::ByPosition(mut values) if !values.is_empty() => Ok(values.remove(0)),
            _ => Ok(json!(null)),
        });
        dispatcher
    }

    async fn server() -> SocketAddr {
        let server = TcpServer::bind("127.0.0.1:0", dispatcher()).await.unwrap();
        let addr = server.local_addr().unwrap();
        tokio::spawn(server.serve());
        addr
    }

    #[tokio::test]
    async fn concurrent_calls_are_correlated_by_id() {
        let client = Client::duplex(
            connect_tcp(server().await).await.unwrap(),
            ClientOptions::default(),
        );
        // A multi-line document with a blank line inside must survive framing.
        let text = "line one\n\nline three";
        let calls = (0..16).map(|n| {
            client.call(
                "echo",
                Params::ByPosition(vec![json!(format!("{text} #{n}"))]),
            )
        });
        let results = futures_join(calls).await;
        for (n, result) in results.into_iter().enumerate() {
            assert_eq!(result.unwrap(), json!(format!("{text} #{n}")));
        }
        let missing = client.call("missing", Params::Absent).await.unwrap_err();
        assert!(
            matches!(missing, ClientError::Rpc(error) if error.code == ErrorCode::MethodNotFound)
        );
        client.close().await.unwrap();
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn keeps_room_for_follow_up_frames_without_shrinking_a_larger_send_buffer() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let _client = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        let socket = socket2::SockRef::from(&stream);
        socket.set_send_buffer_size(64 * 1024).unwrap();
        tune_response_buffer(&stream);
        assert!(socket.send_buffer_size().unwrap() >= 128 * 1024);
        socket.set_send_buffer_size(512 * 1024).unwrap();
        let larger = socket.send_buffer_size().unwrap();
        tune_response_buffer(&stream);
        assert_eq!(socket.send_buffer_size().unwrap(), larger);
    }

    #[tokio::test]
    async fn large_reply_and_follow_up_calls_preserve_payloads_and_ids() {
        use reddb_io_toon_rpc::{encode_frame, response_from_wire, FrameReader, Id};
        let mut dispatcher = Dispatcher::new();
        dispatcher.register("get", |_, id| match id {
            Id::Number(0) => Ok(json!("x".repeat(96 * 1024))),
            Id::Number(n) => Ok(json!(n)),
            _ => unreachable!(),
        });
        let server = TcpServer::bind("127.0.0.1:0", dispatcher).await.unwrap();
        let addr = server.local_addr().unwrap();
        tokio::spawn(server.serve());
        let mut stream = TcpStream::connect(addr).await.unwrap();
        let mut requests = Vec::new();
        for n in 0..64 {
            let call = format!("toonrpc: \"1.0\"\nmethod: get\nid: {n}");
            requests.extend(encode_frame(call.as_bytes()));
        }
        stream.write_all(&requests).await.unwrap();
        stream.shutdown().await.unwrap();
        let mut reader = FrameReader::new(stream);
        for n in 0..64 {
            let doc = reader.next_document().await.unwrap().unwrap();
            let response = response_from_wire(&doc).unwrap();
            let expected = if n == 0 {
                json!("x".repeat(96 * 1024))
            } else {
                json!(n)
            };
            assert_eq!(response.id, Id::Number(n));
            assert_eq!(response.result, Some(expected));
        }
        assert!(reader.next_document().await.unwrap().is_none());
    }

    #[tokio::test]
    async fn notifications_get_no_frame_back() {
        let mut stream = TcpStream::connect(server().await).await.unwrap();
        let notification = b"toonrpc: \"1.0\"\nmethod: echo";
        stream
            .write_all(&reddb_io_toon_rpc::encode_frame(notification))
            .await
            .unwrap();
        stream.shutdown().await.unwrap();
        let mut rest = Vec::new();
        stream.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"");
    }

    #[tokio::test]
    async fn a_framing_error_closes_the_connection() {
        let mut stream = TcpStream::connect(server().await).await.unwrap();
        stream.write_all(b"toonrpc: \"1.0\"\n\n").await.unwrap();
        let mut rest = Vec::new();
        stream.read_to_end(&mut rest).await.unwrap();
        assert_eq!(rest, b"");
    }

    #[tokio::test]
    async fn the_server_closing_rejects_pending_calls() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            drop(stream);
        });
        let client = Client::duplex(connect_tcp(addr).await.unwrap(), ClientOptions::default());
        let error = client.call("echo", Params::Absent).await.unwrap_err();
        assert!(matches!(
            error,
            ClientError::Closed(_) | ClientError::Transport(_)
        ));
        assert_eq!(client.pending_call_count(), 0);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn unix_sockets_use_the_same_framing() {
        let path = std::env::temp_dir().join(format!("toon-rpc-{}.sock", std::process::id()));
        let server = UnixServer::bind(&path, dispatcher()).unwrap();
        tokio::spawn(server.serve());
        let client = Client::duplex(connect_unix(&path).await.unwrap(), ClientOptions::default());
        let result = client
            .call("echo", Params::ByPosition(vec![json!("over unix")]))
            .await
            .unwrap();
        assert_eq!(result, json!("over unix"));
        client.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn limits_close_idle_and_oversized_connections() {
        let limits = Limits {
            max_frame_bytes: 16,
            idle_timeout: Some(std::time::Duration::from_millis(50)),
            ..Limits::default()
        };
        let server = TcpServer::bind("127.0.0.1:0", dispatcher())
            .await
            .unwrap()
            .with_limits(limits);
        let addr = server.local_addr().unwrap();
        tokio::spawn(server.serve());

        for input in [&b""[..], b"999\n"] {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            stream.write_all(input).await.unwrap();
            let mut rest = Vec::new();
            let read = tokio::time::timeout(
                std::time::Duration::from_secs(5),
                stream.read_to_end(&mut rest),
            )
            .await;
            assert!(matches!(read, Ok(Ok(0))), "connection was not closed");
        }
    }

    #[tokio::test]
    async fn shutdown_answers_the_call_in_hand_then_closes() {
        let (trigger, signal) = tokio::sync::oneshot::channel::<()>();
        let server = TcpServer::bind("127.0.0.1:0", dispatcher()).await.unwrap();
        let addr = server.local_addr().unwrap();
        let serving = tokio::spawn(server.serve_with_shutdown(async {
            let _ = signal.await;
        }));
        let client = Client::duplex(connect_tcp(addr).await.unwrap(), ClientOptions::default());
        let result = client
            .call("echo", Params::ByPosition(vec![json!("before")]))
            .await
            .unwrap();
        assert_eq!(result, json!("before"));
        trigger.send(()).unwrap();
        serving.await.unwrap().unwrap();
        // The connection is closed, so the next call cannot be answered.
        assert!(client.call("echo", Params::Absent).await.is_err());
        assert!(TcpStream::connect(addr).await.is_err());
    }

    async fn futures_join<F: std::future::Future + Send + 'static>(
        futures: impl Iterator<Item = F>,
    ) -> Vec<F::Output>
    where
        F::Output: Send + 'static,
    {
        let handles = futures.map(tokio::spawn).collect::<Vec<_>>();
        let mut outputs = Vec::new();
        for handle in handles {
            outputs.push(handle.await.unwrap());
        }
        outputs
    }
}
