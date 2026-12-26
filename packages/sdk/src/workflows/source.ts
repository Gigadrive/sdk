/** Holds the stack line of a call. Reading it is what costs time, so it is read only for new steps. */
export interface CallSite {
  stack?: string;
}

/** V8 has both, which includes Node.js. Bun has them too. */
const StackError = Error as typeof Error & {
  captureStackTrace?: (target: object, above?: (...args: never[]) => unknown) => void;
  stackTraceLimit?: number;
};

/** Notes who called `callee`. Without an answer rather than an error: a step runs the same without it. */
export const captureCallSite = (callee: (...args: never[]) => unknown): CallSite | undefined => {
  const site: CallSite = {};
  let limit: unknown;
  try {
    limit = StackError.stackTraceLimit;
    if (!StackError.captureStackTrace || typeof limit !== 'number') return undefined;
    StackError.stackTraceLimit = 1;
    StackError.captureStackTrace(site, callee);
  } catch {
    // Node.js can be told to freeze its globals.
    return undefined;
  } finally {
    try {
      if (typeof limit === 'number') StackError.stackTraceLimit = limit;
    } catch {
      // Then it could not be changed above either.
    }
  }
  return site;
};

/** Folders that builds write to and packages are installed in: a line in there is of no use to a reader. */
const GENERATED = /(?:^|\/)(?:node_modules|\.next|\.nuxt|\.output|\.svelte-kit|\.vercel|\.turbo|dist|build|out)\//;
const LENGTH_MAX = 512;

/** The first line of a stack that names a place. An application's own `Error.prepareStackTrace` may do anything. */
const placeOf = (site: CallSite | undefined): string | undefined => {
  try {
    const stack: unknown = site?.stack;
    return typeof stack === 'string' ? stack.split('\n').find((text) => /^\s*at /.test(text)) : undefined;
  } catch {
    return undefined;
  }
};

const workingDirectory = (): string => {
  const { process } = globalThis as { process?: { cwd?: () => string } };
  try {
    return process?.cwd?.().replaceAll('\\', '/') ?? '';
  } catch {
    return '';
  }
};

/** The path in a `file:` URL, which is how the stacks of ES modules name a file. Any other place stays as it is. */
const pathOf = (place: string): string => {
  if (!place.startsWith('file://')) return place;
  const path = place.replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/, '').replace(/[?#].*$/, '');
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
};

/**
 * The file and line of a call, such as `src/workflows/order.ts:12`, seen from the working directory.
 * Undefined when the code was bundled and runs without source maps, because its own file is not there then.
 */
export const sourceOf = (site: CallSite | undefined): string | undefined => {
  const [, place, row] =
    /(?:\(|at (?:async )?)([^()]*(?:\([^()]*\)[^()]*)*):(\d+):\d+\)?$/.exec(placeOf(site) ?? '') ?? [];
  if (place === undefined || row === undefined) return undefined;
  const root = workingDirectory();
  let file = pathOf(place)
    .replaceAll('\\', '/')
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
