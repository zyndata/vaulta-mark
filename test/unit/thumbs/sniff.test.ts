/**
 * The header check before the decode (ARCHITECTURE §14.2, "Header dimensions"), as a hostile-input
 * table.
 *
 * Every row is bytes a page could serve as its preview picture or its icon. `declaredEdge` answers
 * the longest edge the header declares, or 0 when it cannot read one — and 0 means "unknown", not
 * "small": the caller sends an unknown header on to the decoder, as before. So the property that
 * matters most is the one at the bottom: a header the check cannot read in full is never answered
 * with a guess.
 *
 * The builders in `test/helpers/image-headers.ts` write each format from its specification. The
 * first table also carries the opening bytes of real encoder output (libpng, libjpeg, libwebp and
 * libavif, through Pillow 12.2), and Chromium 159 decoded each of those files to the size the check
 * reads (2026-12-10).
 */

import { describe, expect, it } from 'vitest';

import { declaredEdge } from '../../../src/thumbs/sniff.js';
import {
  GIF_EXTENSIONS,
  JFIF,
  avif,
  avifSequence,
  bmp,
  bmpCore,
  box,
  bytes,
  gif,
  ico,
  ispe,
  itemMeta,
  jpeg,
  jxl,
  jxlContainer,
  largeBox,
  png,
  segment,
  sof,
  tkhd,
  u32be,
  unbase64,
  webpExtended,
  webpLossless,
  webpLossy,
} from '../../helpers/image-headers.js';

type Row = readonly [label: string, bytes: Uint8Array, edge: number];

