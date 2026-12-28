//! The `toon` bin against the shared cross-language CLI corpus.
//!
//! `tests/golden/toon-cli/` pins one invocation per directory: the argv, the
//! stdin, the files in the working directory, and the exact stdout, stderr,
//! exit code, and written files it must produce. `packages/toon/test/
//! cli-golden.test.mjs` drives the same corpus through the TypeScript bin, so
//! a case that passes on both sides is byte parity between the two
//! front-ends — the contract Spec #359 asks for.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

struct Case {
    name: String,
    args: Vec<String>,
    stdin: String,
    files: Vec<(String, Vec<u8>)>,
    stdout: String,
    stderr: String,
    exit_code: i32,
    outputs: Vec<(String, Vec<u8>)>,
}

#[test]
fn golden_cli_cases_match_byte_for_byte() {
    for path in case_dirs() {
        let case = read_case(&path);
        let workspace = TempWorkspace::new(&case);
        let output = run_toon(&case, workspace.path());
        let name = &case.name;

        assert_eq!(
            String::from_utf8(output.stdout).expect("stdout is utf-8"),
            case.stdout,
            "{name} stdout"
        );
        assert_eq!(
            String::from_utf8(output.stderr).expect("stderr is utf-8"),
            case.stderr,
            "{name} stderr"
        );
        assert_eq!(
            output.status.code(),
            Some(case.exit_code),
            "{name} exit code"
        );

        for (file, expected) in &case.outputs {
            let written = fs::read(workspace.path().join(file))
                .unwrap_or_else(|error| panic!("{name} did not write {file}: {error}"));
            assert_eq!(&written, expected, "{name} wrote {file}");
        }
    }
}

/// The corpus only earns its keep while both front-ends actually read it, so a
/// case the TypeScript runner cannot see is a case that proves nothing.
#[test]
fn every_case_is_visible_to_the_typescript_runner() {
    let runner = fs::read_to_string(repo_path("packages/toon/test/cli-golden.test.mjs"))
        .expect("the TypeScript golden runner exists");

    assert!(
        runner.contains("tests/golden/toon-cli"),
        "the TypeScript runner must read the shared corpus directory"
    );
}

/// `cargo install reddb-io-toon` has to yield a binary named `toon`, which is
/// a manifest claim rather than a runtime one — so the manifest is what the
/// test reads.
#[test]
fn the_publishing_crate_declares_the_toon_binary() {
    let manifest = fs::read_to_string(repo_path("crates/toon/Cargo.toml"))
        .expect("the crate manifest is readable");

    assert!(
        manifest.contains("[[bin]]") && manifest.contains("name = \"toon\""),
        "the publishing crate must declare the `toon` bin: {manifest}"
    );
    assert!(
        manifest.contains("name = \"reddb-io-toon\""),
        "the crate name stays reddb-io-*"
    );
}

#[test]
fn version_reports_the_crate_version() {
    let output = run_toon_in(&["--version".to_owned()], "", Path::new("."));

    assert_eq!(
        String::from_utf8(output.stdout).expect("stdout is utf-8"),
        format!("{}\n", env!("CARGO_PKG_VERSION"))
    );
    assert_eq!(output.status.code(), Some(0));
}

/// A file the CLI cannot read is a failure the user can act on, not a panic.
#[test]
fn a_missing_input_file_fails_with_a_clean_message() {
    let output = run_toon_in(&["nowhere.json".to_owned()], "", Path::new("."));
    let stderr = String::from_utf8(output.stderr).expect("stderr is utf-8");

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty(), "{stderr}");
    assert!(stderr.starts_with("✖ Failed to read `"), "{stderr}");
    assert!(stderr.contains("nowhere.json"), "{stderr}");
}

