// The fallback link-preview picture, used when the hosted browser that normally draws it is
// unavailable. Same content (question, chance, meter) in a blocky pixel font. No image library:
// the picture is a grid of palette colours, written out as a PNG by hand.

const W = 1200, H = 630;
const WHITE = 0, INK = 1, RED = 2, LINE = 3, MUTED = 4;
const PALETTE = [[255, 255, 255], [10, 10, 10], [196, 18, 48], [228, 228, 228], [92, 92, 92]];

// A 5x7 pixel font, drawn large. Capitals, digits and common punctuation only.
const FONT: Record<string, string[]> = {};
const GLYPHS = `
A .###. #...# #...# ##### #...# #...# #...#
B ####. #...# #...# ####. #...# #...# ####.
C .###. #...# #.... #.... #.... #...# .###.
D ####. #...# #...# #...# #...# #...# ####.
E ##### #.... #.... ####. #.... #.... #####
F ##### #.... #.... ####. #.... #.... #....
G .###. #...# #.... #.### #...# #...# .###.
H #...# #...# #...# ##### #...# #...# #...#
I .###. ..#.. ..#.. ..#.. ..#.. ..#.. .###.
J ..### ...#. ...#. ...#. ...#. #..#. .##..
K #...# #..#. #.#.. ##... #.#.. #..#. #...#
L #.... #.... #.... #.... #.... #.... #####
M #...# ##.## #.#.# #.#.# #...# #...# #...#
N #...# ##..# #.#.# #..## #...# #...# #...#
O .###. #...# #...# #...# #...# #...# .###.
P ####. #...# #...# ####. #.... #.... #....
Q .###. #...# #...# #...# #.#.# #..#. .##.#
R ####. #...# #...# ####. #.#.. #..#. #...#
S .#### #.... #.... .###. ....# ....# ####.
T ##### ..#.. ..#.. ..#.. ..#.. ..#.. ..#..
U #...# #...# #...# #...# #...# #...# .###.
V #...# #...# #...# #...# #...# .#.#. ..#..
W #...# #...# #...# #.#.# #.#.# ##.## #...#
X #...# #...# .#.#. ..#.. .#.#. #...# #...#
Y #...# #...# .#.#. ..#.. ..#.. ..#.. ..#..
Z ##### ....# ...#. ..#.. .#... #.... #####
0 .###. #...# #..## #.#.# ##..# #...# .###.
1 ..#.. .##.. ..#.. ..#.. ..#.. ..#.. .###.
2 .###. #...# ....# ...#. ..#.. .#... #####
3 ####. ....# ....# .###. ....# ....# ####.
4 ...#. ..##. .#.#. #..#. ##### ...#. ...#.
5 ##### #.... ####. ....# ....# #...# .###.
6 .###. #.... #.... ####. #...# #...# .###.
7 ##### ....# ...#. ..#.. .#... .#... .#...
8 .###. #...# #...# .###. #...# #...# .###.
9 .###. #...# #...# .#### ....# ....# .###.
% ##..# ##..# ...#. ..#.. .#... #..## #..##
? .###. #...# ....# ...#. ..#.. ..... ..#..
. ..... ..... ..... ..... ..... .##.. .##..
, ..... ..... ..... ..... .##.. ..#.. .#...
! ..#.. ..#.. ..#.. ..#.. ..#.. ..... ..#..
- ..... ..... ..... ##### ..... ..... .....
: ..... .##.. .##.. ..... .##.. .##.. .....
' ..#.. ..#.. ..... ..... ..... ..... .....
/ ....# ....# ...#. ..#.. .#... #.... #....
+ ..... ..#.. ..#.. ##### ..#.. ..#.. .....
= ..... ..... ##### ..... ##### ..... .....
< ...#. ..#.. .#... #.... .#... ..#.. ...#.
> .#... ..#.. ...#. ....# ...#. ..#.. .#...
& .##.. #..#. #.#.. .#... #.#.# #..#. .##.#
( ...#. ..#.. .#... .#... .#... ..#.. ...#.
) .#... ..#.. ...#. ...#. ...#. ..#.. .#...
`;
for (const row of GLYPHS.trim().split("\n")) {
  const [ch, ...lines] = row.split(" ");
  if (ch) FONT[ch] = lines;
}

function rect(px: Uint8Array, x: number, y: number, w: number, h: number, colour: number): void {
  const x1 = Math.min(W, x + w), y1 = Math.min(H, y + h);
  for (let j = Math.max(0, y); j < y1; j++) px.fill(colour, j * W + Math.max(0, x), j * W + x1);
}

