/** Slash commands of a message, and the argument placeholders of pi's prompt templates. */

/**
 * The known commands a message names, in order, each once. Only the command that starts the
 * message has arguments, the rest of the text, as in pi: after one in the middle of a sentence
 * nothing tells its arguments from the sentence, which the model reads anyway.
 */
export function mentionedCommands(text: string, known: { has(name: string): boolean }): Array<{ name: string; args: string }> {
  const out = new Map<string, string>();
  const start = text.length - text.trimStart().length;
  for (const m of text.matchAll(/(?<=^|\s)\/(\S+)/g)) {
    const raw = m[1]!;
    const name = known.has(raw) ? raw : raw.replace(/[.,;:!?)"'»”]+$/, '');
    if (!known.has(name) || out.has(name)) continue;
    out.set(name, m.index === start && name === raw ? text.slice(m.index + m[0].length).trim() : '');
  }
  return [...out].map(([name, args]) => ({ name, args }));
}

/** Splits arguments as pi 1.10.0 does (`parseCommandArgs`, not exported): quotes group only at the start of an argument, an unclosed one is text. */
export function splitArgs(args: string): string[] {
  const out: string[] = [];
  for (const m of args.matchAll(/(?<=^|\s)(?:"((?:\\"|[^"])*)"|'((?:\\'|[^'])*)')(\S*)|\S+/g)) {
    const quoted = m[1]?.replaceAll('\\"', '"') ?? m[2]?.replaceAll("\\'", "'");
    out.push(quoted === undefined ? m[0] : quoted + m[3]!);
  }
  return out;
}

/** Fills a template's placeholders as pi 1.10.0 does (`substituteArgs`, not exported): `$1`, `$@`, `$ARGUMENTS`, `${1:-default}`, `${@:2}`, `${@:2:1}`. */
export function fillTemplate(template: string, argsText: string): string {
  const args = splitArgs(argsText);
  const all = args.join(' ');
  return template.replace(/\$\{(\d+|ARGUMENTS|@):-([^}]*)\}|\$\{@:(\d+)(?::(\d+))?\}|\$(ARGUMENTS|@|\d+)/g,
    (_match, target: string | undefined, fallback: string, from: string | undefined, count: string | undefined, simple: string) => {
      if (from) {
        const start = Math.max(0, Number(from) - 1);
        return args.slice(start, count ? start + Number(count) : undefined).join(' ');
      }
      const key = target ?? simple;
      const value = key === '@' || key === 'ARGUMENTS' ? all : args[Number(key) - 1] ?? '';
      return target ? value || fallback : value;
    });
}