/// `--verbose` is the one flag whose output cannot be pinned cross-language:
/// upstream appends a JavaScript stack. Rust carries the cause chain instead,
/// so the corpus leaves it out and this case pins the Rust half.
#[test]
fn verbose_appends_the_cause_chain() {
    let plain = run_toon_in(&[], "{oops", Path::new("."));
    let verbose = run_toon_in(&["--verbose".to_owned()], "{oops", Path::new("."));

    let plain_stderr = String::from_utf8(plain.stderr).expect("stderr is utf-8");
    let verbose_stderr = String::from_utf8(verbose.stderr).expect("stderr is utf-8");

    assert_eq!(plain.status.code(), Some(1));
    assert!(
        plain_stderr.starts_with("✖ Failed to parse JSON: "),
        "{plain_stderr}"
    );
    assert!(!plain_stderr.contains("Caused by:"), "{plain_stderr}");
    assert!(verbose_stderr.contains("Caused by: "), "{verbose_stderr}");
}

#[test]
fn same_file_and_hard_link_outputs_are_replaced_only_on_success() {
    let workspace = TempWorkspace::empty("same-file-output");
    let cwd = workspace.path();
    for target in ["input.toon", "link.json"] {
        for (input, code) in [("name: Ada\n", 0), ("items[2]: 1\n", 1)] {
            fs::write(cwd.join("input.toon"), input).unwrap();
            if target == "link.json" {
                fs::hard_link(cwd.join("input.toon"), cwd.join(target)).unwrap();
            }
            let args = ["input.toon", "-o", target].map(str::to_owned);
            let run = run_toon_in(&args, "", cwd);
            assert_eq!(run.status.code(), Some(code), "{run:?}");
            let expected = if code == 0 {
                "{\n  \"name\": \"Ada\"\n}\n"
            } else {
                input
            };
            assert_eq!(fs::read_to_string(cwd.join(target)).unwrap(), expected);
            if target == "link.json" {
                assert_eq!(fs::read_to_string(cwd.join("input.toon")).unwrap(), input);
                fs::remove_file(cwd.join(target)).unwrap();
            }
            assert_eq!(fs::read_dir(cwd).unwrap().count(), 1);
        }
    }
}

#[test]
fn invalid_utf8_is_rejected_on_stdin_files_and_check_in_both_modes() {
    let workspace = TempWorkspace::empty("invalid-utf8");
    let cwd = workspace.path();
    let output = cwd.join("out.txt");
    fs::write(&output, "keep").unwrap();
    for (mode, bytes) in [
        ("-d", &b"name: \xff\n"[..]),
        ("-d", &b"name: \xe2\x82"[..]),
        ("-e", &b"\"\xff\""[..]),
    ] {
        fs::write(cwd.join("input.txt"), bytes).unwrap();
        for strict in ["--strict", "--no-strict"] {
            for file in [false, true] {
                for target in [&[][..], &["--check"][..], &["-o", "out.txt"][..]] {
                    let mut args = vec![mode.to_owned(), strict.to_owned()];
                    if file {
                        args.push("input.txt".to_owned());
                    }
                    args.extend(target.iter().map(|s| s.to_string()));
                    let run = run_toon_bytes(&args, if file { b"" } else { bytes }, cwd);
                    assert_eq!(run.status.code(), Some(1), "{args:?}");
                    assert!(run.stdout.is_empty());
                    assert_eq!(run.stderr, "✖ Input is not valid UTF-8\n".as_bytes());
                    assert_eq!(fs::read(&output).unwrap(), b"keep");
                }
            }
        }
    }
}

#[test]
fn valid_utf8_survives_a_split_code_point_and_literal_replacement_character() {
    let workspace = TempWorkspace::empty("split-utf8");
    // The first byte of the moon falls at the end of the 8 KiB read buffer.
    let text = format!("{}🌙�", "x".repeat(8191 - "a: ".len()));
    fs::write(workspace.path().join("input.toon"), format!("a: {text}\n")).unwrap();
    for strict in ["--strict", "--no-strict"] {
        let args = ["input.toon".to_owned(), strict.to_owned()];
        let run = run_toon_in(&args, "", workspace.path());
        assert!(run.status.success());
        assert_eq!(
            run.stdout,
            format!("{{\n  \"a\": \"{text}\"\n}}\n").as_bytes()
        );
    }
}