describe('what a header declares', () => {
  const ROWS: readonly Row[] = [
    ['PNG, landscape', png(640, 480), 640],
    ['PNG, portrait', png(300, 700), 700],
    ['GIF, the frame filling the screen', gif(640, 480), 640],
    ['GIF, portrait', gif(300, 700), 700],
    [
      'GIF, behind a colour table and three extension blocks',
      gif(300, 700, { width: 300, height: 700 }, { colourTableBits: 8, extensions: GIF_EXTENSIONS }),
      700,
    ],
    ['JPEG, baseline after JFIF and a table', jpeg(JFIF, sof(640, 480)), 640],
    ['JPEG, progressive', jpeg(JFIF, sof(300, 700, 0xc2)), 700],
    ['JPEG, arithmetic-coded', jpeg(sof(300, 700, 0xc9)), 700],
    [
      'JPEG, after an EXIF segment and a Huffman table',
      jpeg(JFIF, segment(0xe1, [...bytes('Exif\0\0'), ...new Array<number>(40).fill(7)]), segment(0xc4, [0, 1, 2, 3]), sof(300, 700)),
      700,
    ],
    ['BMP, bottom-up', bmp(640, 480), 640],
    ['BMP, top-down (a negative height)', bmp(300, -700), 700],
    ['BMP, the OS/2 core header', bmpCore(300, 700), 700],
    ['WebP, lossy', webpLossy(640, 480), 640],
    ['WebP, lossy, with the scale bits set', webpLossy(300, 700, 3), 700],
    ['WebP, lossless', webpLossless(300, 700), 700],
    ['WebP, extended', webpExtended(640, 480), 640],
    ['AVIF', avif(ispe(300, 700)), 700],
    ['AVIF, every item measured — the largest one counts', avif(ispe(300, 700), ispe(1200, 80)), 1200],
    // A sequence is decoded from its track, at the size its track header gives, and its first frame's
    // item size is not looked at (measured in Chromium 159: the item rewritten to 64², the file still
    // decoded at the track's size; the track rewritten to 64², the file was refused).
    ["AVIF image sequence: its track's size, not its item's", avifSequence(ispe(64, 64), tkhd(300, 700)), 700],
    ['AVIF image sequence, a version 1 track header (64-bit times)', avifSequence(ispe(64, 64), tkhd(640, 480, 1)), 640],
    ['AVIF image sequence, the fraction of a 16.16 size dropped', avifSequence(ispe(1, 1), tkhd(640.75, 480)), 640],
    ['AVIF image sequence, every track measured — the largest one counts', avifSequence(ispe(64, 64), tkhd(300, 700), tkhd(1200, 80)), 1200],
    ['JPEG XL, a small size (multiples of 8)', bytes(jxl(64, 256)), 256],
    ['JPEG XL, explicit sizes', bytes(jxl(1000, 700)), 1000],
    ['JPEG XL, height only, ratio 2:1', bytes(jxl(0, 300, 7)), 600],
    ['JPEG XL, height only, ratio 16:9', bytes(jxl(0, 1080, 5)), 1920],
    ['JPEG XL, height only, ratio 12:10, rounded down', bytes(jxl(0, 333, 2)), 399],
    ['JPEG XL, read by hand: FF 0A FA 7F 01 is 4,096 × 4,096', bytes(0xff, 0x0a, 0xfa, 0x7f, 0x01, 0, 0), 4096],
    ['JPEG XL, in its container', jxlContainer(box('jxlc', jxl(640, 480))), 640],
    ['JPEG XL, in its container, in parts', jxlContainer(box('jxlp', u32be(0), jxl(300, 700)), box('jxlp', u32be(0x80000001), [1, 2, 3])), 700],

    // The first bytes of real files, cut where the size has been read.
    ['libpng, 300 × 700', unbase64('iVBORw0KGgoAAAANSUhEUgAAASwAAAK8'), 700],
    [
      'libjpeg, 300 × 700',
      unbase64(
        '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAK8ASwDASIAAhEBAxEB',
      ),
      700,
    ],
    ['libwebp, lossy', unbase64('UklGRi5oAABXRUJQVlA4ICJoAAAQUAGdASosAbwC'), 700],
    ['libwebp, lossless', unbase64('UklGRq4AAABXRUJQVlA4TKEAAAAvK8GuAA=='), 700],
    ['libwebp, with alpha', unbase64('UklGRjZqAABXRUJQVlA4WAoAAAAQAAAAKwEAuwIA'), 700],
    ['libwebp, animated', unbase64('UklGRqoWAQBXRUJQVlA4WAoAAAASAAAAKwEAuwIA'), 700],
    ['Pillow BMP', unbase64('Qk0mnQkAAAAAADYAAAAoAAAALAEAALwCAAA='), 700],
    [
      'libavif, everything before the image data',
      unbase64(
        'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAO2gAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAABLAAAArwAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAQwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoME',
      ),
      700,
    ],
    [
      'libavif image sequence, 300 × 700, everything before the image data, its item rewritten to 64²',
      unbase64(
        'AAAALGZ0eXBhdmlzAAAAAGF2aWZhdmlzbXNmMWlzbzhtaWYxbWlhZk1BMUIAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAPlAAAAYAAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEAAGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAQAAAAEAAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBAQwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAACxm1vb3YAAAB4bXZoZAEAAAAAAAAA50B8nwAAAADnQHyfAAAD6P//////////AAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAJGdHJhawAAAGh0a2hkAQAAAQAAAADnQHyfAAAAAOdAfJ8AAAABAAAAAP//////////AAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAEsAAACvAAAAAAALGVkdHMAAAAkZWxzdAEAAAEAAAABAAAAAAAAAMgAAAAAAAAAAAABAAAAAAGqbWRpYQAAACxtZGhkAQAAAAAAAADnQHyfAAAAAOdAfJ8AAAPoAAAAAAAAAMhVxAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAABVW1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAARVzdGJsAAAAlXN0c2QAAAAAAAAAAQAAAIVhdjAxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAASwCvABIAAAASAAAAAAAAAABCkFPTSBDb2RpbmcAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAADGF2MUOBAQwAAAAAE2NvbHJuY2x4AAEADQAGgAAAABBjY3N0AAAAAHwAAAAAAAAYc3R0cwAAAAAAAAABAAAAAgAAAGQAAAAcc3RzYwAAAAAAAAABAAAAAQAAAAIAAAABAAAAHHN0c3oAAAAAAAAAAAAAAAIAAABgAAAAPAAAABRzdGNvAAAAAAAAAAEAAAPlAAAAFHN0c3MAAAAAAAAAAQAAAAE=',
      ),
      700,
    ],
  ];

  it.each(ROWS)('%s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });
});

/** Headers declaring a bomb over a body of a few bytes. Also the truncation table's subjects. */
const BOMBS: readonly Row[] = [
  ['a PNG declaring 20,000² with no image data', png(20_000, 20_000), 20_000],
  // Chromium 159 decoded this 95-byte shape to 20,000² in half a second (2026-12-10).
  ['a GIF screen of 20,000² around a 10 × 10 frame', gif(20_000, 20_000, { width: 10, height: 10 }), 20_000],
  // Chrome grows a GIF's bitmap to its first frame (measured: screen 10², frame at 30,20 → 40 × 30).
  ['a GIF frame placed far outside a 10 × 10 screen', gif(10, 10, { x: 30_000, y: 0, width: 10, height: 10 }), 30_010],
  ['a GIF frame wider than its screen', gif(10, 10, { width: 12_000, height: 10 }, { extensions: GIF_EXTENSIONS }), 12_000],
  ['a 64-byte run-length BMP declaring 10,001²', bmp(10_001, 10_001), 10_001],
  ['a JPEG frame header of 10,001 after its tables', jpeg(JFIF, sof(10_001, 300)), 10_001],
  ['a WebP canvas of 20,000² around a 16-pixel lossless frame', webpExtended(20_000, 20_000, [...webpLossless(16, 16).slice(12)]), 20_000],
  ['an AVIF item declaring 20,000²', avif(ispe(20_000, 20_000)), 20_000],
  // Chromium 159 decoded a 2 KB libavif still of 12,000², its `meta` rewritten into a 64-bit box, in
  // 0.4 s (2026-12-10). Nothing in a 5 MB file needs a 64-bit size; a page can still write one.
  ['an AVIF item declaring 20,000² in a `meta` with a 64-bit size', bytes(box('ftyp', 'avif', u32be(0)), largeBox('meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(20_000, 1))))), 20_000],
  ['a JPEG XL codestream declaring 20,000²', bytes(jxl(20_000, 20_000)), 20_000],
  ['a JPEG XL container declaring 20,000²', jxlContainer(box('jxlc', jxl(20_000, 20_000))), 20_000],
];

/**
 * An AVIF image sequence whose first frame's item says 64² and whose track says 20,000². Kept out of
 * {@link BOMBS} because a cut inside its `moov` answers the item's 64 — see the truncation table.
 * Chromium 159 decoded a 4 KB libavif sequence of this shape, item rewritten to 64², to 12,000² in
 * 0.5 s (2026-12-10).
 */
const SEQUENCE_BOMB = avifSequence(ispe(64, 64), tkhd(20_000, 20_000));

/** The same with its `moov` in a 64-bit box — which Chromium 159 decoded too (2026-12-10). */
const LARGE_SEQUENCE_BOMB = bytes(box('ftyp', 'avis', u32be(0), 'avis'), itemMeta([ispe(64, 64)]), largeBox('moov', box('trak', tkhd(20_000, 20_000))));

describe('a header that declares more than its body could hold', () => {
  it.each(BOMBS)('%s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });

  it('an AVIF image sequence whose track declares 20,000² behind an item of 64²', () => {
    expect(declaredEdge(SEQUENCE_BOMB)).toBe(20_000);
  });

  it('the same, its `moov` in a box with a 64-bit size', () => {
    expect(declaredEdge(LARGE_SEQUENCE_BOMB)).toBe(20_000);
  });
});

describe('a zero size', () => {
  // Not refused here: a decoder refuses it, at no cost, and the reason stays "undecodable".
  it.each<Row>([
    ['PNG, 0 × 0', png(0, 0), 0],
    ['PNG, either axis is read', png(0, 20_000), 20_000],
    // Measured: Chrome decoded a 0 × 0 screen around a 10 × 10 frame to 10 × 10.
    ['GIF, a 0 × 0 screen around a 10 × 10 frame', gif(0, 0, { width: 10, height: 10 }), 10],
    ['JPEG, a height of 0 (to be defined later by DNL)', jpeg(sof(300, 0)), 300],
    ['BMP, 0 × 0', bmp(0, 0), 0],
    ['WebP, lossy 0 × 0', webpLossy(0, 0), 0],
    ['AVIF, 0 × 0', avif(ispe(0, 0)), 0],
    ['AVIF image sequence, a 0 × 0 item and track', avifSequence(ispe(0, 0), tkhd(0, 0)), 0],
  ])('%s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });
});

describe('the largest sizes each format can state', () => {
  it.each<Row>([
    ['PNG, 2³² − 1', png(0xffff_ffff, 1), 0xffff_ffff],
    ['BMP, the most negative height there is', bmp(1, -(2 ** 31)), 2 ** 31],
    ['GIF, 65,535 placed at 65,535', gif(1, 1, { x: 65_535, y: 0, width: 65_535, height: 1 }), 131_070],
    ['JPEG, 65,535', jpeg(sof(65_535, 65_535)), 65_535],
    ['WebP, lossy: 14 bits', webpLossy(16_383, 16_383), 16_383],
    ['WebP, lossless: 14 bits plus one', webpLossless(16_384, 16_384), 16_384],
    ['WebP, extended: 24 bits plus one', webpExtended(2 ** 24, 2 ** 24), 2 ** 24],
    ['AVIF, 2³² − 1', avif(ispe(0xffff_ffff, 0xffff_ffff)), 0xffff_ffff],
    ['AVIF image sequence, a track of 65,535 and all of its fraction', avifSequence(ispe(1, 1), tkhd(0xffff + 0xffff / 0x1_0000, 1)), 0xffff],
    ['JPEG XL, 30 bits plus one', bytes(jxl(1, 2 ** 30)), 2 ** 30],
    ['JPEG XL, that height at 2:1', bytes(jxl(0, 2 ** 30, 7)), 2 ** 31],
    ['ISOBMFF, a last box that runs to the end of the file', bytes(box('ftyp', 'avif', u32be(0)), [0, 0, 0, 0], 'meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(1, 20_000)))), 20_000],
  ])('%s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });
});

describe('look-alikes and polyglots', () => {
  it('reads a GIF as a GIF, whatever is appended after its trailer — Chrome goes by the first bytes', () => {
    const polyglot = bytes(gif(10, 10), png(20_000, 20_000));
    expect(declaredEdge(polyglot)).toBe(10);
  });

  it('steps over a JPEG segment by its length, so a frame header inside one is never read', () => {
    // An EXIF thumbnail is a whole JPEG inside APP1, frame header and all, and a planted PNG bomb is
    // just bytes. libjpeg skips the segment by its length; so does the check.
    const inner = [...jpeg(sof(20_000, 20_000))];
    const planted = [...png(20_000, 20_000)];
    const input = jpeg(JFIF, segment(0xe1, [...bytes('Exif\0\0'), ...inner, ...planted]), sof(640, 480));
    expect(declaredEdge(input)).toBe(640);
  });

  it.each<Row>([
    // libjpeg skips stray bytes before a marker with a warning, not an error, and decodes on. A check
    // that gave up there would hand the bomb behind them to the decoder unread.
    ['junk bytes between two segments', jpeg(JFIF, [1, 2, 3, 0x7f], sof(20_000, 20_000)), 20_000],
    ['fill bytes before a marker', jpeg(JFIF, [0xff, 0xff, 0xff], sof(20_000, 20_000)), 20_000],
    ['a stuffed zero (FF 00), which is not a marker', jpeg([0xff, 0x00], sof(20_000, 20_000)), 20_000],
    ['restart and TEM markers, which carry no length', jpeg([0xff, 0xd0, 0xff, 0xd7, 0xff, 0x01], sof(20_000, 20_000)), 20_000],
    // libjpeg reads a length under 2 in an APPn segment as "nothing more to skip".
    ['an APP segment whose length is 0', jpeg([0xff, 0xe0, 0, 0], sof(20_000, 20_000)), 20_000],
    ['an APP segment whose length is 1', jpeg([0xff, 0xe0, 0, 1], sof(20_000, 20_000)), 20_000],
  ])('finds the JPEG frame header past %s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });

  it.each([
    ['DHT (C4)', 0xc4],
    ['JPG (C8)', 0xc8],
    ['DAC (CC)', 0xcc],
  ])('does not mistake %s for a frame header', (_label, marker) => {
    const input = jpeg(segment(marker, [0x4e, 0x20, 0x4e, 0x20, 0x4e, 0x20, 0x4e, 0x20]), sof(640, 480));
    expect(declaredEdge(input)).toBe(640);
  });

  it('answers 0 for a JPEG with no frame header at all', () => {
    expect(declaredEdge(jpeg(JFIF))).toBe(0);
  });

  it('answers 0 for a JPEG whose body never has another marker, however long', () => {
    const input = new Uint8Array(5 * 1024 * 1024);
    input.set([0xff, 0xd8]);
    expect(declaredEdge(input)).toBe(0);
  });

  it('answers 0 for a RIFF file that is not WebP', () => {
    expect(declaredEdge(bytes('RIFF', [0, 0, 1, 0], 'AVI LIST', new Array<number>(32).fill(0x40)))).toBe(0);
  });

  it('answers 0 for a WebP with a chunk it does not know', () => {
    expect(declaredEdge(bytes('RIFF', [30, 0, 0, 0], 'WEBPVP9 ', new Array<number>(30).fill(0xff)))).toBe(0);
  });

  it('answers 0 for an ICO, which goes to the decoder', () => {
    // Chromium refuses an ICO whose frame disagrees with its directory entry, and an entry cannot
    // say more than 256 — measured with a PNG frame and a BMP frame on 2026-12-10.
    expect(declaredEdge(ico(png(20_000, 20_000)))).toBe(0);
  });

  it('keeps what it read before an ISOBMFF box that claims more than the file holds', () => {
    const input = bytes(box('ftyp', 'avif', u32be(0)), box('meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(300, 700)))), u32be(0x7fff_ffff), 'mdat', [1, 2, 3]);
    expect(declaredEdge(input)).toBe(700);
  });

  it('stops at an ISOBMFF box shorter than its own header', () => {
    const input = bytes(box('ftyp', 'avif', u32be(0)), u32be(4), 'meta', box('iprp', box('ipco', ispe(20_000, 20_000))));
    expect(declaredEdge(input)).toBe(0);
  });

  it.each<Row>([
    // No real image under 5 MB needs a 64-bit size, but the decoder reads one, so a page can use one.
    ['a box with a 64-bit size before `meta`', bytes(box('ftyp', 'avif', u32be(0)), largeBox('free', [1, 2, 3]), box('meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(20_000, 1))))), 20_000],
    ['a JPEG XL codestream box with a 64-bit size', jxlContainer(largeBox('jxlc', jxl(20_000, 20_000))), 20_000],
    ['a JPEG XL part with a 64-bit size', jxlContainer(largeBox('jxlp', u32be(0), jxl(20_000, 20_000))), 20_000],
    // A size of 2³² or more is more than any file under 5 MB holds: the walk ends, as for any other.
    ['a 64-bit size past the file, after `meta`', bytes(box('ftyp', 'avif', u32be(0)), box('meta', [0, 0, 0, 0], ispe(300, 700)), u32be(1), 'mdat', u32be(1), u32be(0), [1, 2, 3]), 700],
    ['a 64-bit size shorter than its own header', bytes(box('ftyp', 'avif', u32be(0)), u32be(1), 'meta', u32be(0), u32be(12), ispe(20_000, 1)), 0],
    // Read anyway, the missing half of the size would throw and answer "unknown" for the whole file.
    ['a 64-bit size cut off by the end of the file, after `meta`', bytes(box('ftyp', 'avif', u32be(0)), box('meta', [0, 0, 0, 0], ispe(20_000, 1)), u32be(1), 'mdat', [0, 0, 0]), 20_000],
  ])('ISOBMFF: %s', (_label, input, edge) => {
    expect(declaredEdge(input)).toBe(edge);
  });

  it('finds every item size in `meta` however deeply its boxes nest them', () => {
    const nested = box('meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(300, 700), box('free', ispe(1, 20_000)))));
    expect(declaredEdge(bytes(box('ftyp', 'avif', u32be(0)), nested))).toBe(20_000);
  });

  it('reads no size from outside `meta`, where the image data could spell one by chance', () => {
    const input = bytes(box('ftyp', 'avif', u32be(0)), box('meta', [0, 0, 0, 0], box('iprp', box('ipco', ispe(300, 700)))), box('mdat', ispe(20_000, 20_000)));
    expect(declaredEdge(input)).toBe(700);
  });

  it('finds every track size in `moov` however deeply its boxes nest them', () => {
    const moov = box('moov', box('trak', tkhd(300, 700), box('mdia', box('free', tkhd(20_000, 1)))));
    expect(declaredEdge(bytes(box('ftyp', 'avis', u32be(0)), moov))).toBe(20_000);
  });

  it('reads no track size from outside `moov`, where the image data could spell one by chance', () => {
    const input = bytes(box('ftyp', 'avis', u32be(0)), box('moov', box('trak', tkhd(300, 700))), box('mdat', tkhd(20_000, 20_000)));
    expect(declaredEdge(input)).toBe(700);
  });

  it.each([
    ['version 0', 0],
    ['version 1', 1],
  ])('reads no size from a %s track header cut short by the end of `moov`', (_label, version) => {
    // The type spelled near the end of the last box: its size would lie past the end of the file.
    // Read anyway, that would throw and answer "unknown" for the whole file, real track and all.
    const stray = box('free', 'tkhd', version, 0, 0, 0, new Array<number>(70).fill(0x7f));
    const input = bytes(box('ftyp', 'avis', u32be(0)), box('moov', box('trak', tkhd(20_000, 300)), stray));
    expect(declaredEdge(input)).toBe(20_000);
  });

  it('walks a file in no format it knows without refusing it', () => {
    // A first "box size" that is nonsense, or boxes with nothing in them.
    expect(declaredEdge(bytes([0, 0, 0, 16], 'free', [1, 2, 3, 4, 5, 6, 7, 8], [0, 0, 0, 8], 'skip'))).toBe(0);
    expect(declaredEdge(bytes('MZ', new Array<number>(64).fill(0x90)))).toBe(0);
  });

  it('answers 0 for a JPEG XL part too short to hold the size, rather than read the next box', () => {
    const input = jxlContainer(box('jxlp', u32be(0), [0xff, 0x0a]), box('jxlp', u32be(0x80000001), jxl(20_000, 20_000).slice(2)));
    expect(declaredEdge(input)).toBe(0);
  });

  it.each([
    ['nothing at all', bytes()],
    ['three bytes', bytes(0x89, 'PN')],
    ['an SVG', bytes('<svg xmlns="http://www.w3.org/2000/svg" width="20000" height="20000"/>')],
    ['an HTML error page', bytes('<!doctype html><title>404</title>')],
  ])('answers 0 for %s', (_label, input) => {
    expect(declaredEdge(input)).toBe(0);
  });

  it('reads the bytes it was given, not the buffer around them', () => {
    const buffer = new Uint8Array(200);
    buffer.set(png(20_000, 20_000), 0);
    buffer.set(png(640, 480), 100);
    expect(declaredEdge(buffer.subarray(100, 124))).toBe(640);
  });
});

describe('a truncated header is unknown, never a guess', () => {
  it.each(BOMBS)('every cut of %s answers 0 or the whole answer', (_label, input, edge) => {
    for (let length = 0; length < input.length; length++) {
      expect([0, edge]).toContain(declaredEdge(input.subarray(0, length)));
    }
  });

  it.each([
    // The first is followed by a 24-byte `mdat`; the second ends with its `moov`.
    ['', SEQUENCE_BOMB, SEQUENCE_BOMB.length - 24],
    [', its `moov` in a 64-bit box', LARGE_SEQUENCE_BOMB, LARGE_SEQUENCE_BOMB.length],
  ])('every cut of an AVIF sequence%s answers 0, the whole answer, or its item while `moov` is cut', (_label, input, moovEnd) => {
    // The walk keeps what it read before a box that claims more than the file holds, because an AVIF
    // still is cut short in its `mdat`. A sequence cut inside its `moov` therefore answers its item's
    // 64 — and Chromium 159 refused a libavif sequence cut there, as it refused one cut in its `mdat`.
    for (let length = 0; length < input.length; length++) {
      const edge = declaredEdge(input.subarray(0, length));
      expect(edge === 0 || edge === 20_000 || (edge === 64 && length < moovEnd)).toBe(true);
    }
  });

  it.each<readonly [string, Uint8Array, number]>([
    ['PNG', png(20_000, 20_000), 24],
    ['GIF', gif(20_000, 20_000, { width: 10, height: 10 }), 22],
    ['BMP', bmp(10_001, 10_001), 26],
    ['WebP, lossy', webpLossy(16_000, 16_000), 30],
    ['WebP, lossless', webpLossless(16_000, 16_000), 25],
    ['WebP, extended', webpExtended(20_000, 20_000), 30],
    ['JPEG XL', bytes(jxl(20_000, 20_000)), 8],
  ])('%s: the size is read only once its last byte is there', (_label, input, need) => {
    expect(declaredEdge(input.subarray(0, need - 1))).toBe(0);
    expect(declaredEdge(input.subarray(0, need))).toBeGreaterThan(10_000);
  });
});

describe('never throws, whatever follows a signature', () => {
  /** A small seeded generator, so a failure here can be replayed. */
  function random(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
      return state / 2 ** 31;
    };
  }

  const SIGNATURES: readonly Uint8Array[] = [
    bytes(0x89, 'PNG'),
    bytes('GIF89a'),
    bytes(0xff, 0xd8),
    bytes('BM'),
    bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '),
    bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8L'),
    bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8X'),
    bytes(0xff, 0x0a),
    bytes([0, 0, 0, 24], 'ftyp'),
    bytes([0, 0, 0, 12], 'JXL '),
    bytes([0, 0, 0, 120], 'moov', [0, 0, 0, 112], 'trak', [0, 0, 0, 104], 'tkhd'),
    bytes([0, 0, 0, 1], 'meta', [0, 0, 0, 0]),
  ];

  it.each(SIGNATURES.map((signature, index) => [index, signature] as const))(
    'signature %i, followed by noise',
    (index, signature) => {
      const next = random(index + 1);
      for (let round = 0; round < 400; round++) {
        const noise = Array.from({ length: Math.floor(next() * 120) }, () => Math.floor(next() * 256));
        const edge = declaredEdge(bytes(signature, noise));
        expect(Number.isFinite(edge) && edge >= 0).toBe(true);
      }
    },
  );

  it('a JPEG XL codestream box nested in itself as deep as 5 MB allows', () => {
    // Each level is read by calling the check again; the stack runs out long before the bytes do,
    // and that is answered 0 like any other header that cannot be read.
    const depth = (5 * 1024 * 1024) / 8;
    const input = new Uint8Array(depth * 8);
    const view = new DataView(input.buffer);
    for (let level = 0; level < depth; level++) {
      view.setUint32(level * 8, input.length - level * 8);
      view.setUint32(level * 8 + 4, 0x6a786c63); // 'jxlc'
    }
    expect(declaredEdge(input)).toBe(0);
  });

  it('real headers with bytes flipped', () => {
    const next = random(99);
    for (const input of [...BOMBS.map(([, bomb]) => bomb), SEQUENCE_BOMB, LARGE_SEQUENCE_BOMB]) {
      for (let round = 0; round < 200; round++) {
        const copy = Uint8Array.from(input);
        copy[Math.floor(next() * copy.length)] = Math.floor(next() * 256);
        const edge = declaredEdge(copy);
        expect(Number.isFinite(edge) && edge >= 0).toBe(true);
      }
    }
  });
});
