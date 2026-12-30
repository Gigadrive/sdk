/**
 * The seconds that a `Retry-After` header asks for. It holds either a number of seconds or an HTTP date, which counts
 * from the `Date` of the answer, because the clock here can be wrong.
 * Returns `undefined` when there is none or it cannot be read.
 *
 * @internal
 */
export const retryAfterSeconds = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const time = Date.parse(value);
  if (Number.isNaN(time)) return undefined;
  const sentAt = Date.parse(headers.get('date') ?? '');
  return Math.max(0, Math.ceil((time - (Number.isNaN(sentAt) ? Date.now() : sentAt)) / 1000));
};
