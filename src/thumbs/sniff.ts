/**
 * The size an image's header declares, read before anything decodes it (ARCHITECTURE §14.2,
 * "Header dimensions").
 *
 * `MAX_DIMENSION` was only ever checked on a decoded bitmap, which is after the cost it exists to
 * avoid: `createImageBitmap` had already allocated whatever a 48 KB PNG asked for — 1.55 GB for
 * 20,000² — by the time the answer was no. Every format read here states its size in its first
 * bytes, so the refusal can come first.
 *
 * **What it guarantees.** For PNG, GIF, JPEG, WebP, BMP, AVIF and JPEG XL, {@link declaredEdge}
 * answers the longest edge the header declares, recognising the format by its bytes and never by
 * the declared content type — the decoder ignores that type too (§10.1). Measured 2026-12-10 in
 * Chromium 159, on real encoder output in each format but JPEG XL: the size read here is the size
 * Chrome decoded.
 *
 * **What it does not.** It answers 0, meaning "unknown", for anything it cannot read in full — an
 * unrecognised format (ICO among them, which Chrome bounds by its own directory), a truncated header
 * — and the caller sends unknown on to the decoder exactly as before. It never reads a compressed
 * stream, so a size stated only *inside* one (an AVIF's AV1 stream, a JPEG XL frame) is not seen;
 * the check on the decoded bitmap stays the authoritative one.
 *
 * Every read goes through a `DataView`, whose `RangeError` past the end is the "cannot read it"
 * answer: a truncated header is answered 0, never with a guess, and no loop can run off the end.
 * It is one function rather than one per format, and terse in places, because the worker is built
 * without whitespace minification and every function and every `getUint16(at, true)` is paid for
 * against its ceiling (`scripts/check-budgets.mjs`).
 */

const { max, abs } = Math;

