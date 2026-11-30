// Text that comes back from a container (logs, exec, shells) before an agent reads it: ANSI escape
// sequences (CSI, OSC, single-char escapes) and control characters removed, CR-LF / lone CR made
// newlines, backspaces applied. Tabs and newlines are kept. An agent never receives terminal
// control codes (a crafted output cannot redraw what it shows, or hide text in it).

// eslint-disable-next-line no-control-regex
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
// eslint-disable-next-line no-control-regex
const CSI = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g;
// eslint-disable-next-line no-control-regex
const ESC = /\u001b[@-Z\\-_]|\u001b[()*+][0-9A-Za-z]|\u001b./g;
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;

export function cleanTerminalText(s: string): string {
  let t = s.replace(OSC, '').replace(CSI, '').replace(ESC, '');
  t = t.replace(/\r\n/g, '\n').replace(/\r(?!\n)/g, '\n');
  // Apply backspaces (a char followed by \b is erased).
  // eslint-disable-next-line no-control-regex
  while (/[^\n\u0008]\u0008/.test(t)) t = t.replace(/[^\n\u0008]\u0008/g, '');
  return t.replace(CTRL, '');
}
