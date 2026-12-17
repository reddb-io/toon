//! Experimental, local pipe for the trusted catalog host. One independent
//! JSON envelope per line. No file paths, shell arguments or shared queries.
use super::{evaluate_document, format_values, parse_args, Variables};
use serde_json::{json, Value};
use std::io::{self, BufRead, Read, Write};

const MAX_FRAME: u64 = 4 * 1024 * 1024;

fn evaluate(frame: &Value) -> Result<String, String> {
    let format = match frame["format"].as_str() {
        Some(s @ ("json" | "toon")) => s,
        _ => return Err("Expected json or toon".into()),
    };
    let input = frame["wire"].as_str().ok_or("Missing input")?;
    let filter = frame["filter"]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 12_000)
        .ok_or("Invalid query")?;
    let args = frame["args"].as_object().ok_or("Expected bindings")?;
    let bindings: Vec<_> = args.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    let mut options = parse_args(
        [
            "--profile",
            "canonical",
            "-p",
            format,
            "-o",
            "json",
            "-c",
            ".",
        ]
        .into_iter()
        .map(String::from),
    )?;
    options.query = filter.to_owned();
    let values = evaluate_document(
        input,
        options.input_format,
        &options,
        &Variables::new(&bindings),
    )?;
    let output = format_values(&values, &options)?;
    if output.len() > 65536 {
        return Err("ENOBUFS".into());
    }
    Ok(output)
}

fn reply(line: &[u8]) -> Value {
    let Ok(frame) = serde_json::from_slice::<Value>(line) else {
        return json!({"error": "Invalid frame"});
    };
    let Some(id) = frame["id"].as_u64() else {
        return json!({"error": "Missing sequence number"});
    };
    match evaluate(&frame) {
        Ok(stdout) => json!({"id":id, "stdout":stdout}),
        Err(e) => json!({"id":id, "error": e.chars().take(320).collect::<String>()}),
    }
}

pub(super) fn serve(mut reader: impl BufRead, mut writer: impl Write) -> io::Result<()> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let n = reader
            .by_ref()
            .take(MAX_FRAME + 1)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return Ok(());
        }
        if n as u64 > MAX_FRAME || !line.ends_with(b"\n") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Invalid frame size or truncated frame",
            ));
        }
        writeln!(writer, "{}", reply(&line))?;
        writer.flush()?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rows_have_independent_bindings_and_errors() {
        let frame =
            json!({"id":1,"args":{"key":"007"},"wire":"{}","filter":"$key","format":"json"});
        let mut next = frame.clone();
        next["id"] = json!(2);
        next["args"] = json!({});
        let data = format!("{frame}\ninvalid\n{next}\n{frame}\n");
        let mut buf = vec![];
        serve(data.as_bytes(), &mut buf).unwrap();
        let rows = String::from_utf8(buf).unwrap();
        let rows: Vec<Value> = rows
            .lines()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0], json!({"id":1,"stdout":"\"007\"\n"}));
        assert!(rows[1]["error"].is_string());
        assert_eq!(rows[2]["id"], 2);
        assert!(rows[2]["error"].is_string());
        assert_eq!(rows[0], rows[3]);
    }

    #[test]
    fn incomplete_or_oversized_request_closes_the_pipe() {
        for data in [&b"{}"[..], &vec![b' '; MAX_FRAME as usize + 1][..]] {
            assert!(serve(data, io::sink()).is_err());
        }
    }
}