/** The longest edge an image's header declares, or 0 when it cannot be read (see above). */
export function declaredEdge(bytes: Uint8Array): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u8 = (at: number): number => view.getUint8(at);
  const le16 = (at: number): number => view.getUint16(at, true);
  const be16 = (at: number): number => view.getUint16(at);
  const be32 = (at: number): number => view.getUint32(at);
  try {
    const magic = be32(0);

    // PNG: IHDR is always the first chunk, so its width and height are at 16 and 20.
    if (magic === 0x89504e47) return max(be32(16), be32(20));

    // GIF, any version — a loose match costs nothing, as a version Chrome refuses never decodes.
    // Chrome sizes the bitmap to the larger of the logical screen and the first frame's far corner
    // (measured: a 10 × 10 screen with its frame at 30, 20 decodes to 40 × 30), so the frame is read
    // too: past the global colour table and each extension block (introducer, label, sub-blocks to
    // one of length zero) to the first image descriptor. With no descriptor nothing will decode.
    if (magic >>> 8 === 0x474946) {
      let at = 13 + (u8(10) & 0x80 && 3 << ((u8(10) & 7) + 1));
      while (u8(at) === 0x21) for (at += 2; u8(at++); ) at += u8(at - 1);
      return max(le16(6), le16(8), u8(at) === 0x2c ? max(le16(at + 1) + le16(at + 5), le16(at + 3) + le16(at + 7)) : 0);
    }

    // JPEG: walk the segments to the first frame header the way libjpeg does, tolerance included.
    // Between segments libjpeg skips any byte that is not FF with a warning, not an error, and
    // decodes on — a walk that gave up at a stray byte would hand the frame beyond it over unread.
    if (magic >>> 16 === 0xffd8) {
      for (let at = 2; ; ) {
        // To the last FF of the next run of them, past anything that is not FF on the way.
        while (u8(at) !== 0xff || u8(at + 1) === 0xff) at++;
        const marker = u8(++at);
        at++;
        // SOF0–SOF15 less DHT (C4), JPG (C8) and DAC (CC), the multiples of 4 that share the range.
        // Then length, precision, height and width.
        if (marker >> 4 === 0xc && (marker % 4 || marker === 0xc0)) return max(be16(at + 3), be16(at + 5));
        // RSTn, SOI, EOI, TEM and a stuffed FF 00 carry no length; one under 2 skips only itself.
        if (marker > 1 && (marker < 0xd0 || marker > 0xd9)) at += max(be16(at), 2);
      }
    }

    // BMP: the 12-byte OS/2 header has unsigned 16-bit sizes, every later header signed 32-bit ones
    // where a negative height is top-down. A run-length BMP of 64 bytes declares what it likes.
    if (magic >>> 16 === 0x424d) {
      return u8(14) === 12
        ? max(le16(18), le16(20))
        : max(abs(view.getInt32(18, true)), abs(view.getInt32(22, true)));
    }

    // WebP (RFC 9649), by its first chunk. `VP8 `: 14-bit sizes after the start code, the top two
    // bits an upscaling hint. `VP8L`: width and height less one, 14 bits each, after a signature
    // byte. `VP8X`: the canvas, 24 bits each less one — what Chrome allocates; a frame inside that
    // disagrees with it is refused (measured).
    if (magic === 0x52494646 && be32(8) === 0x57454250) {
      const chunk = be32(12);
      const packed = view.getUint32(21, true);
      return chunk === 0x56503820
        ? max(le16(26) & 0x3fff, le16(28) & 0x3fff)
        : chunk === 0x5650384c
          ? max(packed & 0x3fff, (packed >>> 14) & 0x3fff) + 1
          : chunk === 0x56503858
            ? max(le16(24) + u8(26) * 65536, le16(27) + u8(29) * 65536) + 1
            : 0;
    }

    // A JPEG XL codestream: the SizeHeader right after FF 0A (18181-1 §D.2), packed least
    // significant bit first. A "small" size is a multiple of 8 up to 256 in five bits; otherwise a
    // two-bit selector picks 9, 13, 18 or 30 bits, packed into one constant a byte each. A non-zero
    // ratio derives the width from the height — 1:1, 12:10, 4:3, 3:2, 16:9, 5:4, 2:1, written over a
    // common denominator of 180 — and every one of them makes the width the longer edge.
    if (magic >>> 16 === 0xff0a) {
      let at = 16;
      // Bit k of the field, then the rest: left to right, so `at` advances in reading order.
      const bits = (count: number, k = 0): number =>
        k < count ? ((u8(at >> 3) >> (at++ & 7)) & 1) * 2 ** k + bits(count, k + 1) : 0;
      const size = (small: number): number =>
        small ? bits(5) * 8 + 8 : bits((0x1e120d09 >> (8 * bits(2))) & 0xff) + 1;
      const small = bits(1);
      const height = size(small);
      const ratio = bits(3);
      // At most 2³¹, so `>>> 0` is the floor.
      return ratio
        ? (height * ([180, 216, 240, 270, 320, 225, 360][ratio - 1] ?? 0)) / 180 >>> 0
        : max(height, size(small));
    }

    // Anything else is walked as ISOBMFF boxes, top level only: AVIF opens with `ftyp`, the JPEG XL
    // container with its `JXL ` box. AVIF: every `ispe` property — one per item — and every track
    // header, `tkhd`, inside `meta` or `moov`, the largest counts. Chrome decodes an image sequence
    // from its track at the track header's size and ignores the item's (measured), so both are read.
    // Each is found by its type wherever its box nests it, so no arrangement of boxes hides one.
    // JPEG XL: the first codestream box, `jxlc` or `jxlp` (whose piece follows a part index), read
    // as a codestream bounded by its box. A box that claims more than the file holds ends the walk
    // and keeps what was read — a truncated `mdat` is how an AVIF is cut short, and it comes after
    // `meta`. A file in no box format at all stops at a first "size" that is nonsense, or finds
    // nothing; a stray match anywhere can only refuse, never let through.
    let longest = 0;
    for (let at = 0; at + 8 <= bytes.length; ) {
      const type = be32(at + 4);
      // Size 0 is "to the end of the file"; 1 is a 64-bit size after the type, which no file under
      // 5 MB needs and a page can write anyway — the decoder reads it, so the walk does. A 64-bit
      // size cut off by the end of the file claims more than the file holds, rather than throwing.
      const small = be32(at);
      const body = at + (small === 1 ? 16 : 8);
      const next =
        small === 1
          ? body > bytes.length
            ? body
            : at + be32(at + 8) * 2 ** 32 + be32(at + 12)
          : small
            ? at + small
            : bytes.length;
      if (next > bytes.length || next < body) break;
      if (type === 0x6d657461 || type === 0x6d6f6f76) {
        for (let i = body; i + 16 <= next; i++) {
          // `ispe`: the type, four bytes of version and flags, then width and height.
          if (be32(i) === 0x69737065) longest = max(longest, be32(i + 8), be32(i + 12));
          // `tkhd`: the type, version and flags, times 32-bit in version 0 and 64-bit in version 1,
          // layering and the matrix, then width and height in 16.16 — read only inside the box, as
          // a size past the end of the file would throw and answer "unknown" for the whole file.
          const size = i + (u8(i + 4) ? 92 : 80);
          if (be32(i) === 0x746b6864 && size + 8 <= next) longest = max(longest, be32(size) >>> 16, be32(size + 4) >>> 16);
        }
      }
      if (type === 0x6a786c63 || type === 0x6a786c70) {
        return declaredEdge(bytes.subarray(body + (type === 0x6a786c70 ? 4 : 0), next));
      }
      at = next;
    }
    return longest;
  } catch {
    return 0;
  }
}