#[test]
fn tolerant_decode_and_check_reject_content_after_the_root() {
    let workspace = TempWorkspace::empty("trailing-content");
    for root in ["[]", "[2]: 1,2"] {
        // Place a malformed byte beyond the first read. The trailing line
        // itself must be an error before the decoder can discard the rest.
        let mut input = format!("{root}\njunk: 3\n{}", " ".repeat(16384)).into_bytes();
        input.push(0xff);
        fs::write(workspace.path().join("input.toon"), input).unwrap();
        for check in [false, true] {
            let mut args = vec!["input.toon".to_owned(), "--no-strict".to_owned()];
            if check {
                args.push("--check".to_owned());
            }
            let run = run_toon_in(&args, "", workspace.path());
            assert_eq!(run.status.code(), Some(1));
            assert!(
                String::from_utf8_lossy(&run.stderr).contains("line 2: expected end of document")
            );
            assert!(run.stdout.is_empty());
        }
    }
}

#[test]
fn late_invalid_utf8_preserves_existing_output_after_a_write_batch() {
    let workspace = TempWorkspace::empty("late-invalid-utf8");
    let cwd = workspace.path();
    let rows = format!("  1,{}\n", "x".repeat(1024)).repeat(100);
    let mut input = format!("[101]{{id,text}}:\n{rows}  2,").into_bytes();
    input.extend([0xf0, 0x9f]);
    fs::write(cwd.join("in.toon"), input).unwrap();
    fs::write(cwd.join("out.json"), "previous").unwrap();
    for mode in ["--strict", "--no-strict"] {
        let args = ["in.toon", mode, "-o", "out.json"].map(str::to_owned);
        let run = run_toon_in(&args, "", cwd);
        assert_eq!(run.status.code(), Some(1));
        assert_eq!(run.stderr, "✖ Input is not valid UTF-8\n".as_bytes());
        assert!(run.stdout.is_empty());
        assert_eq!(fs::read(cwd.join("out.json")).unwrap(), b"previous");
        assert_eq!(fs::read_dir(cwd).unwrap().count(), 2);
    }
}

#[test]
fn duplicate_keys_preserve_order_and_exact_integer_tokens() {
    let workspace = TempWorkspace::empty("repeated-key");
    let input = "a: 1\nb: 3\na: 18446744073709551617\n";
    let strict = run_toon_in(&["-d".to_owned()], input, workspace.path());
    assert_eq!(strict.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&strict.stderr).contains("duplicate object key"));

    let args = ["-d", "--no-strict", "--indent", "4"].map(str::to_owned);
    let run = run_toon_in(&args, input, workspace.path());
    assert!(run.status.success());
    assert_eq!(
        run.stdout,
        b"{\n    \"a\": 18446744073709551617,\n    \"b\": 3\n}\n"
    );
    let check = ["-d", "--no-strict", "--check"].map(str::to_owned);
    let run = run_toon_in(&check, input, workspace.path());
    assert!(run.status.success());
    assert!(run.stdout.is_empty());
}

/// The Rust front end keeps integer tokens beyond i64/u64 exact when it writes
/// JSON, where the TypeScript front end, like any f64 host, rounds them. Kept
/// out of the shared golden corpus because the two ports differ by design.
#[test]
fn decode_writes_integers_beyond_u64_exactly() {
    let workspace = TempWorkspace::empty("big-integers");
    let run = run_toon_in(
        &["-d".to_owned()],
        "a: 18446744073709551616\nb: -1000000000000000000000000000001\nc: 1.5\nd: 5e-324\n",
        workspace.path(),
    );

    assert_eq!(run.status.code(), Some(0));
    assert_eq!(
        String::from_utf8(run.stdout).expect("stdout is utf-8"),
        "{\n  \"a\": 18446744073709551616,\n  \"b\": -1000000000000000000000000000001,\n  \"c\": 1.5,\n  \"d\": 5e-324\n}\n"
    );
}

