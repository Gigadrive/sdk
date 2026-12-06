/**
 * Command-line arguments as the user typed them, with the global options
 * moved where the parser expects them. Pure, so it is tested without running
 * the CLI.
 */

/** Global options the CLI moves before the first subcommand. */
const GLOBAL_OPTIONS_WITH_VALUE = new Set(['--log-level']);

/** Result of {@link normalizeArgv}. */
export interface NormalizedArgv {
  /** `process.argv` with the rewrites applied, the node and script paths first. */
  readonly argv: string[];
  /** The `--log-level` value, when one was given. */
  readonly logLevel: string | undefined;
}

/**
 * Rewrites `process.argv` so the entry point knows the log level before the
 * command runs:
 *
 * - Global options such as `--log-level debug` move before the subcommand as
 *   `--log-level=debug`, so `gigadrive apps create -o x --log-level debug`
 *   works like `gigadrive --log-level=debug apps create -o x`, and the value
 *   is returned as {@link NormalizedArgv.logLevel}.
 * - `--port=8080` and `-p=8080` stay one argument: the parser reads the value
 *   after `=` itself, also when it starts with a dash (`--env=-X=1`).
 *
 * Nothing after a `--` separator is touched: those are the arguments of a
 * command run in a microVM.
 *
 * @param argv - `process.argv`: node, the script, then the arguments.
 */
export const normalizeArgv = (argv: ReadonlyArray<string>): NormalizedArgv => {
  const [node = 'node', script = 'gigadrive', ...rest] = argv;
  const separator = rest.indexOf('--');
  const options = separator === -1 ? rest : rest.slice(0, separator);
  const passthrough = separator === -1 ? [] : rest.slice(separator);

  const globals: string[] = [];
  const remaining: string[] = [];
  let logLevel: string | undefined;
  for (let index = 0; index < options.length; index += 1) {
    const token = options[index];
    const equals = token.indexOf('=');
    const name = equals === -1 ? token : token.slice(0, equals);
    if (GLOBAL_OPTIONS_WITH_VALUE.has(name) && (equals !== -1 || index + 1 < options.length)) {
      const value = equals === -1 ? options[index + 1] : token.slice(equals + 1);
      // One token, so a value such as "debug" is never read as a subcommand.
      globals.push(`${name}=${value}`);
      if (name === '--log-level') logLevel = value;
      if (equals === -1) index += 1;
      continue;
    }
    remaining.push(token);
  }

  return { argv: [node, script, ...globals, ...remaining, ...passthrough], logLevel };
};

/** Whether a `--log-level` value asks for debug output, which includes stack traces. */
export const isDebugLogLevel = (logLevel: string | undefined) =>
  logLevel === 'debug' || logLevel === 'trace' || logLevel === 'all';
