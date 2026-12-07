/**
 * Makes text from the API safe to print: log lines and queue messages are
 * written by applications, and a raw escape sequence in them would drive the
 * reader's terminal. Control characters other than tab and newline are shown
 * as `\xNN`. `--json` output is already escaped by `JSON.stringify`.
 */
export const printable = (text: string): string =>
  // eslint-disable-next-line no-control-regex
  text.replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,
    (char) => `\\x${char.charCodeAt(0).toString(16).padStart(2, '0')}`
  );
