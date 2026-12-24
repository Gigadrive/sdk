import { EventEmitter } from 'node:events';

/**
 * Wakes readers in the same process that wait for a run to end or for a stream to grow, so they do not
 * have to wait for their next look at the database. A writer in another process is only seen by that look.
 *
 * Kept on `globalThis`, because a bundler can load this module more than once into one process.
 */
const SIGNALS = Symbol.for('@gigadrive/workflow-world//signals');

function emitter(): EventEmitter {
  const holder = globalThis as { [SIGNALS]?: EventEmitter };
  // Every waiting reader is a listener, so many of them are not a leak.
  return (holder[SIGNALS] ??= new EventEmitter().setMaxListeners(0));
}

export const runEnded = (runId: string): string => `run:${runId}`;
export const streamGrew = (name: string): string => `stream:${name}`;

/** Wakes everyone in this process who waits for `event`. */
export function signal(event: string): void {
  emitter().emit(event);
}

/** Waits for `event`, but at most `timeoutMs`, and not past `abort`. */
export function waitForSignal(event: string, timeoutMs: number, abort?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (abort?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      emitter().off(event, done);
      abort?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    emitter().once(event, done);
    abort?.addEventListener('abort', done, { once: true });
  });
}