function disc(px: Uint8Array, cx: number, cy: number, r: number, colour: number): void {
  for (let j = -r; j <= r; j++) {
    const half = Math.round(Math.sqrt(r * r - j * j));
    rect(px, cx - half, cy + j, half * 2, 1, colour);
  }
}

// Each character is 5 font pixels wide plus 1 of spacing; `size` is how big a font pixel is drawn.
const textWidth = (text: string, size: number): number => text.length * 6 * size - size;

function text(px: Uint8Array, str: string, x: number, y: number, size: number, colour: number): void {
  for (const ch of str) {
    const glyph = FONT[ch];
    if (glyph) {
      for (let r = 0; r < 7; r++) for (let c = 0; c < 5; c++) {
        if (glyph[r]?.[c] === "#") rect(px, x + c * size, y + r * size, size, size, colour);
      }
    }
    x += 6 * size;
  }
}

// Splits a question into at most `maxLines` lines of `perLine` characters, ending with "..." if cut.
function wrap(str: string, perLine: number, maxLines: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of str.split(" ")) {
    if (line && (line + " " + word).length > perLine) { lines.push(line); line = ""; }
    line = line ? line + " " + word : word;
    while (line.length > perLine) { lines.push(line.slice(0, perLine)); line = line.slice(perLine); }
  }
  if (line) lines.push(line);
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = (lines[maxLines - 1] ?? "").slice(0, perLine - 3).trimEnd() + "...";
  }
  return lines;
}

// ---- PNG encoding ----

const CRC = new Uint32Array(256).map((_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n >>> 0;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length), view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = CRC[(crc ^ out[i]!) & 255]! ^ (crc >>> 8);
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
}

async function png(px: Uint8Array): Promise<Blob> {
  const raw = new Uint8Array((W + 1) * H); // each row: a zero "no filter" byte, then one palette index per pixel
  for (let y = 0; y < H; y++) raw.set(px.subarray(y * W, (y + 1) * W), y * (W + 1) + 1);
  const packed = new Uint8Array(await new Response(
    new Blob([raw]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const header = new Uint8Array(13), view = new DataView(header.buffer);
  view.setUint32(0, W); view.setUint32(4, H);
  header[8] = 8; header[9] = 3; // 8 bits per pixel, palette colour
  return new Blob([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header), chunk("PLTE", new Uint8Array(PALETTE.flat())), chunk("IDAT", packed), chunk("IEND", new Uint8Array(0)),
  ]);
}

/** What a preview picture shows. With no question it is the site's own card. */
export interface Card {
  question?: string;
  /** Chance of YES, 0 to 1. */
  p?: number;
  /** Set once the market is resolved. */
  outcome?: "yes" | "no" | null;
  /** For example "Closes Jan 1, 2027". */
  when?: string;
  /** Replaces the large figure, and the words beside it (for a question with several answers). */
  big?: string;
  label?: string;
}

export async function cardPng(card: Card): Promise<Blob> {
  const px = new Uint8Array(W * H); // all WHITE
  const M = 80;
  disc(px, M + 14, M + 17, 14, RED);
  text(px, "CAULDET", M + 44, M, 5, INK);

  if (card.question == null) {
    text(px, "CMU", M, 230, 22, INK);
    text(px, "PREDICTION MARKET", M, 430, 10, INK);
    rect(px, M, 560, W - 2 * M, 10, RED);
    return png(px);
  }

  // Only what the font can draw; a question written mostly in another script is left off the picture.
  const upper = card.question.toUpperCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, " ").trim();
  const drawable = [...upper].filter(ch => ch === " " || FONT[ch]).join("").replace(/\s+/g, " ").trim();
  if (drawable.length >= upper.length * 0.7) {
    wrap(drawable, 28, 3).forEach((line, i) => text(px, line, M, 160 + i * 62, 6, INK));
  }

  const p = card.p ?? 0.5;
  const big = card.big ? card.big : card.outcome ? card.outcome.toUpperCase()
    : p < 0.01 ? "<1%" : p > 0.99 ? ">99%" : Math.round(p * 100) + "%";
  text(px, big, M, 366, 24, card.outcome ? INK : RED);
  text(px, card.label != null ? card.label.toUpperCase() : card.outcome ? "RESOLVED" : "CHANCE OF YES", M + textWidth(big, 24) + 44, 499, 5, MUTED);
  if (card.when) { // the deadline, right-aligned above the meter
    const when = card.when.toUpperCase();
    text(px, when, W - M - textWidth(when, 4), 506, 4, INK);
  }

  const full = W - 2 * M, share = card.outcome ? (card.outcome === "yes" ? 1 : 0) : p;
  rect(px, M, 572, full, 10, LINE);
  rect(px, M, 572, Math.round(full * share), 10, RED);
  return png(px);
}
