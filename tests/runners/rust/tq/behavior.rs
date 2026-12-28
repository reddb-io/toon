//! CLI argument handling, diagnostics, and output modes.

use std::io::{self, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};

const SAMPLE: &str = r#"{"users":[{"name":"Ada","score":41,"team":"research"},{"name":"Bob","score":7,"team":"ops"}],"tags":["ops","core","ops"],"meta":{"team":"core","level":2},"phrase":"Ada-Lovelace","n":-3.5,"z":null,"flag":true}"#;

/// Every builtin rejects the types it cannot handle, with a diagnostic naming it.
#[test]
fn reports_type_and_arity_errors_per_builtin() {
    let cases = [
        (".z|add", "add cannot be applied to this value"),
        (".flag|length", "boolean has no length"),
        (".phrase|keys", "keys cannot be applied to this value"),
        (".phrase|has(\"x\")", "has() cannot check this value"),
        (".phrase|to_entries", "has no keys"),
        (
            ".tags|from_entries",
            "Cannot index string with string \"key\"",
        ),
        (
            ".phrase|from_entries",
            "from_entries cannot be applied to this value",
        ),
        (
            ".tags|split(\",\")",
            "split cannot be applied to this value",
        ),
        (
            ".phrase|join(\",\")",
            "join cannot be applied to this value",
        ),
        (".phrase|unique", "unique cannot be applied to this value"),
        (".phrase|sort_by(.x)", "Cannot iterate over string"),
        (".phrase|map(.x)", "cannot iterate over non-array"),
        (
            ".flag|test(\"x\")",
            "cannot be matched, as it is not a string",
        ),
        (".phrase|split(1)", "split argument must be a string"),
        (".users[0].score / 0", "division by zero"),
        (".tags + 1", "cannot add these values"),
        (".tags - 1", "cannot subtract these values"),
    ];

    for (filter, message) in cases {
        assert_error(&["-p", "json", "-o", "json", "-c", filter], SAMPLE, message);
    }

    assert_error(
        &["-p", "json", "-o", "json", "-c", "from_entries"],
        r#"[{"key":null,"value":1}]"#,
        "Cannot use null",
    );
    assert_error(
        &["-p", "json", "-o", "json", "-c", ".a * .a"],
        r#"{"a":1e308}"#,
        "number is not finite",
    );
}

#[test]
fn reports_filter_syntax_errors() {
    let cases = [
        (". | @nope", "unsupported identifier `@nope`"),
        ("map(.;.)", "unsupported identifier `map`"),
        (".users[x]", "unsupported identifier `x`"),
        (".[", "unexpected token `None`"),
        (". .", "unexpected trailing filter input"),
        (". |", "unexpected token"),
        ("\"unterminated", "unterminated string literal"),
        // A format name is an identifier, and an interpolation closes.
        ("@", "expected format name after `@`"),
        ("@1", "expected format name after `@`"),
        ("\"\\(1", "unterminated string interpolation"),
        ("\"\\(1,)\"", "unexpected token"),
        ("\"\\(1 2)\"", "unexpected trailing filter input"),
        // An object or pattern key names one field, so it cannot be built at
        // run time. tq says so instead of dropping the interpolation.
        ("{\"\\(.a)\": 1}", "expected object key"),
        (". as {\"\\(.a)\": $v} | $v", "expected pattern key"),
    ];

    for (filter, message) in cases {
        assert_error(&["-p", "json", "-o", "json", "-c", filter], SAMPLE, message);
    }
}

#[test]
fn reports_definition_syntax_and_arity_errors() {
    let cases = [
        ("def: 1; .", "expected identifier"),
        ("def f(1): .; f(2)", "expected function parameter"),
        ("def f(a: .; f(2)", "expected `RParen`"),
        // A definition with no filter after the semicolon.
        ("def f: 1;", "unexpected token"),
        // A call resolves by name and arity together, so neither spelling of a
        // mismatched call finds the definition.
        ("def f(a): a; f", "unsupported identifier `f`"),
        ("def f: 1; f(2)", "unsupported identifier `f`"),
    ];

    for (filter, message) in cases {
        assert_error(&["-p", "json", "-o", "json", "-c", filter], SAMPLE, message);
    }
}

/// jq recurses on its own stack and spins forever on a runaway definition. tq
/// recurses on the process stack, so the budget has to report a diagnostic
/// instead — and every recovery form has to unwind rather than retry the bomb.
#[test]
fn runaway_definitions_fail_cleanly_instead_of_overflowing_or_hanging() {
    let cases = [
        "def f: f; f",
        "def f: try f catch f; f",
        "def f: (f // f); f",
        "def f: [f, {a: f}]; f",
        "def f: f as $x | $x; f",
        "def f(g): g | f(f(g)); f(.)",
        "def f: walk(f); f",
        "def f: reduce (1, 2) as $x (f; f); f",
    ];

    for filter in cases {
        assert_error(
            &["-p", "json", "-o", "json", "-c", filter],
            SAMPLE,
            "maximum filter recursion depth",
        );
    }
}

