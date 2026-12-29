//! Client transport contracts and the framed byte-stream transport (§8).
//!
//! A transport carries complete RPC documents; it never interprets them. The
//! two shapes mirror `packages/toon-rpc/src/transport.ts`: a duplex transport
//! delivers documents in both directions independently (WebSocket, SSE, and
//! byte streams with §8.1 framing), while a request/response transport ties an
//! optional response document to each request (HTTP).

use std::time::Duration;

use async_trait::async_trait;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Mutex;

use crate::dispatcher::Dispatcher;
use crate::error::{Error, ErrorCode, RpcError};
use crate::framing::{fill_frame, FrameDecoder, MAX_LENGTH_DIGITS};
use crate::limits::Limits;
use crate::protocol::{Message, Response};
use crate::server::Shutdown;
use crate::types::Id;

/// A transport that yields exactly one complete RPC document per item.
#[async_trait]
pub trait DuplexTransport: Send + Sync + 'static {
    /// Send one complete RPC document.
    async fn send(&self, document: Vec<u8>) -> Result<(), RpcError>;

    /// The next complete RPC document, or `None` once the peer ended the
    /// stream cleanly. A client calls this from a single receive task.
    async fn recv(&self) -> Result<Option<Vec<u8>>, RpcError>;

    /// Release the transport. A client stops its receive task first.
    async fn close(&self) -> Result<(), RpcError>;
}

/// A transport where each request directly owns its optional response.
#[async_trait]
pub trait RequestResponseTransport: Send + Sync + 'static {
    /// Send one RPC document and return the response document, if any. An
    /// empty or absent response means the peer had nothing to answer.
    async fn request(&self, document: Vec<u8>) -> Result<Option<Vec<u8>>, RpcError>;

    /// Release the transport.
    async fn close(&self) -> Result<(), RpcError> {
        Ok(())
    }
}

/// Reads §8.1 frames from a byte stream, one complete document at a time.
pub struct FrameReader<R> {
    inner: R,
    decoder: FrameDecoder,
    chunk: Box<[u8; 8192]>,
    ready: std::vec::IntoIter<Vec<u8>>,
    ended: bool,
}

impl<R: AsyncRead + Unpin> FrameReader<R> {
    pub fn new(inner: R) -> Self {
        Self::with_decoder(inner, FrameDecoder::new())
    }

    pub fn with_decoder(inner: R, decoder: FrameDecoder) -> Self {
        Self {
            inner,
            decoder,
            chunk: Box::new([0; 8192]),
            ready: Default::default(),
            ended: false,
        }
    }

    /// The next document, or `None` when the stream ended on a frame
    /// boundary. A framing violation or a stream ending inside a frame is an
    /// error, and the stream cannot be resumed after it.
    pub async fn next_document(&mut self) -> Result<Option<Vec<u8>>, RpcError> {
        loop {
            if let Some(document) = self.ready.next() {
                return Ok(Some(document));
            }
            if self.ended {
                return Ok(None);
            }
            let read = self
                .inner
                .read(&mut *self.chunk)
                .await
                .map_err(transport_error)?;
            if read == 0 {
                self.ended = true;
                self.decoder.finish().map_err(transport_error)?;
                continue;
            }
            self.ready = self
                .decoder
                .push(&self.chunk[..read])
                .map_err(transport_error)?
                .into_iter();
        }
    }
}

/// Write one document as a §8.1 frame and flush it.
pub async fn write_frame<W: AsyncWrite + Unpin>(
    writer: &mut W,
    document: &[u8],
) -> Result<(), RpcError> {
    write_buffered(writer, &mut Vec::new(), document).await
}

async fn write_buffered<W: AsyncWrite + Unpin>(
    writer: &mut W,
    scratch: &mut Vec<u8>,
    document: &[u8],
) -> Result<(), RpcError> {
    const MAX_REUSABLE_BYTES: usize = 128 * 1024;
    let mut temporary = Vec::new();
    let frame = if document.len() <= MAX_REUSABLE_BYTES - MAX_LENGTH_DIGITS - 2 {
        scratch
    } else {
        &mut temporary
    };
    fill_frame(frame, document);
    writer.write_all(frame).await.map_err(transport_error)?;
    drop(temporary);
    writer.flush().await.map_err(transport_error)
}

/// A duplex transport over any byte stream, framed per §8.1.
pub struct FramedTransport<R, W> {
    reader: Mutex<FrameReader<R>>,
    writer: Mutex<Option<(W, Vec<u8>)>>,
}

impl<R, W> FramedTransport<R, W>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    pub fn new(reader: R, writer: W) -> Self {
        Self::with_decoder(reader, writer, FrameDecoder::new())
    }

    pub fn with_decoder(reader: R, writer: W, decoder: FrameDecoder) -> Self {
        Self {
            reader: Mutex::new(FrameReader::with_decoder(reader, decoder)),
            writer: Mutex::new(Some((writer, Vec::new()))),
        }
    }
}

