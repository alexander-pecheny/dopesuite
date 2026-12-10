// inkcentre.ts: shifts a chip's text so that it looks centred. A browser
// centres the text's box, and a glyph's ink is rarely centred in its box: a 1
// leans on its stem, and the font's line metrics put capitals low or high
// depending on the browser. Each text is drawn once on a canvas to find its
// ink, cached per font and text.

export interface Ink { columns: number; left: number; right: number; top: number; bottom: number }

// inkOf reads an alpha mask: the ink's bounds, and the middle of its columns,
// each weighted by how tall the ink in it runs. A 1's stem runs the full
// height and its flag does not, so that middle sits on the stem; a K's arms
// reach the top and the bottom as its stem does, so it stays in the middle.
export function inkOf(alpha: ArrayLike<number>, w: number, h: number): Ink | null {
  let weight = 0, moment = 0, top = h, bottom = 0, left = w, right = 0;
  for (let x = 0; x < w; x++) {
    let first = -1, last = -1;
    for (let y = 0; y < h; y++) {
      if (!alpha[y * w + x]) continue;
      if (first < 0) first = y;
      last = y + 1;
    }
    if (first < 0) continue;
    weight += last - first;
    moment += (last - first) * (x + 0.5);
    left = Math.min(left, x);
    right = x + 1;
    top = Math.min(top, first);
    bottom = Math.max(bottom, last);
  }
  return weight ? { columns: moment / weight, left, right, top, bottom } : null;
}

// middleOf is where the eye puts the middle of the ink across. A word is
// centred by its bounds; a lone glyph halfway between its bounds and the
// middle of its columns.
export function middleOf(ink: Ink, glyphs: number): number {
  const bounds = (ink.left + ink.right) / 2;
  return glyphs > 1 ? bounds : (bounds + ink.columns) / 2;
}

// Drawn this many times larger than on screen, so the ink is found to a
// fraction of a pixel.
const SCALE = 4;
const ALPHA = 4;
// The canvas leaves this many ems around the text, so no ink is cut off.
const PAD_EM = 2;
// Placed is the ink of a text: its middle across from where the text starts,
// and its top and bottom from the baseline, negative upwards.
interface Placed { x: number; top: number; bottom: number }
const inks = new Map<string, Placed | null>();
let canvas: HTMLCanvasElement | null = null;

function alphaOf(ctx: CanvasRenderingContext2D, w: number, h: number): Uint8ClampedArray {
  const data = ctx.getImageData(0, 0, w, h).data;
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * ALPHA + ALPHA - 1];
  return alpha;
}

// drawnInk is the ink of text set in font.
function drawnInk(text: string, font: string, spacing: number): Placed | null {
  canvas ??= document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.font = font;
  const chars = [...text];
  const widths = chars.map((c) => ctx.measureText(c).width);
  const pad = PAD_EM * (parseFloat(ctx.font.split(" ")[1]) || 0);
  const w = Math.ceil((widths.reduce((s, x) => s + x + spacing, 0) + 2 * pad) * SCALE);
  const h = Math.ceil(2 * pad * SCALE);
  canvas.width = w;
  canvas.height = h;
  ctx.font = font;
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = "alphabetic";
  let x = pad;
  chars.forEach((c, i) => { ctx.fillText(c, x, pad); x += widths[i] + spacing; });
  const ink = inkOf(alphaOf(ctx, w, h), w, h);
  return ink && { x: middleOf(ink, chars.length) / SCALE - pad, top: ink.top / SCALE - pad, bottom: ink.bottom / SCALE - pad };
}

interface ChipStyle { font: string; spacing: number; baseline: number }

// chipStyle is what a chip's text is set in, and how far below the chip's top
// its baseline runs, read with a probe sitting on the baseline.
function chipStyle(chip: HTMLElement): ChipStyle {
  const cs = getComputedStyle(chip);
  const probe = document.createElement("i");
  probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
  chip.append(probe);
  const baseline = probe.getBoundingClientRect().top - chip.getBoundingClientRect().top;
  probe.remove();
  return { font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`, spacing: parseFloat(cs.letterSpacing) || 0, baseline };
}

// centreInk moves the text (a chip's only child, a span) of every `selector`
// element under root so that its ink sits in the middle of the chip, through
// --ink-dx / --ink-dy. Where the text and its baseline sit is read off the
// layout; only the ink comes from the canvas. Every rect is read before
// anything is written, so the layout is worked out once. Until the font has
// loaded nothing is measured, and the chips are centred once it arrives.
export function centreInk(root: ParentNode, selector: string): void {
  const dpr = window.devicePixelRatio || 1;
  const snap = (v: number): string => `${Math.round(v * dpr) / dpr}px`;
  const styles = new Map<string, ChipStyle>();
  const moves: Array<[HTMLElement, number, number]> = [];
  for (const chip of root.querySelectorAll<HTMLElement>(selector)) {
    const span = chip.firstElementChild as HTMLElement | null;
    if (!span) continue;
    const st = styles.get(chip.className) ?? chipStyle(chip);
    styles.set(chip.className, st);
    if (!document.fonts.check(st.font)) {
      void document.fonts.load(st.font).then(() => centreInk(root, selector));
      return;
    }
    const text = span.textContent || "";
    const key = `${st.font}|${st.spacing}|${text}`;
    if (!inks.has(key)) inks.set(key, drawnInk(text, st.font, st.spacing));
    const ink = inks.get(key);
    if (!ink) continue;
    const box = chip.getBoundingClientRect();
    // A tail below the baseline (the Cyrillic shcha, de) is not where the eye puts a letter's
    // middle: the capitals are centred, and the tail hangs out of them.
    const bottom = Math.min(ink.bottom, 0);
    moves.push([chip, span.getBoundingClientRect().width / 2 - ink.x, box.height / 2 - st.baseline - (ink.top + bottom) / 2]);
  }
  for (const [chip, dx, dy] of moves) {
    chip.style.setProperty("--ink-dx", snap(dx));
    chip.style.setProperty("--ink-dy", snap(dy));
  }
}
