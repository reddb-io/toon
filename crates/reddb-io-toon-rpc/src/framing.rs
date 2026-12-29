//! Length-prefixed stream framing for TOON-RPC byte-stream transports (§8.1).
//!
//! Byte streams (TCP, Unix sockets, stdio) carry no document boundaries of
//! their own, and a multi-line TOON document cannot guarantee to be free of
//! blank lines, so the boundary is explicit:
//!
//! ```text
//! frame = length , LF , payload , LF
//! ```
//!
//! `length` is the payload size in bytes as ASCII decimal digits with no sign
//! or leading zeros (a lone `0` is valid), and `payload` is exactly `length`
//! bytes of one complete RPC document. Any deviation is a framing error, and a
//! decoder fails the stream instead of resynchronizing. This mirrors
//! `packages/toon-rpc/src/framing.ts`.

/// Longest accepted length header: 15 digits keeps the value a safe integer.
pub const MAX_LENGTH_DIGITS: usize = 15;

/// Largest payload a decoder accepts unless configured otherwise.
pub const DEFAULT_MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;

const LF: u8 = b'\n';
const MAX_RETAINED_CAPACITY: usize = 256 * 1024;
const MAX_TAIL_TO_COPY: usize = 64 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("Invalid TOON-RPC stream frame: {0}")]
pub struct FramingError(pub String);

/// Encode one complete RPC document as a single stream frame.
pub fn encode_frame(document: &[u8]) -> Vec<u8> {
    let mut frame = Vec::new();
    fill_frame(&mut frame, document);
    frame
}

pub(crate) fn fill_frame(frame: &mut Vec<u8>, document: &[u8]) {
    let mut decimal = itoa::Buffer::new();
    let header = decimal.format(document.len());
    frame.clear();
    frame.reserve_exact(header.len() + document.len() + 2);
    frame.extend_from_slice(header.as_bytes());
    frame.push(LF);
    frame.extend_from_slice(document);
    frame.push(LF);
}

/// Incremental decoder: push arbitrary chunk splits in, take complete
/// documents out. A framing violation poisons the decoder.
#[derive(Debug)]
pub struct FrameDecoder {
    buffer: Vec<u8>,
    max_frame_bytes: usize,
    failure: Option<FramingError>,
}

impl Default for FrameDecoder {
    fn default() -> Self {
        Self::new()
    }
}

impl FrameDecoder {
    pub fn new() -> Self {
        Self::with_max_frame_bytes(DEFAULT_MAX_FRAME_BYTES)
    }

    pub fn with_max_frame_bytes(max_frame_bytes: usize) -> Self {
        Self {
            buffer: Vec::new(),
            max_frame_bytes,
            failure: None,
        }
    }