/// The budget bounds nesting, not total work: sibling recursions each start
/// from the depth their caller was at.
#[test]
fn the_recursion_budget_is_released_as_calls_return() {
    let output = run_tq(
        &[
            "-p",
            "json",
            "-o",
            "json",
            "-c",
            "[range(20) | (def climb: if . < 60 then . + 1 | climb else . end; climb)] | unique",
        ],
        "null",
    );

    assert_eq!(
        output.status.code(),
        Some(0),
        "repeated deep recursion exits cleanly: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "[60]\n"
    );
}

#[test]
fn reports_argument_and_input_errors() {
    let usage = "usage: tq";

    assert_error(&["-o", "yaml", "."], SAMPLE, "unsupported format `yaml`");
    assert_error(
        &["--delimiter", "semicolon", "."],
        SAMPLE,
        "unsupported delimiter; expected comma, tab, or pipe",
    );
    // A format flag with nothing after it.
    assert_error(&["-p"], SAMPLE, usage);
    // An unknown flag, no query at all, and too many positionals.
    assert_error(&["-z", "."], SAMPLE, usage);
    assert_error(&[], SAMPLE, usage);
    assert_error(&["a", "b", "c"], SAMPLE, usage);
    // An unreadable input file.
    let missing = "/nonexistent/tq-input.json";
    assert_error(
        &["-p", "json", ".", missing],
        "",
        &std::fs::read(missing).unwrap_err().to_string(),
    );
    // Malformed input in either format.
    assert_error(&["-p", "json", "."], "{not json", "key must be a string");
    assert_error(&["-p", "yaml", "."], "name: [\n", "did not find expected");
    assert_error(&["."], "a: 1\n  b: 2\n", "over-indented line");
}

#[test]
fn oversized_counts_use_observed_items_for_queries_and_output() {
    let input = "a[99999999999999999999]: 1";
    let output = run_tq(
        &["-p", "toon", "--no-strict", "-o", "json", "-c", "."],
        input,
    );
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(output.stdout, b"{\"a\":[1]}\n");
    let output = run_tq(&["--no-strict", "-o", "toon", "."], input);
    assert!(output.status.success());
    assert_eq!(output.stdout, b"a[1]: 1\n");
    let rows = "r[99999999999999999999]{id}:\n  1\n  2";
    let output = run_tq(&["--no-strict", "-o", "json", ".r | length"], rows);
    assert!(output.status.success());
    assert_eq!(output.stdout, b"2\n");
    assert_error(&["--strict", "."], input, "but got 1");
    assert_error(
        &["--no-strict", "."],
        "a[99999999999999999999x]: 1",
        "invalid array length",
    );
}

#[test]
fn indent_requires_a_positive_integer_for_toon_input_or_output() {
    let json = r#"{"nested":{"value":1}}"#;
    for (source, target, input) in [
        ("json", "toon", json),
        ("toon", "json", "nested:\n  value: 1"),
    ] {
        for flag in ["0", "4spaces", "1.9", "-1", "nope"] {
            let args = ["-p", source, "-o", target, "--indent", flag, "."];
            let output = run_tq(&args, input);
            assert_eq!(output.status.code(), Some(1), "{args:?}");
            assert!(output.stdout.is_empty());
            assert!(String::from_utf8_lossy(&output.stderr).contains("`--indent`"));
        }
    }
    let output = run_tq(&["-p", "json", "-o", "toon", "--indent", "4", "."], json);
    assert!(output.status.success());
    assert_eq!(output.stdout, b"nested:\n    value: 1\n");
}

