const CLOSE: Record<string, string> = { '{': '}', '[': ']' };
const closers = (stack: string[]) => stack.map((c) => CLOSE[c]).reverse().join('');

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The value a JSON text that is still streaming has so far: an open string is closed where it
 * stops, and a member or element that cannot stand yet (`"key":`, `tru`, a half key) is dropped.
 * Undefined when nothing parses yet.
 */
export function parsePartialJson(text: string): unknown {
  const stack: string[] = [];
  let inString = false;
  let escape = -1;
  let cut = -1;
  let cutStack: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (escape >= 0) {
        if (text[escape + 1] !== 'u' || i === escape + 5) escape = -1;
      } else if (c === '\\') escape = i;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' || c === '[') {
      stack.push(c);
      cut = i + 1;
      cutStack = stack.slice();
    } else if (c === '}' || c === ']') stack.pop();
    else if (c === ',') {
      cut = i;
      cutStack = stack.slice();
    }
  }
  // A half escape (`\`, `\u12`) is not valid inside the string that gets closed.
  const head = inString ? `${escape >= 0 ? text.slice(0, escape) : text}"` : text;
  const whole = tryParse(head + closers(stack));
  if (whole !== undefined) return whole;
  return cut >= 0 ? tryParse(text.slice(0, cut) + closers(cutStack)) : undefined;
}