    /// Append a chunk and return every document completed by it, in order.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<Vec<u8>>, FramingError> {
        if let Some(failure) = &self.failure {
            return Err(failure.clone());
        }
        let buffered = !self.buffer.is_empty();
        let input = if buffered {
            self.buffer.extend_from_slice(chunk);
            &self.buffer[..]
        } else {
            chunk
        };
        let mut documents = Vec::new();
        let mut offset = 0;
        while offset < input.len() {
            match Self::read_frame(&input[offset..], self.max_frame_bytes) {
                Ok(Some((document, consumed))) => {
                    documents.push(document.to_vec());
                    offset += consumed;
                }
                Ok(None) => break,
                Err(reason) => return Err(self.fail(reason)),
            }
        }
        if !buffered {
            self.buffer.extend_from_slice(&chunk[offset..]);
        } else if offset != 0
            && self.buffer.capacity() > MAX_RETAINED_CAPACITY
            && self.buffer.len() - offset <= MAX_TAIL_TO_COPY
        {
            self.buffer = self.buffer[offset..].to_vec();
        } else {
            self.buffer.drain(..offset);
        }
        Ok(documents)
    }

    /// True when a partially received frame is still buffered.
    pub fn has_partial_frame(&self) -> bool {
        !self.buffer.is_empty()
    }

    /// Assert the stream ended cleanly on a frame boundary.
    pub fn finish(&mut self) -> Result<(), FramingError> {
        if let Some(failure) = &self.failure {
            return Err(failure.clone());
        }
        if !self.buffer.is_empty() {
            return Err(self.fail("stream ended inside a frame"));
        }
        Ok(())
    }

    fn read_frame(input: &[u8], limit: usize) -> Result<Option<(&[u8], usize)>, &'static str> {
        let Some(header_end) = input.iter().position(|&byte| byte == LF) else {
            if input.len() > MAX_LENGTH_DIGITS {
                return Err("frame length header is not terminated");
            }
            return Ok(None);
        };
        if header_end == 0 {
            return Err("frame length is empty");
        }
        if header_end > MAX_LENGTH_DIGITS {
            return Err("frame length header is too long");
        }
        let header = &input[..header_end];
        if !header.iter().all(u8::is_ascii_digit) {
            return Err("frame length is not a decimal integer");
        }
        if header_end > 1 && header[0] == b'0' {
            return Err("frame length has a leading zero");
        }
        let length = header
            .iter()
            .fold(0u64, |length, &digit| length * 10 + u64::from(digit - b'0'));
        let frame_end = usize::try_from(length)
            .ok()
            .filter(|&length| length <= limit)
            .and_then(|length| length.checked_add(header_end + 1))
            .ok_or("frame payload exceeds the size limit")?;
        if input.len() <= frame_end {
            return Ok(None);
        }
        if input[frame_end] != LF {
            return Err("frame payload is not terminated");
        }
        Ok(Some((&input[header_end + 1..frame_end], frame_end + 1)))
    }

    fn fail(&mut self, detail: &str) -> FramingError {
        let failure = FramingError(detail.to_owned());
        self.failure = Some(failure.clone());
        self.buffer = Vec::new();
        failure
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_documents_across_arbitrary_splits() {
        let mut stream = encode_frame(b"a: 1\n\nb: 2");
        stream.extend(encode_frame(b""));
        stream.extend(encode_frame(b"c"));
        for split in 1..stream.len() {
            let mut decoder = FrameDecoder::new();
            let mut documents = decoder.push(&stream[..split]).unwrap();
            documents.extend(decoder.push(&stream[split..]).unwrap());
            assert_eq!(
                documents,
                [b"a: 1\n\nb: 2".to_vec(), Vec::new(), b"c".to_vec()]
            );
            decoder.finish().unwrap();
        }
    }

    #[test]
    fn rejects_malformed_frames_and_stays_failed() {
        for (input, detail) in [
            (&b"\n"[..], "frame length is empty"),
            (b"1x\n", "frame length is not a decimal integer"),
            (b"01\nab\n", "frame length has a leading zero"),
            (b"1234567890123456", "frame length header is not terminated"),
            (b"1234567890123456\n", "frame length header is too long"),
            (b"1\nab", "frame payload is not terminated"),
        ] {
            let mut decoder = FrameDecoder::new();
            assert_eq!(decoder.push(input), Err(FramingError(detail.into())));
            assert_eq!(decoder.push(b"1\na\n"), Err(FramingError(detail.into())));
        }
    }

    #[test]
    fn enforces_the_payload_limit_before_buffering_it() {
        let mut decoder = FrameDecoder::with_max_frame_bytes(4);
        assert!(decoder.push(b"4\nabcd\n").is_ok());
        assert_eq!(
            decoder.push(b"5\n"),
            Err(FramingError("frame payload exceeds the size limit".into()))
        );
    }

    #[test]
    fn a_stream_ending_inside_a_frame_is_an_error() {
        let mut decoder = FrameDecoder::new();
        decoder.push(b"3\nab").unwrap();
        assert!(decoder.has_partial_frame());
        assert_eq!(
            decoder.finish(),
            Err(FramingError("stream ended inside a frame".into()))
        );
    }

    #[test]
    fn decodes_packed_frames_with_a_fragmented_tail() {
        let mut expected: Vec<Vec<u8>> = (0..2048)
            .map(|i| {
                if i % 19 == 0 {
                    vec![]
                } else {
                    format!("id: {i}\nresult: 🦀{}", "x".repeat(i % 257)).into_bytes()
                }
            })
            .collect();
        expected.push(vec![b'z'; 256 * 1024]);
        let mut stream = expected
            .iter()
            .flat_map(|doc| encode_frame(doc))
            .collect::<Vec<_>>();
        let mut decoder = FrameDecoder::new();
        let mut received = Vec::new();
        let mut offset = 0;
        for size in [1, 3, 8192, 17, 65536, 256].into_iter().cycle() {
            let end = stream.len().min(offset + size);
            received.extend(decoder.push(&stream[offset..end]).unwrap());
            stream[offset..end].fill(0);
            assert!(decoder.push(&[]).unwrap().is_empty());
            if end == stream.len() {
                break;
            }
            offset = end;
        }
        decoder.finish().unwrap();
        assert_eq!(received, expected);
    }

    #[test]
    fn releases_oversized_storage_and_keeps_the_next_partial_frame() {
        let payload = vec![b'x'; 512 * 1024];
        let frame = encode_frame(&payload);
        for tail in [&b"\n"[..], b"\n4\nta"] {
            let mut decoder = FrameDecoder::new();
            assert!(decoder.push(&frame[..frame.len() - 1]).unwrap().is_empty());
            assert!(decoder.buffer.capacity() > MAX_RETAINED_CAPACITY);
            assert_eq!(decoder.push(tail).unwrap(), [payload.as_slice()]);
            assert!(decoder.buffer.capacity() <= MAX_TAIL_TO_COPY);
            if tail.len() == 1 {
                assert_eq!(decoder.buffer.capacity(), 0);
            } else {
                assert_eq!(decoder.push(b"il\n").unwrap(), [b"tail".to_vec()]);
            }
            decoder.finish().unwrap();
        }
    }

    #[test]
    fn reuses_storage_for_common_fragmented_frames() {
        let payload = vec![b'x'; 96 * 1024];
        let frame = encode_frame(&payload);
        let mut decoder = FrameDecoder::new();
        let split = frame.len() / 2;
        assert!(decoder.push(&frame[..split]).unwrap().is_empty());
        assert_eq!(decoder.push(&frame[split..]).unwrap(), [payload.as_slice()]);
        let capacity = decoder.buffer.capacity();
        assert!(capacity >= frame.len());
        assert!(decoder.push(&frame[..split]).unwrap().is_empty());
        assert_eq!(decoder.push(&frame[split..]).unwrap(), [payload.as_slice()]);
        assert_eq!(decoder.buffer.capacity(), capacity);
        decoder.finish().unwrap();
    }

    #[test]
    fn checks_the_limit_after_a_packed_prefix_and_split_header() {
        let mut decoder = FrameDecoder::with_max_frame_bytes(12);
        assert_eq!(decoder.push(b"1\nx\n0\n\n1").unwrap(), [vec![b'x'], vec![]]);
        assert!(decoder.has_partial_frame());
        let failure = decoder.push(b"3\n").unwrap_err();
        assert!(failure.0.contains("size limit"));
        assert_eq!(decoder.finish(), Err(failure.clone()));
        assert_eq!(decoder.push(b"0\n\n"), Err(failure));
    }
}