#[test]
fn compact_json_remains_available_without_zero_width_toon() {
    for args in [
        &["-p", "json", "--indent", "0", "."][..],
        &["-p", "json", "-c", "."][..],
    ] {
        let output = run_tq(args, r#"{"nested": {"value": 1}}"#);
        assert!(output.status.success());
        assert_eq!(output.stdout, b"{\"nested\":{\"value\":1}}\n");
    }
    let output = run_tq(
        &["-p", "toon", "-o", "json", "-c", "."],
        "nested:\n  value: 1",
    );
    assert!(output.status.success());
    assert_eq!(output.stdout, b"{\"nested\":{\"value\":1}}\n");
}

#[test]
fn yaml_input_defaults_to_toon_output() {
    let output = run_tq(&["-p", "yaml", "."], "name: Ada\nactive: true\n");
    assert_eq!(
        output.status.code(),
        Some(0),
        "YAML input exits cleanly: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "name: Ada\nactive: true\n"
    );
}

#[test]
fn yaml_input_preserves_order_and_is_detected_from_file_extension() {
    let mut path = temp_file("tq-input-order");
    path.set_extension("yaml");
    std::fs::write(&path, "zeta: last\nalpha: first\nnested:\n  b: 1\n  a: 2\n")
        .expect("write yaml input");

    let detected = run_tq(&["-o", "toon", ".", path.to_str().unwrap()], "");
    assert_eq!(
        detected.status.code(),
        Some(0),
        "YAML file exits cleanly: {}",
        String::from_utf8_lossy(&detected.stderr)
    );
    assert_eq!(
        String::from_utf8(detected.stdout).expect("stdout is utf-8"),
        "zeta: last\nalpha: first\nnested:\n  b: 1\n  a: 2\n"
    );

    let queried = run_tq(&["-o", "json", "-c", ".nested", path.to_str().unwrap()], "");
    assert_eq!(
        queried.status.code(),
        Some(0),
        "YAML query exits cleanly: {}",
        String::from_utf8_lossy(&queried.stderr)
    );
    assert_eq!(
        String::from_utf8(queried.stdout).expect("stdout is utf-8"),
        "{\"b\":1,\"a\":2}\n"
    );
}

#[test]
fn check_command_accepts_toonl_and_rejects_yaml_inputs() {
    let toonl = "[]{id,name}:\n1,Ada\n[=1]\n";
    let report = run_tq(&["check", "-p", "toonl"], toonl);
    assert_eq!(
        report.status.code(),
        Some(0),
        "TOONL check exits cleanly: {}",
        String::from_utf8_lossy(&report.stderr)
    );
    let stdout = String::from_utf8(report.stdout).expect("stdout is utf-8");
    assert!(stdout.contains("\"complete\": true"));
    assert!(stdout.contains("\"kind\": \"complete\""));

    assert_error(&["check", "-p", "yaml"], "", "usage: tq check");
    let mut path = temp_file("tq-check-input");
    path.set_extension("yml");
    std::fs::write(&path, "name: Ada\n").expect("write yaml input");
    assert_error(&["check", path.to_str().unwrap()], "", "usage: tq check");
    assert_error(
        &["check", "-p", "toon", "a.toon", "b.toon"],
        "",
        "usage: tq check",
    );
}

#[test]
fn reports_trim_and_close_argument_errors() {
    let trim_usage = "usage: tq trim --keep-last N";
    let close_usage = "usage: tq close";

    // Too many positionals, and `--in-place` with no file to write back to.
    assert_error(&["trim", "--keep-last", "1", "a", "b"], "", trim_usage);
    assert_error(
        &["trim", "--keep-last", "1", "--in-place"],
        "[]{a}:\n1\n[=1]\n",
        "--in-place requires FILE",
    );
    // An unknown flag is rejected the same way as for the query subcommand.
    assert_error(&["close", "--bogus"], "", close_usage);
    assert_error(&["close", "a", "b"], "", close_usage);
    // A close target that cannot be read.
    let missing = "/nonexistent/tq-close-input.toonl";
    assert_error(
        &["close", missing],
        "",
        &std::fs::read(missing).unwrap_err().to_string(),
    );
}

#[test]
fn trim_and_close_read_the_query_after_a_double_dash() {
    let path = temp_file("tq-trim-close-dashdash.toonl");
    std::fs::write(&path, "[]{id,name}:\n1,Ada\n[=1]\n").expect("write toonl input");

    // `--` still ends flag parsing for the trim and close subcommands, the
    // same way it does for the default query mode.
    let trimmed = run_tq(
        &["trim", "--keep-last", "1", "--", path.to_str().unwrap()],
        "",
    );
    assert_eq!(
        trimmed.status.code(),
        Some(0),
        "trim after -- exits cleanly"
    );
    assert_eq!(
        String::from_utf8(trimmed.stdout).expect("stdout is utf-8"),
        "[]{id,name}:\n1,Ada\n[=1]\n"
    );

    let closed = run_tq(&["close", "--", path.to_str().unwrap()], "");
    assert_eq!(
        closed.status.code(),
        Some(0),
        "close after -- exits cleanly"
    );
    assert_eq!(
        String::from_utf8(closed.stdout).expect("stdout is utf-8"),
        "[1]{id,name}:\n  1,Ada\n"
    );

    std::fs::remove_file(&path).expect("remove toonl input");
}

#[test]
fn trims_toonl_across_blank_lines_colon_led_rows_and_tagged_schema_rotation() {
    // A blank line between rows is ignored while scanning trim units, the
    // same way the TOONL reader ignores it.
    let blank = run_tq(&["trim", "--keep-last", "1"], "[]{a}:\n1\n\n2\n[=2]\n");
    assert_eq!(
        blank.status.code(),
        Some(0),
        "blank-line trim exits cleanly"
    );
    assert_eq!(
        String::from_utf8(blank.stdout).expect("stdout is utf-8"),
        "[]{a}:\n2\n[=1]\n"
    );

    // A row whose cell text happens to start with `:` is not mistaken for a
    // tagged-row prefix while scanning.
    let colon_led = run_tq(&["trim", "--keep-last", "1"], "[]{a}:\n:x\n2\n[=2]\n");
    assert_eq!(
        colon_led.status.code(),
        Some(0),
        "colon-led row trim exits cleanly"
    );
    assert_eq!(
        String::from_utf8(colon_led.stdout).expect("stdout is utf-8"),
        "[]{a}:\n2\n[=1]\n"
    );

    // A tagged lane re-declared with a new schema mid-stream updates the
    // live header tq tracks for that tag, rather than appending a second one.
    let rotated = run_tq(
        &["trim", "--keep-last", "1"],
        "[]<req>{a}:\nreq:1\n[]<req>{a,b}:\nreq:2,x\n",
    );
    assert_eq!(
        rotated.status.code(),
        Some(0),
        "tagged schema rotation trim exits cleanly: {}",
        String::from_utf8_lossy(&rotated.stderr)
    );
    assert_eq!(
        String::from_utf8(rotated.stdout).expect("stdout is utf-8"),
        "[]<req>{a,b}:\nreq:2,x\n"
    );
}

#[test]
fn trims_toonl_regenerates_a_missing_trailing_newline_on_retained_headers() {
    // The last header in the file has no trailing newline (a malformed but
    // tolerated input); `--keep-last 0` retains only the live headers, and
    // writing one back out has to add the newline `line_with_lf` owns.
    let path = temp_file("tq-trim-no-trailing-newline.toonl");
    std::fs::write(&path, "[]{a}:\n1\n2\n[]{a,b}:").expect("write toonl input");

    let output = run_tq(&["trim", "--keep-last", "0", path.to_str().unwrap()], "");
    assert_eq!(
        output.status.code(),
        Some(0),
        "trim exits cleanly: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "[]{a,b}:\n"
    );

    std::fs::remove_file(&path).expect("remove toonl input");
}

#[cfg(unix)]
#[test]
fn trims_toonl_in_place_reports_the_underlying_filesystem_error() {
    // When the temp-then-rename write itself fails for a reason other than a
    // name collision (here, a read-only parent directory), the atomic writer
    // surfaces the OS error instead of retrying.
    let dir = std::env::temp_dir().join(format!("tq-trim-readonly-dir.{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("create scratch dir");
    let path = dir.join("data.toonl");
    std::fs::write(&path, "[]{id,name}:\n1,Ada\n2,Bob\n[=2]\n").expect("write toonl input");

    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o555))
        .expect("make directory read-only");

    // Root ignores directory write permissions, so this guard keeps the test
    // meaningful when it runs as root instead of failing for the wrong reason.
    let probe = dir.join(".tq-trim-write-probe");
    let root_bypasses_permissions = std::fs::write(&probe, b"x").is_ok();
    let _ = std::fs::remove_file(&probe);

    if !root_bypasses_permissions {
        let output = run_tq(
            &[
                "trim",
                "--keep-last",
                "1",
                "--in-place",
                path.to_str().unwrap(),
            ],
            "",
        );
        assert_eq!(
            output.status.code(),
            Some(1),
            "in-place trim into a read-only directory fails"
        );
        let stderr = String::from_utf8(output.stderr).expect("stderr is utf-8");
        assert!(
            stderr.contains("Permission denied") || stderr.contains("permission denied"),
            "reports the filesystem error: {stderr}"
        );
    }

    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755))
        .expect("restore directory permissions");
    std::fs::remove_dir_all(&dir).expect("remove scratch dir");
}

