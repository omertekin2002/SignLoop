const PIECE = 256 * 1024;

/** Verified bytes as a response's body. Vercel takes at most 4.5 MB in one piece, and any size as a
 * stream. */
export function inPieces(data: Buffer): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream(
    {
      pull(controller) {
        if (at >= data.length) return controller.close();
        controller.enqueue(new Uint8Array(data.subarray(at, at + PIECE)));
        at += PIECE;
      },
    },
    { highWaterMark: 1 },
  );
}