/// A decode that fails partway through must leave an existing `--output`
/// untouched and no temporary file behind: the document is renamed into place
/// only once it is complete.
#[test]
fn failed_decode_keeps_the_previous_output() {
    let workspace = TempWorkspace::empty("atomic-output");
    let mut deep = String::new();
    for depth in 0..1200 {
        deep.push_str(&"  ".repeat(depth));
        deep.push_str("a:\n");
    }
    fs::write(workspace.path().join("input.toon"), deep).expect("write fixture");
    fs::write(workspace.path().join("out.json"), "previous\n").expect("write previous output");

    let run = run_toon_in(
        &[
            "input.toon".to_owned(),
            "-o".to_owned(),
            "out.json".to_owned(),
        ],
        "",
        workspace.path(),
    );

    assert_eq!(run.status.code(), Some(1));
    assert_eq!(
        fs::read_to_string(workspace.path().join("out.json")).expect("output survives"),
        "previous\n"
    );
    let mut names: Vec<String> = fs::read_dir(workspace.path())
        .expect("list workspace")
        .map(|entry| {
            entry
                .expect("entry")
                .file_name()
                .to_string_lossy()
                .into_owned()
        })
        .collect();
    names.sort();
    assert_eq!(names, ["input.toon", "out.json"]);
}

/// A document longer than the reporting window still fails cleanly: the header
/// stays, and only the quoted source line drops away.
#[test]
fn a_failure_past_the_line_window_reports_its_header_alone() {
    let mut document = String::from("rows[200]{id}:\n");
    for id in 0..199 {
        document.push_str(&format!("  {id}\n"));
    }
    document.push_str("  oops: 1\n");

    let output = run_toon_in(&["-d".to_owned()], &document, Path::new("."));
    let stderr = String::from_utf8(output.stderr).expect("stderr is utf-8");

    assert_eq!(output.status.code(), Some(1));
    assert!(
        stderr.starts_with("✖ Failed to decode TOON at line "),
        "{stderr}"
    );
}

/// A document larger than one write batch still reaches stdout whole.
#[test]
fn a_document_past_the_write_batch_is_written_whole() {
    let rows: Vec<String> = (0..8_000).map(|id| format!("  {id},row-{id}")).collect();
    let document = format!("rows[8000]{{id,name}}:\n{}\n", rows.join("\n"));

    let output = run_toon_in(&["-d".to_owned()], &document, Path::new("."));
    let stdout = String::from_utf8(output.stdout).expect("stdout is utf-8");

    assert_eq!(output.status.code(), Some(0));
    assert!(stdout.len() > 64 * 1024, "the case must exceed one batch");
    assert!(
        stdout.ends_with("\"name\": \"row-7999\"\n    }\n  ]\n}\n"),
        "{}",
        &stdout[stdout.len() - 80..]
    );
}

#[test]
fn invalid_indent_fails_before_reading_or_overwriting_files() {
    let workspace = TempWorkspace::empty("invalid-indent");
    let path = workspace.path().join("output.toon");
    fs::write(&path, "previous\n").expect("write previous output");
    for value in ["0", "1.5", "4spaces", "-1"] {
        for flags in [&["-e", "-o", "output.toon"][..], &["-d", "--check"][..]] {
            let mut args: Vec<_> = flags.iter().map(|flag| flag.to_string()).collect();
            args.push(format!("--indent={value}"));
            args.push("missing.json".to_owned());
            let run = run_toon_in(&args, "", workspace.path());
            assert_eq!(run.status.code(), Some(1));
            assert!(run.stdout.is_empty());
            assert_eq!(
                String::from_utf8(run.stderr).unwrap(),
                format!("✖ Invalid indent value: {value}\n")
            );
            assert_eq!(fs::read_to_string(&path).unwrap(), "previous\n");
        }
    }
}