#[test]
fn reports_the_crate_version_for_the_version_flags() {
    for flag in ["--version", "-V"] {
        let output = run_tq(&[flag], "");
        assert_eq!(output.status.code(), Some(0), "{flag} exits cleanly");
        assert_eq!(
            String::from_utf8(output.stdout).expect("stdout is utf-8"),
            format!("tq {}\n", env!("CARGO_PKG_VERSION"))
        );
    }
}

#[test]
fn reads_the_query_after_a_double_dash_and_the_input_from_a_file() {
    let path = std::env::temp_dir().join("tq-behavior-input.json");
    std::fs::write(&path, SAMPLE).expect("write temp input");

    let output = run_tq(
        &[
            "-p",
            "json",
            "-o",
            "json",
            "-c",
            "--",
            ".meta.team",
            path.to_str().expect("temp path is utf-8"),
        ],
        "",
    );

    assert_eq!(output.status.code(), Some(0), "reads the file");
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "\"core\"\n"
    );

    std::fs::remove_file(&path).expect("remove temp input");
}

#[test]
fn reports_encode_token_statistics_for_stdin_and_file_without_touching_stdout() {
    let input = r#"{"name":"Ada","items":[1,2,3]}"#;
    let expected_stdout = "name: Ada\nitems[3]: 1,2,3\n";
    let expected_stderr = "● Token estimates: ~14 (JSON) → ~12 (TOON)\n\
✔ Saved ~2 tokens (-14.3%)\n";

    let stdin = run_tq(&["-p", "json", "-o", "toon", "--stats", "."], input);
    assert_eq!(stdin.status.code(), Some(0), "stdin conversion succeeds");
    assert_eq!(
        String::from_utf8(stdin.stdout).expect("stdout is utf-8"),
        expected_stdout
    );
    assert_eq!(
        String::from_utf8(stdin.stderr).expect("stderr is utf-8"),
        expected_stderr
    );

    let mut path = temp_file("tq-token-statistics");
    path.set_extension("json");
    std::fs::write(&path, input).expect("write JSON input");
    let file = run_tq(
        &[
            "-o",
            "toon",
            "--stats",
            ".",
            path.to_str().expect("temp path is utf-8"),
        ],
        "",
    );
    assert_eq!(file.status.code(), Some(0), "file conversion succeeds");
    assert_eq!(
        String::from_utf8(file.stdout).expect("stdout is utf-8"),
        expected_stdout
    );
    assert_eq!(
        String::from_utf8(file.stderr).expect("stderr is utf-8"),
        expected_stderr
    );
    std::fs::remove_file(path).expect("remove JSON input");
}

