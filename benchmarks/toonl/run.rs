use reddb_io_toon::{ToonlReader, ToonlWriter, Value};
use std::{hint::black_box, time::Instant};

const ROWS: usize = 100_000;

fn measure(name: &str, mut run: impl FnMut() -> usize) {
    let expected = run();
    let mut times = [0.; 7];
    for ms in &mut times {
        let start = Instant::now();
        let actual = run();
        *ms = start.elapsed().as_secs_f64() * 1000.;
        assert_eq!(actual, expected);
    }
    times.sort_by(f64::total_cmp);
    let ms = times[3];
    println!(
        "Rust {name} {ms:.2} ms {:.0} rows/s",
        ROWS as f64 * 1000. / ms
    );
}

fn main() {
    let mut rows = Vec::new();
    let mut reversed = Vec::new();
    for id in 0..1000 {
        let row = format!(
            r#"{{"id":{id},"key":"memory.k{id}","active":true,"score":0.125,"note":"alpha, beta"}}"#
        );
        let other = format!(
            r#"{{"note":"alpha, beta","score":0.125,"active":true,"key":"memory.k{id}","id":{id}}}"#
        );
        rows.push(Value::from_json_str(&row).unwrap());
        reversed.push(Value::from_json_str(&other).unwrap());
    }
    let mut wire = Vec::new();
    let mut expected = 0;
    for mode in ["write", "shuffled", "tagged"] {
        measure(mode, || {
            let mut writer = ToonlWriter::new(Vec::with_capacity(ROWS * 50));
            for i in 0..ROWS {
                let row = &rows[i % rows.len()];
                if mode == "tagged" {
                    let lane = if i % 2 == 0 { "a" } else { "b" };
                    writer.write_tagged_record(lane, row).unwrap();
                } else if mode == "shuffled" && i % 2 == 1 {
                    writer.write_record(&reversed[i % rows.len()]).unwrap();
                } else {
                    writer.write_record(row).unwrap();
                }
            }
            wire = black_box(writer.finish().unwrap());
            wire.len()
        });
        match mode {
            "write" => expected = wire.len(),
            "shuffled" => assert_eq!(wire.len(), expected),
            _ => (),
        }
    }
    measure("read-tagged", || {
        let mut count = 0;
        for row in ToonlReader::new(wire.as_slice()) {
            black_box(row.unwrap());
            count += 1;
        }
        assert_eq!(count, ROWS);
        count
    });
}