fn case_dirs() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(repo_path("tests/golden/toon-cli"))
        .expect("the shared CLI corpus exists")
        .map(|entry| entry.expect("corpus entry is readable").path())
        .filter(|path| path.is_dir())
        .collect();
    dirs.sort();

    assert!(
        !dirs.is_empty(),
        "the shared CLI corpus should not be empty"
    );
    dirs
}

fn repo_path(relative: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(relative)
}

fn read_case(path: &Path) -> Case {
    let name = path
        .file_name()
        .expect("corpus case has a name")
        .to_string_lossy()
        .into_owned();

    Case {
        args: read_args(&path.join("args.txt")),
        stdin: fs::read_to_string(path.join("stdin.txt")).unwrap_or_default(),
        files: read_directory(&path.join("files")),
        stdout: read_text(&path.join("stdout.txt"), &name, "stdout.txt"),
        stderr: read_text(&path.join("stderr.txt"), &name, "stderr.txt"),
        exit_code: read_text(&path.join("exit.txt"), &name, "exit.txt")
            .trim()
            .parse()
            .expect("exit fixture is an integer"),
        outputs: read_directory(&path.join("output")),
        name,
    }
}

/// One argument per line, so an argument may hold spaces. The trailing newline
/// the file ends with is a terminator, not an empty final argument.
fn read_args(path: &Path) -> Vec<String> {
    let text = fs::read_to_string(path).expect("args fixture exists");
    text.strip_suffix('\n')
        .unwrap_or(&text)
        .split('\n')
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn read_text(path: &Path, case: &str, fixture: &str) -> String {
    fs::read_to_string(path).unwrap_or_else(|error| panic!("{case} needs {fixture}: {error}"))
}

fn read_directory(path: &Path) -> Vec<(String, Vec<u8>)> {
    let Ok(entries) = fs::read_dir(path) else {
        return Vec::new();
    };
    let mut files: Vec<(String, Vec<u8>)> = entries
        .map(|entry| entry.expect("corpus file is readable").path())
        .filter(|path| path.is_file())
        .map(|path| {
            (
                path.file_name()
                    .expect("corpus file has a name")
                    .to_string_lossy()
                    .into_owned(),
                fs::read(&path).expect("corpus file is readable"),
            )
        })
        .collect();
    files.sort();
    files
}

/// A working directory of its own per case, so `--output` writes and relative
/// labels are real without a case reaching into the repository.
struct TempWorkspace {
    path: PathBuf,
}

impl TempWorkspace {
    fn new(case: &Case) -> Self {
        let workspace = Self::empty(&case.name);
        for (name, content) in &case.files {
            fs::write(workspace.path().join(name), content).expect("write case fixture");
        }
        workspace
    }

    fn empty(name: &str) -> Self {
        let path =
            std::env::temp_dir().join(format!("toon-cli-golden-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(&path).expect("create case working directory");
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempWorkspace {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn run_toon(case: &Case, cwd: &Path) -> Output {
    run_toon_in(&case.args, &case.stdin, cwd)
}

fn run_toon_in(args: &[String], stdin: &str, cwd: &Path) -> Output {
    run_toon_bytes(args, stdin.as_bytes(), cwd)
}

fn run_toon_bytes(args: &[String], stdin: &[u8], cwd: &Path) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_toon"))
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn toon");

    // Feeding stdin from its own thread keeps a document larger than a pipe
    // buffer from deadlocking against the stdout this side has not read yet.
    let mut pipe = child.stdin.take().expect("stdin is piped");
    let document = stdin.to_vec();
    let feeder = std::thread::spawn(move || {
        if let Err(error) = pipe.write_all(&document) {
            // A run that fails on argv alone exits before reading stdin; the
            // resulting broken pipe is not a test failure.
            assert_eq!(error.kind(), io::ErrorKind::BrokenPipe, "write stdin");
        }
    });

    let output = child.wait_with_output().expect("wait for toon");
    feeder.join().expect("stdin feeder finished");
    output
}