#[test]
fn encode_token_statistics_match_tokenx_multilingual_rules() {
    let input = r#"{"cjk":"漢字","german":"übergröße","central":"zażółć","space":"a b"}"#;
    let output = run_tq(&["-p", "json", "-o", "toon", "--stats", "."], input);

    assert_eq!(output.status.code(), Some(0), "conversion succeeds");
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "cjk: 漢字\ngerman: übergröße\ncentral: zażółć\nspace: a b\n"
    );
    assert_eq!(
        String::from_utf8(output.stderr).expect("stderr is utf-8"),
        "● Token estimates: ~29 (JSON) → ~18 (TOON)\n\
✔ Saved ~11 tokens (-37.9%)\n"
    );

    let ranges = run_tq(
        &["-p", "json", "-o", "toon", "--stats", "."],
        r#"["łłłł","㐀","、","！","゠","⺀","㇀","㈀","㌀","가","ᄀ","㄰","ꥠ","ힰ"]"#,
    );
    assert_eq!(ranges.status.code(), Some(0), "range conversion succeeds");
    assert_eq!(
        String::from_utf8(ranges.stdout).expect("stdout is utf-8"),
        "[14]: łłłł,㐀,、,！,゠,⺀,㇀,㈀,㌀,가,ᄀ,㄰,ꥠ,ힰ\n"
    );
    assert_eq!(
        String::from_utf8(ranges.stderr).expect("stderr is utf-8"),
        "● Token estimates: ~56 (JSON) → ~31 (TOON)\n\
✔ Saved ~25 tokens (-44.6%)\n"
    );
}

#[test]
fn selects_output_shape_with_raw_pretty_and_toon_modes() {
    // Raw output unwraps strings only; other values keep their encoding.
    let raw = run_tq(&["-p", "json", "-o", "json", "-r", ".phrase"], SAMPLE);
    assert_eq!(
        String::from_utf8(raw.stdout).expect("stdout is utf-8"),
        "Ada-Lovelace\n"
    );
    let raw_number = run_tq(&["-p", "json", "-o", "json", "-r", "-c", ".n"], SAMPLE);
    assert_eq!(
        String::from_utf8(raw_number.stdout).expect("stdout is utf-8"),
        "-3.5\n"
    );

    // Without -c, JSON is pretty-printed.
    let pretty = run_tq(&["-p", "json", "-o", "json", ".meta"], SAMPLE);
    assert_eq!(
        String::from_utf8(pretty.stdout).expect("stdout is utf-8"),
        "{\n  \"team\": \"core\",\n  \"level\": 2\n}\n"
    );

    // TOON in, TOON out is the default on both sides.
    let toon = run_tq(&["."], "a: 1\nb[2]: x,y\n");
    assert_eq!(
        String::from_utf8(toon.stdout).expect("stdout is utf-8"),
        "a: 1\nb[2]: x,y\n"
    );

    // A scalar result still gets its terminating newline.
    let scalar = run_tq(&[".a"], "a: 1\n");
    assert_eq!(
        String::from_utf8(scalar.stdout).expect("stdout is utf-8"),
        "1\n"
    );
}

#[test]
fn supports_toonl_row_streams_slurp_output_and_file_detection() {
    let input = "[]{id,name}:\n1,Ada\n2,Linus\n[=2]\n";

    let rows = run_tq(&["-p", "toonl", "-o", "json", "-c", ".name"], input);
    assert_eq!(rows.status.code(), Some(0), "toonl rows exit cleanly");
    assert_eq!(
        String::from_utf8(rows.stdout).expect("stdout is utf-8"),
        "\"Ada\"\n\"Linus\"\n"
    );

    let slurped = run_tq(
        &["-p", "toonl", "-o", "json", "-c", "-s", "map(.name)"],
        input,
    );
    assert_eq!(slurped.status.code(), Some(0), "toonl slurp exits cleanly");
    assert_eq!(
        String::from_utf8(slurped.stdout).expect("stdout is utf-8"),
        "[\"Ada\",\"Linus\"]\n"
    );

    let toonl = run_tq(
        &["-p", "json", "-o", "toonl", "."],
        r#"{"id":1,"name":"Ada"}"#,
    );
    assert_eq!(toonl.status.code(), Some(0), "toonl output exits cleanly");
    assert_eq!(
        String::from_utf8(toonl.stdout).expect("stdout is utf-8"),
        "[]{id,name}:\n1,Ada\n[=1]\n"
    );

    let path = std::env::temp_dir().join("tq-behavior-input.toonl");
    std::fs::write(&path, input).expect("write toonl temp input");
    let detected = run_tq(&["-o", "json", "-c", ".id", path.to_str().unwrap()], "");
    assert_eq!(
        detected.status.code(),
        Some(0),
        "detects .toonl input: {}",
        String::from_utf8_lossy(&detected.stderr)
    );
    assert_eq!(
        String::from_utf8(detected.stdout).expect("stdout is utf-8"),
        "1\n2\n"
    );
    std::fs::remove_file(&path).expect("remove toonl temp input");
}