#[async_trait]
impl<R, W> DuplexTransport for FramedTransport<R, W>
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    async fn send(&self, document: Vec<u8>) -> Result<(), RpcError> {
        let mut writer = self.writer.lock().await;
        let (writer, scratch) = writer
            .as_mut()
            .ok_or_else(|| RpcError::TransportError("transport is closed".into()))?;
        write_buffered(writer, scratch, &document).await
    }

    async fn recv(&self) -> Result<Option<Vec<u8>>, RpcError> {
        self.reader.lock().await.next_document().await
    }

    async fn close(&self) -> Result<(), RpcError> {
        if let Some((mut writer, _)) = self.writer.lock().await.take() {
            writer.shutdown().await.map_err(transport_error)?;
        }
        Ok(())
    }
}

/// Serve one framed byte stream with the default limits and no shutdown.
pub async fn serve_framed<R, W>(
    reader: R,
    writer: W,
    dispatcher: &Dispatcher,
) -> Result<(), RpcError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let limits = Limits::default();
    serve_framed_with(reader, writer, dispatcher, &limits, Shutdown::never()).await
}

/// Serve one framed byte stream: every request document is dispatched in
/// order and every non-empty response goes back as a frame. Returns when the
/// peer ends the stream or shutdown is requested (after answering the
/// document in hand). A framing error, an oversized frame or an idle
/// connection ends it without resynchronizing.
pub async fn serve_framed_with<R, W>(
    reader: R,
    mut writer: W,
    dispatcher: &Dispatcher,
    limits: &Limits,
    mut shutdown: Shutdown,
) -> Result<(), RpcError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    let decoder = FrameDecoder::with_max_frame_bytes(limits.max_frame_bytes);
    let mut reader = FrameReader::with_decoder(reader, decoder);
    let mut scratch = Vec::new();
    loop {
        let next = tokio::select! {
            _ = shutdown.requested() => break,
            next = with_idle_timeout(limits.idle_timeout, reader.next_document()) => next?,
        };
        let Some(document) = next else { break };
        let response = dispatch_document(dispatcher, &document);
        if !response.is_empty() {
            write_buffered(&mut writer, &mut scratch, &response).await?;
        }
    }
    writer.shutdown().await.map_err(transport_error)
}

/// Fail with a transport error when `operation` takes longer than `timeout`.
pub async fn with_idle_timeout<T>(
    timeout: Option<Duration>,
    operation: impl std::future::Future<Output = Result<T, RpcError>>,
) -> Result<T, RpcError> {
    match timeout {
        Some(timeout) => tokio::time::timeout(timeout, operation)
            .await
            .map_err(|_| RpcError::TransportError("connection idle timeout".into()))?,
        None => operation.await,
    }
}

/// Dispatch one document. A failure to encode the response becomes a TOON
/// Internal error, so a transport never answers in another format.
pub fn dispatch_document(dispatcher: &Dispatcher, document: &[u8]) -> Vec<u8> {
    dispatcher.dispatch(document).unwrap_or_else(|_| {
        let response = Response::error(Error::new(ErrorCode::InternalError), Id::Null);
        crate::to_wire(&Message::SingleResponse(response)).unwrap_or_default()
    })
}

fn transport_error(error: impl std::fmt::Display) -> RpcError {
    RpcError::TransportError(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn buffered_writes_survive_partial_writes_and_release_oversized_frames() {
        let (writer, mut reader) = tokio::io::duplex(257);
        let transport = FramedTransport::new(tokio::io::empty(), writer);
        let documents = [
            b"first".to_vec(),
            vec![0x7f; 256 * 1024],
            Vec::new(),
            b"a\nb".to_vec(),
        ];
        let mut expected = Vec::new();
        for document in &documents {
            expected.extend_from_slice(format!("{}\n", document.len()).as_bytes());
            expected.extend_from_slice(document);
            expected.push(b'\n');
        }
        let send = async {
            let mut storage = None;
            for document in documents {
                transport.send(document).await.unwrap();
                let writer = transport.writer.lock().await;
                let scratch = &writer.as_ref().unwrap().1;
                let state = (scratch.capacity(), scratch.as_ptr() as usize);
                assert_eq!(*storage.get_or_insert(state), state);
            }
            transport.close().await.unwrap();
            assert!(transport.send(vec![1]).await.is_err());
        };
        let mut bytes = Vec::new();
        let ((), result) = tokio::join!(send, reader.read_to_end(&mut bytes));
        assert_eq!(result.unwrap(), expected.len());
        assert_eq!(bytes, expected);
    }
}
