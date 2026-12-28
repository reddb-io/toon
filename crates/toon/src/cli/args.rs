//! The `toon` CLI argument grammar, hand-rolled so the crate keeps its single
//! `serde_json` dependency: positional `[input]`, `-o/--output`, `-e/--encode`,
//! `-d/--decode`, `--delimiter`, `--indent`, `--profile`, `--strict`/`--no-strict`,
//! `--stats`, `--check`, `--verbose`, plus the built-in `--help`/`--version`.
//!
//! The TypeScript twin is `packages/toon/src/cli/args.ts`; the shared corpus
//! under `tests/golden/toon-cli/` is the contract between the two ports.

use super::errors::CliError;

/// One parsed invocation. Values stay as text so the run boundary reports the
/// spelling the user typed when it rejects them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedArgs {
    pub input: Option<String>,
    pub output: Option<String>,
    pub encode: bool,
    pub decode: bool,
    pub delimiter: String,
    pub indent: String,
    pub profile: String,
    pub strict: bool,
    pub stats: bool,
    pub check: bool,
    pub verbose: bool,
    pub help: bool,
    pub version: bool,
}

impl Default for ParsedArgs {
    fn default() -> Self {
        Self {
            input: None,
            output: None,
            encode: false,
            decode: false,
            delimiter: ",".to_owned(),
            indent: "2".to_owned(),
            profile: "reddb".to_owned(),
            strict: true,
            stats: false,
            check: false,
            verbose: false,
            help: false,
            version: false,
        }
    }
}

pub const HELP_TEXT: &str = concat!(
    "TOON CLI – Convert between JSON and TOON\n",
    "\n",
    "USAGE toon [options] [input]\n",
    "\n",
    "ARGUMENTS\n",
    "\n",
    "  input                  Input file path (omit or use \"-\" to read from stdin)\n",
    "\n",
    "OPTIONS\n",
    "\n",
    "  -o, --output <file>    Output file path (prints to stdout if omitted)\n",
    "  -e, --encode           Encode JSON to TOON (auto-detected by default)\n",
    "  -d, --decode           Decode TOON to JSON (auto-detected by default)\n",
    "      --delimiter <c>    Delimiter for rows and inline arrays: comma (,), tab (\\t), or pipe (|)\n",
    "      --indent <number>  Indentation size (default: 2)\n",
    "      --profile <name>   TOON syntax: canonical or reddb (default: reddb)\n",
    "      --strict           Strict decode validation (disable with --no-strict)\n",
    "      --stats            Show token statistics\n",
    "      --check            Validate the input without writing any output\n",
    "      --verbose          Print the cause chain and stack trace on failure\n",
    "  -h, --help             Show this help message\n",
    "  -v, --version          Show the version\n",
);

pub fn parse_cli_args(argv: &[String]) -> Result<ParsedArgs, CliError> {
    let mut parsed = ParsedArgs::default();
    let mut positionals = Vec::new();
    let mut unknown = Vec::new();
    let mut args = argv.iter().map(String::as_str);

    while let Some(token) = args.next() {
        if token == "--" {
            positionals.extend(args);
            break;
        }
        if token == "-" || !token.starts_with('-') {
            positionals.push(token);
        } else if let Some(long) = token.strip_prefix("--") {
            let (name, inline) = long
                .split_once('=')
                .map_or((long, None), |(k, v)| (k, Some(v)));
            let key = name.strip_prefix("no-").unwrap_or(name);
            let enabled = name == key && !matches!(inline, Some("false" | "0"));
            let mut value = || {
                inline
                    .or_else(|| args.next())
                    .unwrap_or_default()
                    .to_owned()
            };
            match key {
                "output" => parsed.output = Some(value()),
                "delimiter" => parsed.delimiter = value(),
                "indent" => parsed.indent = value(),
                "profile" => parsed.profile = value(),
                "encode" => parsed.encode = enabled,
                "decode" => parsed.decode = enabled,
                "strict" => parsed.strict = enabled,
                "stats" => parsed.stats = enabled,
                "check" => parsed.check = enabled,
                "verbose" => parsed.verbose = enabled,
                "help" => parsed.help = enabled,
                "version" => parsed.version = enabled,
                _ => unknown.push(format!("--{name}")),
            }
        } else {
            let mut cluster = token[1..].chars();
            while let Some(letter) = cluster.next() {
                match letter {
                    'e' => parsed.encode = true,
                    'd' => parsed.decode = true,
                    'h' => parsed.help = true,
                    'v' => parsed.version = true,
                    'o' => {
                        let rest = cluster.as_str();
                        let path = if rest.is_empty() {
                            args.next().unwrap_or_default()
                        } else {
                            rest.strip_prefix('=').unwrap_or(rest)
                        };
                        parsed.output = Some(path.to_owned());
                        break;
                    }
                    _ => unknown.push(format!("-{letter}")),
                }
            }
        }
    }

    if let Some(first) = positionals.first() {
        parsed.input = Some((*first).to_owned());
    }
    for surplus in positionals.iter().skip(1) {
        unknown.push(quote(surplus));
    }

    if unknown.is_empty() {
        return Ok(parsed);
    }

    let mut seen: Vec<String> = Vec::new();
    for name in unknown {
        if !seen.contains(&name) {
            seen.push(name);
        }
    }
    Err(CliError::new(format!(
        "Unknown argument(s): {} – see --help",
        seen.join(", ")
    )))
}

/// `JSON.stringify(text)`, which is how upstream quotes a surplus positional.
fn quote(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| format!("\"{text}\""))
}
