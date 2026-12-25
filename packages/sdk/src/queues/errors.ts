import { GigadriveError } from '../errors';
import { durationToSeconds, type QueueDuration } from './encoding';

/**
 * Each entry point of the package contains its own copy of the classes below, so an error
 * imported from `@gigadrive/sdk/workflows` is no `instanceof` the class in `@gigadrive/sdk`.
 * These marks are the same in every copy, and a class that extends one of them inherits its mark.
 */
const RETRY_LATER = Symbol.for('gigadrive.errors.retry-later');
const NON_RETRYABLE = Symbol.for('gigadrive.errors.non-retryable');

/** Not enumerable, so that it does not show up where the error is printed. */
const mark = (error: Error, kind: symbol) => Object.defineProperty(error, kind, { value: true });
const isMarked = (error: unknown, kind: symbol): error is Error => error instanceof Error && kind in error;

/**
 * Throw from a queue handler to have the message delivered again later
 * without spending one of its attempts. Use it for "not yet" outcomes, such
 * as waiting on a dependency or backing off a rate-limited API.
 *
 * @example
 * ```ts
 * export const POST = emails.handler(async (email) => {
 *   if (await provider.isThrottled()) throw new RetryLaterError('30s');
 *   await provider.send(email);
 * });
 * ```
 */
export class RetryLaterError extends GigadriveError {
  /** Seconds until the next delivery. */
  readonly delaySeconds: number;

  constructor(delay: QueueDuration, message = 'Message deferred') {
    super(message);
    mark(this, RETRY_LATER);
    this.name = 'RetryLaterError';
    this.delaySeconds = durationToSeconds(delay);
  }
}

/**
 * Throw from a queue handler when retrying cannot help, such as a payload
 * that fails validation. The message moves to the dead-letter list straight
 * away (or is dropped when the queue keeps no dead letters), with this
 * error's message recorded as the reason.
 */
export class NonRetryableError extends GigadriveError {
  constructor(message: string) {
    super(message);
    mark(this, NON_RETRYABLE);
    this.name = 'NonRetryableError';
  }
}

/** @internal Whether an error is a {@link NonRetryableError} of any copy of the SDK. */
export const isNonRetryable = (error: unknown): error is Error => isMarked(error, NON_RETRYABLE);

/** @internal The delay a {@link RetryLaterError} of any copy of the SDK asks for, or null for any other error. */
export const retryLaterSeconds = (error: unknown): number | null =>
  isMarked(error, RETRY_LATER) ? (error as RetryLaterError).delaySeconds : null;
