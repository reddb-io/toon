/**
 * The `toon` CLI argument grammar, hand-rolled so the package stays
 * dependency-free: positional `[input]`, `-o/--output`, `-e/--encode`,
 * `-d/--decode`, `--delimiter`, `--indent`, `--profile`, `--strict`/`--no-strict`,
 * `--stats`, `--check`, `--verbose`, plus the built-in `--help`/`--version`.
 */
import { CliError } from './errors.js';
const ALIASES = new Map([
    ['o', 'output'],
    ['e', 'encode'],
    ['d', 'decode'],
    ['h', 'help'],
    ['v', 'version'],
]);
export const HELP_TEXT = `TOON CLI – Convert between JSON and TOON

USAGE toon [options] [input]

ARGUMENTS

  input                  Input file path (omit or use "-" to read from stdin)

OPTIONS

  -o, --output <file>    Output file path (prints to stdout if omitted)
  -e, --encode           Encode JSON to TOON (auto-detected by default)
  -d, --decode           Decode TOON to JSON (auto-detected by default)
      --delimiter <c>    Delimiter for rows and inline arrays: comma (,), tab (\\t), or pipe (|)
      --indent <number>  Indentation size (default: 2)
      --profile <name>   TOON syntax: canonical or reddb (default: reddb)
      --strict           Strict decode validation (disable with --no-strict)
      --stats            Show token statistics
      --check            Validate the input without writing any output
      --verbose          Print the cause chain and stack trace on failure
  -h, --help             Show this help message
  -v, --version          Show the version
`;
export function parseCliArgs(argv) {
    const parsed = {
        encode: false,
        decode: false,
        delimiter: ',',
        indent: '2',
        profile: 'reddb',
        strict: true,
        stats: false,
        check: false,
        verbose: false,
        help: false,
        version: false,
    };
    const positionals = [];
    const unknown = [];
    let onlyPositionals = false;
    for (let index = 0; index < argv.length; index++) {
        const token = argv[index];
        if (onlyPositionals || token === '-' || !token.startsWith('-')) {
            positionals.push(token);
            continue;
        }
        if (token === '--') {
            onlyPositionals = true;
            continue;
        }
        if (token.startsWith('--')) {
            const equals = token.indexOf('=');
            const flag = equals === -1 ? token.slice(2) : token.slice(2, equals);
            const inline = equals === -1 ? undefined : token.slice(equals + 1);
            const negated = flag.startsWith('no-');
            const name = negated ? flag.slice(3) : flag;
            if (name !== 'output' && !Object.hasOwn(parsed, name)) {
                unknown.push(`--${flag}`);
            }
            else if (typeof parsed[name] === 'boolean') {
                parsed[name] = !negated && inline !== 'false' && inline !== '0';
            }
            else {
                parsed[name] = inline ?? argv[++index] ?? '';
            }
            continue;
        }
        // Short flags can be clustered. A value consumes the rest of the token.
        for (let position = 1; position < token.length; position++) {
            const letter = token[position];
            const name = ALIASES.get(letter);
            if (!name) {
                unknown.push(`-${letter}`);
            }
            else if (name === 'output') {
                const rest = token.slice(position + 1);
                parsed.output = rest ? rest.replace(/^=/, '') : argv[++index] ?? '';
                break;
            }
            else {
                parsed[name] = true;
            }
        }
    }
    if (positionals.length > 0)
        parsed.input = positionals[0];
    for (const surplus of positionals.slice(1))
        unknown.push(JSON.stringify(surplus));
    if (unknown.length > 0) {
        throw new CliError(`Unknown argument(s): ${[...new Set(unknown)].join(', ')} – see --help`);
    }
    return parsed;
}
