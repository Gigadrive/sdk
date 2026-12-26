/** Holds the stack line of a call. Reading it is what costs time, so it is read only for new steps. */
export interface CallSite {
  stack?: string;
}

/** V8 has both, which includes Node.js. Bun has them too. */
const StackError = Error as typeof Error & {
  captureStackTrace?: (target: object, above?: (...args: never[]) => unknown) => void;
  stackTraceLimit?: number;
};

/** Notes who called `callee`. */
export const captureCallSite = (callee: (...args: never[]) => unknown): CallSite | undefined => {
  if (!StackError.captureStackTrace) return undefined;
  const limit = StackError.stackTraceLimit;
  const site: CallSite = {};
  try {
    StackError.stackTraceLimit = 1;
    StackError.captureStackTrace(site, callee);
  } catch {
    // Node.js can be told to freeze its globals.
    return undefined;
  } finally {
    if (Object.isExtensible(StackError)) StackError.stackTraceLimit = limit;
  }
  return site;
};

/** Folders that builds write to and packages are installed in: a line in there is of no use to a reader. */
const GENERATED = /(?:^|\/)(?:node_modules|\.next|\.nuxt|\.output|\.svelte-kit|\.vercel|\.turbo|dist|build|out)\//;
const LENGTH_MAX = 512;

const workingDirectory = (): string => {
  const { process } = globalThis as { process?: { cwd?: () => string } };
  try {
    return process?.cwd?.().replaceAll('\\', '/') ?? '';
  } catch {
    return '';
  }
};

/**
 * The file and line of a call, such as `src/workflows/order.ts:12`, seen from the working directory.
 * Undefined when the code was bundled and runs without source maps, because its own file is not there then.
 */
export const sourceOf = (site: CallSite | undefined): string | undefined => {
  const line =
    typeof site?.stack === 'string' ? site.stack.split('\n').find((text) => /^\s*at /.test(text)) : undefined;
  const [, place, row] = /(?:\(|at (?:async )?)([^()]*(?:\([^()]*\)[^()]*)*):(\d+):\d+\)?$/.exec(line ?? '') ?? [];
  if (place === undefined || row === undefined) return undefined;
  const root = workingDirectory();
  let file = place
    .replaceAll('\\', '/')
    .replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/, '')
    // Bundlers name the files of a project in their own way: `webpack-internal:///(rsc)/./src/order.ts`.
    .replace(/^(?:webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|turbopack:\/\/\/)/, '')
    .replace(/^\([^()]*\)\//, '')
    .replace(/^\[project\]\//, '');
  if (root !== '' && file.startsWith(`${root}/`)) file = file.slice(root.length + 1);
  file = file.replace(/^\.\//, '').replace(/\?.*$/, '');
  if (file === '' || file.startsWith('node:') || file.startsWith('<') || GENERATED.test(file)) return undefined;
  const source = `${file}:${row}`;
  return source.length <= LENGTH_MAX ? source : undefined;
};
