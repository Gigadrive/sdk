/**
 * Makes text from the API safe to print: log lines and queue messages are
 * written by applications, and a raw escape sequence in them would drive the
 * reader's terminal. Control characters other than tab and newline are shown
 * as `\xNN`. JSON goes through {@link printableJson} instead, which keeps it valid.
 */
export const printable = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
  );

/**
 * Formats a value as the JSON a command prints. `JSON.stringify` escapes the control characters
 * below U+0020 but not U+007F to U+009F, and U+009B alone starts an escape sequence in a terminal.
 */
export const printableJson = (value: unknown): string =>
  JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
