/** What a terminal would show of a command's raw output, as plain text: for the agent (pi-package/extensions/processes.ts) and the panel. */

/** CSI and OSC sequences, and the other two-character escapes. */
const ESCAPES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;
/** Control characters other than tab, newline and carriage return. */
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001a\u001c-\u001f\u007f]/g;

/** Colors and cursor codes go; a line redrawn after `\r` (a progress bar) keeps only its last state. */
export function terminalText(raw: string): string {
  return raw
    .replace(ESCAPES, '')
    .replace(CONTROLS, '')
    .replace(/\r+\n/g, '\n')
    .split('\n')
    .map((line) => line.slice(line.lastIndexOf('\r') + 1))
    .join('\n');
}
