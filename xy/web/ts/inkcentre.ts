// inkcentre.ts: shifts a chip's text so that it looks centred. A browser
// centres the text's box, and a glyph's ink is rarely centred in its box: a 1
// leans on its stem, and the font's line metrics put capitals low or high
// depending on the browser. Each text is drawn once on a canvas to find its
// ink, cached per font and text.

export interface Ink { mass: number; left: number; right: number; top: number; bottom: number }

// inkOf reads an alpha mask: the ink's centre of mass across, and its bounds.
export function inkOf(alpha: ArrayLike<number>, w: number, h: number): Ink | null {
  let total = 0, moment = 0, top = -1, bottom = -1, left = w, right = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x];
      if (!a) continue;
      total += a;
      moment += a * (x + 0.5);
      if (top < 0) top = y;
      bottom = y + 1;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
    }
  }
  return total ? { mass: moment / total, left, right, top, bottom } : null;
}

// middleOf is where the eye puts the middle of the ink across. A word is
// centred by its bounds. A lone glyph is centred halfway between its bounds
// and its centre of mass, which pulls a 1 towards its stem.
export function middleOf(ink: Ink, glyphs: number): number {
  const bounds = (ink.left + ink.right) / 2;
  return glyphs > 1 ? bounds : (bounds + ink.mass) / 2;
}

// Drawn this many times larger than on screen, so the ink is found to a
// fraction of a pixel.
const SCALE = 4;
const ALPHA = 4;
// Placed is the ink of a text: its middle across from where the text starts,
// and its top and bottom from the baseline, negative upwards.
interface Placed { x: number; top: number; bottom: number }
const inks = new Map<string, Placed | null>();
let canvas: HTMLCanvasElement | null = null;

// drawnInk is the ink of text set in font.
function drawnInk(text: string, font: string, spacing: number): Placed | null {
  canvas ??= document.createElement("canvas");
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.font = font;
  const chars = [...text];
  const widths = chars.map((c) => ctx.measureText(c).width);
  const em = parseFloat(font.split(" ")[1]) || 0;
  const pad = 2 * em;
  const w = Math.ceil((widths.reduce((s, x) => s + x + spacing, 0) + 2 * pad) * SCALE);
  const h = Math.ceil(4 * em * SCALE);
  canvas.width = w;
  canvas.height = h;
  ctx.font = font;
  ctx.scale(SCALE, SCALE);
  ctx.textBaseline = "alphabetic";
  let x = pad;
  chars.forEach((c, i) => { ctx.fillText(c, x, pad); x += widths[i] + spacing; });
  const data = ctx.getImageData(0, 0, w, h).data;
  const alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * ALPHA + ALPHA - 1];
  const ink = inkOf(alpha, w, h);
  return ink && { x: middleOf(ink, chars.length) / SCALE - pad, top: ink.top / SCALE - pad, bottom: ink.bottom / SCALE - pad };
}

// centreInk moves the text (a chip's only child, a span) of every `selector`
// element under root so that its ink sits in the middle of the chip, through
// --ink-dx / --ink-dy. Where the text and its baseline sit is read off the
// layout, with the baseline snapped to a device pixel as the text is drawn;
// only the ink comes from the canvas. Every rect is read before anything is
// written, so the layout is worked out once. Until the font has loaded nothing
// is measured, and the chips are centred once it arrives.
export function centreInk(root: ParentNode, selector: string): void {
  const dpr = window.devicePixelRatio || 1;
  const snap = (v: number): number => Math.round(v * dpr) / dpr;
  const styles = new Map<string, { font: string; spacing: number; baseline: number }>();
  const moves: Array<[HTMLElement, number, number]> = [];
  for (const chip of root.querySelectorAll<HTMLElement>(selector)) {
    const span = chip.firstElementChild as HTMLElement | null;
    if (!span) continue;
    let st = styles.get(chip.className);
    if (!st) {
      const cs = getComputedStyle(chip);
      const probe = document.createElement("i");
      probe.style.cssText = "display:inline-block;width:0;height:0;vertical-align:baseline";
      chip.append(probe);
      const baseline = probe.getBoundingClientRect().top - chip.getBoundingClientRect().top;
      probe.remove();
      st = { font: `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`, spacing: parseFloat(cs.letterSpacing) || 0, baseline };
      styles.set(chip.className, st);
    }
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
    const baseline = snap(box.top + st.baseline);
    moves.push([chip, span.getBoundingClientRect().width / 2 - ink.x, box.top + box.height / 2 - baseline - (ink.top + ink.bottom) / 2]);
  }
  for (const [chip, dx, dy] of moves) {
    chip.style.setProperty("--ink-dx", `${snap(dx)}px`);
    chip.style.setProperty("--ink-dy", `${snap(dy)}px`);
  }
}
