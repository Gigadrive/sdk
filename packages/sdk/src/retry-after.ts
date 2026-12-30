/**
 * The seconds that a `Retry-After` header asks for. It holds either a number of seconds or an HTTP date.
 * Returns `undefined` when there is none or it cannot be read.
 *
 * @internal
 */
export const retryAfterSeconds = (headers: Headers): number | undefined => {
  const value = headers.get('retry-after')?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value);
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : Math.max(0, Math.ceil((time - Date.now()) / 1000));
};