#[test]
fn trims_toonl_keep_last_to_stdout_and_preserves_noop_bytes() {
    let input = "[]{ts,level,msg}:\n\
2026-07-14T03:00:00Z,info,boot\n\
2026-07-14T03:00:01Z,info,ready\n\
2026-07-14T03:00:02Z,error,\"disk full\"\n\
2026-07-14T03:00:03Z,info,recovered\n\
[=4]\n";
    let path = temp_file("tq-trim-stdout.toonl");
    std::fs::write(&path, input).expect("write toonl input");

    let trimmed = run_tq(&["trim", "--keep-last", "2", path.to_str().unwrap()], "");
    assert_eq!(
        trimmed.status.code(),
        Some(0),
        "trim exits cleanly: {}",
        String::from_utf8_lossy(&trimmed.stderr)
    );
    assert_eq!(
        String::from_utf8(trimmed.stdout).expect("stdout is utf-8"),
        "[]{ts,level,msg}:\n\
2026-07-14T03:00:02Z,error,\"disk full\"\n\
2026-07-14T03:00:03Z,info,recovered\n\
[=2]\n"
    );

    let noop = run_tq(&["trim", "--keep-last", "99", path.to_str().unwrap()], "");
    assert_eq!(noop.status.code(), Some(0), "noop trim exits cleanly");
    assert_eq!(
        String::from_utf8(noop.stdout).expect("stdout is utf-8"),
        input
    );
    std::fs::remove_file(&path).expect("remove toonl input");
}

#[test]
fn trims_toonl_in_place_with_same_result_on_repeat() {
    let input = "[]{id,name}:\n1,Ada\n2,Bob\n3,Cy\n[=3]\n";
    let expected = "[]{id,name}:\n2,Bob\n3,Cy\n[=2]\n";
    let path = temp_file("tq-trim-in-place.toonl");
    std::fs::write(&path, input).expect("write toonl input");

    let first = run_tq(
        &[
            "trim",
            "--keep-last",
            "2",
            "--in-place",
            path.to_str().unwrap(),
        ],
        "",
    );
    assert_eq!(
        first.status.code(),
        Some(0),
        "in-place trim exits cleanly: {}",
        String::from_utf8_lossy(&first.stderr)
    );
    assert!(first.stdout.is_empty(), "in-place trim writes no stdout");
    assert_eq!(
        std::fs::read_to_string(&path).expect("read trimmed"),
        expected
    );

    let second = run_tq(
        &[
            "trim",
            "--keep-last",
            "2",
            "--in-place",
            path.to_str().unwrap(),
        ],
        "",
    );
    assert_eq!(
        second.status.code(),
        Some(0),
        "repeat in-place trim exits cleanly"
    );
    assert_eq!(
        std::fs::read_to_string(&path).expect("read repeated trim"),
        expected
    );
    std::fs::remove_file(&path).expect("remove toonl input");
}

#[test]
fn trims_toonl_across_schema_rotation_and_zero_rows() {
    let input = "[]{id,name}:\n1,Ada\n2,Bob\n[]{id,name,role}:\n3,Cy,dev\n4,Di,ops\n[=2]\n";

    let spanning = run_tq(&["trim", "--keep-last", "3"], input);
    assert_eq!(
        spanning.status.code(),
        Some(0),
        "rotation trim exits cleanly: {}",
        String::from_utf8_lossy(&spanning.stderr)
    );
    assert_eq!(
        String::from_utf8(spanning.stdout).expect("stdout is utf-8"),
        "[]{id,name}:\n2,Bob\n[]{id,name,role}:\n3,Cy,dev\n4,Di,ops\n[=2]\n"
    );

    let empty = run_tq(&["trim", "--keep-last", "0"], input);
    assert_eq!(
        empty.status.code(),
        Some(0),
        "zero-row trim exits cleanly: {}",
        String::from_utf8_lossy(&empty.stderr)
    );
    assert_eq!(
        String::from_utf8(empty.stdout).expect("stdout is utf-8"),
        "[]{id,name,role}:\n[=0]\n"
    );
}

