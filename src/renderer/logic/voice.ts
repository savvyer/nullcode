/** Puts dictated text between what stands before and after it, with a space where words would touch. */
export function placeText(before: string, text: string, after: string): string {
  if (!text) return before + after;
  return before + (/\S$/.test(before) ? ' ' : '') + text + (/^[^\s\p{Pe}\p{Pf}.,:;!?…]/u.test(after) ? ' ' : '') + after;
}

/** Takes whole pieces off the front, up to `maxBytes`, as the bytes of one array. */
export function takePieces(pieces: Float32Array[], maxBytes: number): Uint8Array {
  let count = 0;
  let bytes = 0;
  for (const piece of pieces) {
    if (bytes + piece.byteLength > maxBytes) break;
    bytes += piece.byteLength;
    count++;
  }
  const out = new Uint8Array(bytes);
  let at = 0;
  for (const piece of pieces.splice(0, count)) {
    out.set(new Uint8Array(piece.buffer, piece.byteOffset, piece.byteLength), at);
    at += piece.byteLength;
  }
  return out;
}
