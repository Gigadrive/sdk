import { WorkflowWorldError } from '@workflow/errors';

/** 32 characters, so the low five bits of a random byte pick each one equally often. */
const ALPHABET = '0123456789abcdefghijklmnopqrstuv';

/**
 * Refuses ids that no World accepts: empty ones, and ones with a character
 * that would be unsafe in a path or a cursor. The same rule as the Local World,
 * so an id is valid on both or on neither.
 *
 * @param kind - What the id names, for the error message
 * @param value - The id a caller passed in
 * @throws {WorkflowWorldError} When the id is not valid
 */
export function assertSafeEntityId(kind: string, value: string): void {
  if (value.length > 0 && !/[./\\\0]/.test(value)) return;
  const shown = value.length > 48 ? `${value.slice(0, 48)}…` : value;
  throw new WorkflowWorldError(
    `Unsafe ${kind} ${JSON.stringify(shown)}: it must not be empty or contain ".", "/", "\\" or null bytes`,
    { status: 400 }
  );
}

/**
 * A short random id with no meaning outside the rows it is written to. Only
 * lowercase letters and digits, so it can be used in a SQLite `GLOB` pattern.
 */
export function randomId(length = 12): string {
  let id = '';
  for (const byte of crypto.getRandomValues(new Uint8Array(length))) id += ALPHABET[byte & 31];
  return id;
}
