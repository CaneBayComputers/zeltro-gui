// Small helpers for shell commands and their output.

/** Text with terminal escapes (colours, cursor moves, titles) taken out. */
export function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')     // OSC (titles, links)
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')               // CSI (colours, cursor)
    .replace(/\x1b[@-Z\\-_]/g, '')                         // two-byte escapes
    .replace(/\r(?!\n)/g, '\n');
}

/** One argument, single-quoted for a POSIX shell. */
export function shq(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
