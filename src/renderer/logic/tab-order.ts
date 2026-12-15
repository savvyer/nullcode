/** Puts `open` in the order of the keys in `known`; tabs not in it go to the end, as given. */
export function inOpeningOrder<T extends { key: string }>(known: readonly string[], open: readonly T[]): T[] {
  const byKey = new Map(open.map((t) => [t.key, t]));
  const kept = known.flatMap((k) => byKey.get(k) ?? []);
  const before = new Set(known);
  return [...kept, ...open.filter((t) => !before.has(t.key))];
}
