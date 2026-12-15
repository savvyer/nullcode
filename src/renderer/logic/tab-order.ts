/** Puts `open` in the order of the keys in `known`; tabs not in it go to the end, as given. */
export function inOpeningOrder<T extends { key: string }>(known: readonly string[], open: readonly T[]): T[] {
  const at = (t: T) => {
    const i = known.indexOf(t.key);
    return i < 0 ? known.length : i;
  };
  return [...open].sort((a, b) => at(a) - at(b));
}