#[test]
fn trim_property_keeps_last_rows_and_updates_trailer_around_cut() {
    for total in 1..=6 {
        for keep in 0..=total + 2 {
            for trailer in [false, true] {
                let input = numbered_toonl(total, trailer);
                let trim = run_tq(&["trim", "--keep-last", &keep.to_string()], &input);
                assert_eq!(
                    trim.status.code(),
                    Some(0),
                    "trim total={total} keep={keep} trailer={trailer}: {}",
                    String::from_utf8_lossy(&trim.stderr)
                );
                let output = String::from_utf8(trim.stdout).expect("stdout is utf-8");
                if keep >= total {
                    assert_eq!(output, input, "oversized keep is byte-for-byte noop");
                }

                let ids = run_tq(&["-p", "toonl", "-o", "json", "-c", ".id"], &output);
                assert_eq!(
                    ids.status.code(),
                    Some(0),
                    "trimmed output decodes: {}",
                    String::from_utf8_lossy(&ids.stderr)
                );
                let expected_ids = (total.saturating_sub(keep)..total)
                    .map(|index| format!("{}\n", index + 1))
                    .collect::<String>();
                assert_eq!(
                    String::from_utf8(ids.stdout).expect("ids stdout is utf-8"),
                    expected_ids
                );
                if keep < total {
                    if trailer {
                        assert!(
                            output.ends_with(&format!("[={keep}]\n")),
                            "trim recounts the first retained trailer"
                        );
                    } else {
                        assert!(
                            !output.contains("[="),
                            "trim does not invent a trailer for an open segment"
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn supports_v0_2_toonl_query_trim_and_close_variants() {
    let input = "[]<req>{method,path,status}:\n\
[]<metric>{name,value}:\n\
req:GET,/health,200\n\
metric:cpu,0.42\n\
[]{event}:\n\
[~]{event}:\n\
started\n\
req:POST,/login,401\n\
metric:mem,0.70\n";

    let queried = run_tq(&["-p", "toonl", "-o", "json", "-c", ".method"], input);
    assert_eq!(
        queried.status.code(),
        Some(0),
        "v0.2 query exits cleanly: {}",
        String::from_utf8_lossy(&queried.stderr)
    );
    assert_eq!(
        String::from_utf8(queried.stdout).expect("stdout is utf-8"),
        "\"GET\"\nnull\nnull\n\"POST\"\nnull\n"
    );

    let trimmed = run_tq(&["trim", "--keep-last", "3"], input);
    assert_eq!(
        trimmed.status.code(),
        Some(0),
        "tagged trim exits cleanly: {}",
        String::from_utf8_lossy(&trimmed.stderr)
    );
    let trimmed = String::from_utf8(trimmed.stdout).expect("stdout is utf-8");
    assert_eq!(
        trimmed,
        "[]<req>{method,path,status}:\n\
[]<metric>{name,value}:\n\
[]{event}:\n\
started\n\
req:POST,/login,401\n\
metric:mem,0.70\n"
    );

    let trimmed_methods = run_tq(&["-p", "toonl", "-o", "json", "-c", ".method"], &trimmed);
    assert_eq!(
        trimmed_methods.status.code(),
        Some(0),
        "trimmed tagged output decodes: {}",
        String::from_utf8_lossy(&trimmed_methods.stderr)
    );
    assert_eq!(
        String::from_utf8(trimmed_methods.stdout).expect("stdout is utf-8"),
        "null\n\"POST\"\nnull\n"
    );

    let per_lane = run_tq(&["close"], input);
    assert_eq!(
        per_lane.status.code(),
        Some(0),
        "per-lane close exits cleanly: {}",
        String::from_utf8_lossy(&per_lane.stderr)
    );
    assert_eq!(
        String::from_utf8(per_lane.stdout).expect("stdout is utf-8"),
        "[2]{method,path,status}:\n  GET,/health,200\n  POST,/login,401\n[2]{name,value}:\n  cpu,0.42\n  mem,0.70\n[1]{event}:\n  started\n"
    );

    let interleaved = run_tq(&["close", "--interleaved"], input);
    assert_eq!(
        interleaved.status.code(),
        Some(0),
        "interleaved close exits cleanly: {}",
        String::from_utf8_lossy(&interleaved.stderr)
    );
    assert_eq!(
        String::from_utf8(interleaved.stdout).expect("stdout is utf-8"),
        "[1]{method,path,status}:\n  GET,/health,200\n[1]{name,value}:\n  cpu,0.42\n[1]{event}:\n  started\n[1]{method,path,status}:\n  POST,/login,401\n[1]{name,value}:\n  mem,0.70\n"
    );
}

fn assert_error(args: &[&str], stdin: &str, message: &str) {
    let output = run_tq(args, stdin);
    let stderr = String::from_utf8(output.stderr).expect("stderr is utf-8");

    assert_eq!(
        output.status.code(),
        Some(1),
        "{args:?} exits with a failure code, got stderr: {stderr}"
    );
    assert!(
        stderr.contains(message),
        "{args:?} reports `{message}`, got: {stderr}"
    );
}

fn numbered_toonl(total: usize, trailer: bool) -> String {
    let mut input = "[]{id,name}:\n".to_owned();
    for index in 1..=total {
        input.push_str(&format!("{index},name{index}\n"));
    }
    if trailer {
        input.push_str(&format!("[={total}]\n"));
    }
    input
}

fn temp_file(name: &str) -> std::path::PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    std::env::temp_dir().join(format!(
        "{name}.{}.{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ))
}

#[test]
fn profiles_select_toon_syntax_for_reads_writes_and_check() {
    let input = "[1]{id,tags[;]}:\n  1,a;b\n";
    let canonical = r#"[{"id":1,"tags[;]":"a;b"}]"#;
    let reddb = r#"[{"id":1,"tags":["a","b"]}]"#;
    for (profile, expected) in [("canonical", canonical), ("reddb", reddb)] {
        for mode in ["--strict", "--no-strict"] {
            let output = run_tq(
                &[
                    "--profile",
                    profile,
                    mode,
                    "-p",
                    "toon",
                    "-o",
                    "json",
                    "-c",
                    ".",
                ],
                input,
            );
            assert!(output.status.success());
            assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), expected);
        }
        let output = run_tq(
            &[
                "--profile",
                profile,
                "--primitive-array-columns",
                "-p",
                "json",
                "-o",
                "toon",
                ".",
            ],
            reddb,
        );
        assert!(output.status.success());
        assert_eq!(
            String::from_utf8(output.stdout)
                .unwrap()
                .contains("tags[;]"),
            profile == "reddb"
        );
        let check = run_tq(
            &["check", "-p", "toon", &format!("--profile={profile}")],
            "[1]{v[2]}:\n  1,2\n",
        );
        assert_eq!(check.status.success(), profile == "reddb");
    }
    assert_error(&["--profile", "bad", "."], input, "Invalid profile");
}

fn run_tq(args: &[&str], stdin: &str) -> std::process::Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_tq"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn tq");

    if let Err(error) = child
        .stdin
        .as_mut()
        .expect("stdin is piped")
        .write_all(stdin.as_bytes())
    {
        // A tq that fails fast (usage error) may exit before reading stdin;
        // the resulting broken pipe is not a test failure.
        assert_eq!(error.kind(), io::ErrorKind::BrokenPipe, "write stdin");
    }

    child.wait_with_output().expect("wait for tq")
}

#[test]
fn slicing_a_string_yields_the_substring() {
    let output = run_tq(&["-p", "json", "-o", "json", "-c", ".phrase[1:2]"], SAMPLE);

    assert_eq!(output.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        "\"d\"\n"
    );
}

#[test]
fn reports_the_remaining_evaluator_and_parser_errors() {
    let cases = [
        (".n * .phrase", r#"{"n":2,"phrase":"x"}"#, "expected number"),
        ("17 % 0", "null", "division by zero"),
        ("join(\",\")", "[[1],2]", "join cannot stringify this value"),
        (
            "split((\"a\",\"b\"))",
            r#""abc""#,
            "split argument must produce one value",
        ),
        (".a b", "{}", "unexpected trailing filter input"),
        ("{1:2}", "{}", "expected object key"),
        ("map(.", "{}", "expected `RParen`"),
        (". as $x", "{}", "expected `Pipe`"),
        // jq's assignment level is non-associative, so a second operator at
        // the same level is left over rather than grouped.
        (".a = .b = 1", "{}", "unexpected trailing filter input"),
        (".a |= .b |= 1", "{}", "unexpected trailing filter input"),
        // The left-hand side has to name a location, not compute a value.
        ("(.a|length) = 1", "{}", "Invalid path expression"),
        (".a += \"x\"", "{\"a\":1}", "cannot add these values"),
        (".a -= 1", "{}", "cannot subtract these values"),
        (".a /= 0", "{\"a\":1}", "division by zero"),
        // A lone `!` that is not doubled up is an unfinished operator.
        (".a!1", "{}", "expected `=`"),
    ];

    for (filter, input, message) in cases {
        assert_error(
            &["-p", "json", "-o", "json", "-c", "--", filter],
            input,
            message,
        );
    }
}

#[test]
fn preserves_generator_short_circuiting_and_partial_results() {
    for (filter, expected) in [
        ("[(false,true) and (true,false)]", "[false,true,false]"),
        ("[(true,false) or (true,false)]", "[true,true,false]"),
        ("[false and error(1),true or error(2)]", "[false,true]"),
        ("[try ((1,2,error(3)) | (.,error(4))) catch .]", "[1,4]"),
        (
            "[try (if (false,true,error(3)) then error(8) else 5 end) catch .]",
            "[5,8]",
        ),
        ("[1+2*3,9-3-2,1+2*3==7 and 0<1]", "[7,4,true]"),
    ] {
        let result = run_tq(&["-n", "-o", "json", "-c", filter], "");
        assert!(result.status.success(), "{filter}: {:?}", result.stderr);
        assert_eq!(
            String::from_utf8(result.stdout).unwrap().trim(),
            expected,
            "{filter}"
        );
    }
}

#[test]
fn decodes_unpadded_base64_and_distinguishes_invalid_input() {
    let output = run_tq(
        &["-p", "json", "-o", "json", "-c", "map(@base64d)"],
        r#"["YQ", "YR", "YQ=ignored", "YWI", "/w"]"#,
    );
    assert!(output.status.success());
    assert_eq!(
        String::from_utf8(output.stdout).unwrap().trim(),
        "[\"a\",\"a\",\"a\",\"ab\",\"\u{fffd}\"]"
    );
    assert_error(
        &["-p", "json", "@base64d"],
        r#""A""#,
        "trailing base64 byte found",
    );
    assert_error(
        &["-p", "json", "@base64d"],
        r#""%""#,
        "is not valid base64 data",
    );
}

#[test]
fn object_entries_canonicalize_rounded_numbers_before_indexing() {
    let result = run_tq(
        &[
            "-p",
            "json",
            "-o",
            "json",
            "-c",
            "to_entries | map(.value) | index(1)",
        ],
        r#"{"x":1.00000000000000001}"#,
    );
    assert!(result.status.success());
    assert_eq!(result.stdout, b"0\n");
}
