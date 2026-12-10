/**
 * Image headers written from each format's specification, for the header check before the decode
 * (ARCHITECTURE §14.2, "Header dimensions"). Test-only — nothing here ships.
 *
 * Each builder writes only as much of a file as a header needs, plus the few bytes a decoder would
 * find after it, because what is under test is what the *header* says. They are written from the
 * specifications rather than from `src/thumbs/sniff.ts`, so a misread offset shows up as a
 * disagreement between two readings rather than as the same mistake made twice; and the suite also
 * carries the first bytes of real encoder output, which no builder here produced.
 */

import type { Bytes } from '../../src/crypto/codec.js';

type Part = number | string | readonly number[] | Uint8Array;

/** Concatenate numbers (one byte each), ASCII strings, byte arrays. */
export function bytes(...parts: readonly Part[]): Bytes {
  const out: number[] = [];
  for (const part of parts) {
    if (typeof part === 'number') out.push(part & 0xff);
    else if (typeof part === 'string') for (const char of part) out.push(char.charCodeAt(0));
    else out.push(...part);
  }
  return Uint8Array.from(out);
}

export const u16le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff];
export const u16be = (n: number): number[] => [(n >>> 8) & 0xff, n & 0xff];
export const u24le = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
export const u32le = (n: number): number[] => [...u16le(n & 0xffff), ...u16le(Math.floor(n / 65536))];
export const u32be = (n: number): number[] => [...u16be(Math.floor(n / 65536)), ...u16be(n & 0xffff)];
const zeros = (length: number): number[] => new Array<number>(length).fill(0);

/** Base64 → bytes, for the real-encoder prefixes. */
export function unbase64(text: string): Bytes {
  return Uint8Array.from(Buffer.from(text, 'base64'));
}

/* -------------------------------------------------------------------------------------- PNG */

/** Signature and IHDR (W3C PNG §5.2, §11.2.2): width and height are big-endian at 16 and 20. */
export function png(width: number, height: number): Bytes {
  return bytes(0x89, 'PNG\r\n\x1a\n', u32be(13), 'IHDR', u32be(width), u32be(height), 8, 6, 0, 0, 0, zeros(4));
}

/* -------------------------------------------------------------------------------------- GIF */

export interface GifFrame {
  readonly x?: number;
  readonly y?: number;
  readonly width: number;
  readonly height: number;
}

/**
 * GIF89a: the logical screen, an optional global colour table, any extension blocks, then the
 * first image descriptor and a token of image data. `extensions` are whole blocks, introducer
 * included. `frame: null` ends the file at the trailer with no frame at all.
 */
export function gif(
  screenWidth: number,
  screenHeight: number,
  frame: GifFrame | null = { width: screenWidth, height: screenHeight },
  options: { readonly colourTableBits?: number; readonly extensions?: readonly Part[][] } = {},
): Bytes {
  const bits = options.colourTableBits;
  const flags = bits === undefined ? 0 : 0x80 | (bits - 1);
  const table = bits === undefined ? [] : zeros(3 * 2 ** bits);
  const blocks = (options.extensions ?? []).map((block) => bytes(...block));
  const image =
    frame === null
      ? []
      : [0x2c, ...u16le(frame.x ?? 0), ...u16le(frame.y ?? 0), ...u16le(frame.width), ...u16le(frame.height), 0, 2, 1, 0, 0];
  return bytes('GIF89a', u16le(screenWidth), u16le(screenHeight), flags, 0, 0, table, ...blocks, image, 0x3b);
}

/** The three extension blocks real GIFs put before their first frame. */
export const GIF_EXTENSIONS: readonly Part[][] = [
  [0x21, 0xf9, 4, 0, 0, 0, 0, 0], // graphic control
  [0x21, 0xff, 11, 'NETSCAPE2.0', 3, 1, 0, 0, 0], // looping
  [0x21, 0xfe, 5, 'hello', 3, 'abc', 0], // a comment in two sub-blocks
];

/* ------------------------------------------------------------------------------------- JPEG */

/** A marker segment: FF, the marker, a big-endian length that counts itself, and the payload. */
export function segment(marker: number, payload: readonly number[] = []): number[] {
  return [0xff, marker, ...u16be(payload.length + 2), ...payload];
}

