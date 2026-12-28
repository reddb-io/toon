use std::hint::black_box;
use std::time::{Duration, Instant};

use reddb_io_toon_rpc::{encode_frame, Dispatcher, FrameDecoder};
use serde_json::json;

const REQUEST: &[u8] =
    b"toonrpc: \"1.0\"\nmethod: tools/call\nparams:\n  name: lookup\n  key: record-12\nid: 42";

fn measure(name: &str, run: impl Fn()) {
    let mut samples = [0.0; 11];
    for sample in &mut samples {
        let start = Instant::now();
        let mut count = 0;
        while start.elapsed() < Duration::from_millis(30) {
            run();
            count += 1;
        }
        *sample = start.elapsed().as_secs_f64() * 1e6 / f64::from(count);
    }
    samples.sort_by(f64::total_cmp);
    println!("{name}: {:.2} us per iteration", samples[5]);
}

fn main() {
    for size in [1, 96, 1024] {
        let chunk = encode_frame(REQUEST).repeat(size);
        measure(&format!("unpack {size} frames"), || {
            let mut decoder = FrameDecoder::new();
            let docs = decoder.push(black_box(&chunk)).unwrap();
            assert_eq!(black_box(docs).len(), size);
            decoder.finish().unwrap();
        });
    }
    let response = format!(
        "toonrpc: \"1.0\"\nresult: {}\nid: 42",
        "x".repeat(256 * 1024)
    );
    let frame = encode_frame(response.as_bytes());
    measure("unpack 256 KiB in 1 KiB chunks", || {
        let mut decoder = FrameDecoder::new();
        let mut bytes = 0;
        for chunk in frame.chunks(1024) {
            for doc in decoder.push(black_box(chunk)).unwrap() {
                bytes += black_box(doc).len();
            }
        }
        decoder.finish().unwrap();
        assert_eq!(bytes, response.len());
    });
    let mut dispatcher = Dispatcher::new();
    dispatcher.register("tools/call", |_, _| {
        Ok(json!({"key": "record-12", "text": "x".repeat(4096)}))
    });
    let expected = dispatcher.dispatch(REQUEST).unwrap();
    assert!(expected.len() > 4096);
    measure("dispatch one call with a 4 KiB result", || {
        let response = dispatcher.dispatch(black_box(REQUEST)).unwrap();
        assert_eq!(black_box(response).len(), expected.len());
    });
}