/** A frame header (ITU T.81 B.2.2): precision, height, width, then three components. */
export function sof(width: number, height: number, marker = 0xc0): number[] {
  return segment(marker, [8, ...u16be(height), ...u16be(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
}

/** SOI, the given segments, and a start of scan with a token of entropy-coded data. */
export function jpeg(...segments: readonly Part[]): Bytes {
  return bytes(0xff, 0xd8, ...segments, segment(0xda, [1, 1, 0, 0, 0x3f, 0]), 0x12, 0x34, 0xff, 0xd9);
}

/** APP0 JFIF and a quantisation table, as every camera and every encoder writes before the frame. */
export const JFIF = [...segment(0xe0, [...bytes('JFIF\0'), 1, 1, 0, 0, 1, 0, 1, 0, 0]), ...segment(0xdb, zeros(65))];

/* -------------------------------------------------------------------------------------- BMP */

/**
 * A BMP with a BITMAPINFOHEADER (40 bytes, signed width and height — negative height is top-down),
 * run-length compressed, whose pixel data is a single end-of-bitmap: a few dozen bytes that declare
 * as many pixels as the header likes. Chromium 159 decoded a 64-byte one to 10,001² on 2026-12-10.
 */
export function bmp(width: number, height: number): Bytes {
  const signed = (n: number): number[] => u32le(n < 0 ? n + 2 ** 32 : n);
  return bytes('BM', u32le(64), zeros(4), u32le(62), u32le(40), signed(width), signed(height), u16le(1), u16le(8), u32le(1), u32le(2), zeros(8), u32le(2), u32le(0), zeros(8), 0, 1);
}

/** The OS/2 1.x BITMAPCOREHEADER (12 bytes): width and height are unsigned 16-bit. */
export function bmpCore(width: number, height: number): Bytes {
  return bytes('BM', u32le(32), zeros(4), u32le(26), u32le(12), u16le(width), u16le(height), u16le(1), u16le(24), zeros(6));
}

/* ------------------------------------------------------------------------------------- WebP */

/** RIFF, WEBP, one chunk, and whatever whole chunks follow it. */
function riff(chunk: string, payload: readonly number[], following: readonly number[] = []): Bytes {
  const body = bytes('WEBP', chunk, u32le(payload.length), payload, following);
  return bytes('RIFF', u32le(body.length), body);
}

/** Lossy (RFC 9649 §2.5, the VP8 key-frame header): 14-bit width and height, two bits of scale. */
export function webpLossy(width: number, height: number, scale = 0): Bytes {
  return riff('VP8 ', [0x10, 0x50, 0x01, 0x9d, 0x01, 0x2a, ...u16le(width | (scale << 14)), ...u16le(height | (scale << 14)), ...zeros(8)]);
}

/** Lossless (RFC 9649 §3.2): signature 0x2f, then width − 1 and height − 1 in 14 bits each. */
export function webpLossless(width: number, height: number): Bytes {
  const packed = (width - 1) + (height - 1) * 2 ** 14;
  return riff('VP8L', [0x2f, ...u32le(packed), ...zeros(4)]);
}

/**
 * Extended (RFC 9649 §2.7): the canvas, width − 1 and height − 1 in 24 bits each, then the chunks
 * that carry the image.
 */
export function webpExtended(width: number, height: number, following: readonly number[] = []): Bytes {
  return riff('VP8X', [0x10, 0, 0, 0, ...u24le(width - 1), ...u24le(height - 1)], following);
}

/* ---------------------------------------------------------------------------- ISOBMFF (AVIF) */

/** An ISO/IEC 14496-12 box: a big-endian size that counts its own eight-byte header. */
export function box(type: string, ...payload: readonly Part[]): number[] {
  const body = bytes(...payload);
  return [...u32be(body.length + 8), ...bytes(type), ...body];
}

/** The same box with a 64-bit `largesize` (size field 1). */
export function largeBox(type: string, ...payload: readonly Part[]): number[] {
  const body = bytes(...payload);
  return [...u32be(1), ...bytes(type), ...u32be(0), ...u32be(body.length + 16), ...body];
}

/** An image spatial extents property (ISO/IEC 23008-12 §6.5.3): version, flags, width, height. */
export function ispe(width: number, height: number): number[] {
  return box('ispe', zeros(4), u32be(width), u32be(height));
}

/** A `meta` (a full box) whose `iprp` → `ipco` holds the given properties. */
export function itemMeta(properties: readonly (readonly number[])[]): number[] {
  return box('meta', zeros(4), box('hdlr', zeros(8), 'pict', zeros(13)), box('pitm', zeros(6)), box('iprp', box('ipco', ...properties)));
}

/** ftyp, then a `meta` whose `iprp` → `ipco` holds the given properties. */
export function avif(...properties: readonly number[][]): Bytes {
  return bytes(box('ftyp', 'avif', u32be(0), 'mif1', 'avif'), itemMeta(properties), box('mdat', zeros(16)));
}

/**
 * A track header (ISO/IEC 14496-12 §8.3.2): version and flags; creation and modification times,
 * track id, a reserved word and the duration — the times and the duration 32-bit in version 0,
 * 64-bit in version 1; 16 bytes of layer, group and volume; the 36-byte matrix; then width and
 * height in 16.16 fixed point.
 */
export function tkhd(width: number, height: number, version: 0 | 1 = 0): number[] {
  const times = version ? [...zeros(16), ...u32be(1), ...zeros(12)] : [...zeros(8), ...u32be(1), ...zeros(8)];
  const matrix = [...u32be(0x1_0000), ...zeros(12), ...u32be(0x1_0000), ...zeros(12), ...u32be(0x4000_0000)];
  const fixed = (n: number): number[] => u32be(Math.round(n * 0x1_0000));
  return box('tkhd', version, 0, 0, 3, times, zeros(16), matrix, fixed(width), fixed(height));
}

/**
 * An AVIF image sequence laid out as libavif writes one: `ftyp` with the major brand `avis`, the
 * first frame as an item in `meta` with the given property, then a `moov` with one track per header
 * given. Chromium decodes a sequence from its track, at its track header's size (measured
 * 2026-12-10), whatever the item says.
 */
export function avifSequence(item: readonly number[], ...headers: readonly number[][]): Bytes {
  const tracks = headers.map((header) => box('trak', header, box('mdia', box('hdlr', zeros(8), 'pict', zeros(13)))));
  return bytes(
    box('ftyp', 'avis', u32be(0), 'avif', 'avis', 'msf1', 'miaf'),
    itemMeta([item]),
    box('moov', box('mvhd', zeros(100)), ...tracks),
    box('mdat', zeros(16)),
  );
}

/* ---------------------------------------------------------------------------------- JPEG XL */

/** LSB-first bit writer — JPEG XL reads every field least significant bit first (18181-1 §B.2). */
class Bits {
  readonly #bits: number[] = [];

  put(value: number, count: number): this {
    for (let k = 0; k < count; k++) this.#bits.push(Math.floor(value / 2 ** k) % 2);
    return this;
  }

  bytes(): number[] {
    const out = zeros(Math.ceil(this.#bits.length / 8));
    this.#bits.forEach((bit, at) => {
      out[at >> 3] = (out[at >> 3] ?? 0) | (bit << (at & 7));
    });
    return out;
  }
}

/** `U32(1 + u(9), 1 + u(13), 1 + u(18), 1 + u(30))`: a two-bit selector, then the value less one. */
function size32(bits: Bits, value: number): void {
  const widths = [9, 13, 18, 30];
  const selector = widths.findIndex((width) => value - 1 < 2 ** width);
  bits.put(selector, 2).put(value - 1, widths[selector] ?? 30);
}

/**
 * A JPEG XL codestream: signature FF 0A, then the SizeHeader (18181-1 §D.2). `small` sizes are
 * multiples of 8 up to 256, written as (n / 8) − 1 in five bits. A non-zero `ratio` replaces the
 * width with one derived from the height: 1:1, 12:10, 4:3, 3:2, 16:9, 5:4, 2:1.
 */
export function jxl(width: number, height: number, ratio = 0): number[] {
  const fits = (n: number): boolean => n % 8 === 0 && n <= 256;
  const small = fits(height) && (ratio !== 0 || fits(width));
  const bits = new Bits().put(small ? 1 : 0, 1);
  if (small) bits.put(height / 8 - 1, 5);
  else size32(bits, height);
  bits.put(ratio, 3);
  if (ratio === 0) {
    if (small) bits.put(width / 8 - 1, 5);
    else size32(bits, width);
  }
  return [0xff, 0x0a, ...bits.bytes(), ...zeros(4)];
}

/** The ISOBMFF form: the `JXL ` signature box, `ftyp`, then the codestream in `jxlc`. */
export function jxlContainer(...boxes: readonly number[][]): Bytes {
  return bytes(box('JXL ', 0x0d, 0x0a, 0x87, 0x0a), box('ftyp', 'jxl ', u32be(0), 'jxl '), ...boxes);
}

/* -------------------------------------------------------------------------------------- ICO */

/**
 * An ICO whose single directory entry says 16 × 16 (one byte each; 0 would mean 256) around a PNG
 * header of any size. Chromium refuses the mismatch before decoding (measured 2026-12-10).
 */
export function ico(frame: Bytes): Bytes {
  return bytes(u16le(0), u16le(1), u16le(1), 16, 16, 0, 0, u16le(1), u16le(32), u32le(frame.length), u32le(22), frame);
}
