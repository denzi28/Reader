// Night paper turns a page's colours around (dark paper, light ink). That is
// right for text, and for a scanned page of text, but a photo or a coloured
// picture comes out as a negative. So on night paper the pictures on a page
// are found (from the PDF's own drawing commands), each is looked at, and
// those that are photos rather than scanned text are shown in their own
// colours, only a little dimmed, while everything around them goes dark.
import type { PDFPageProxy, PageViewport } from 'pdfjs-dist';

export interface Rect { x: number; y: number; w: number; h: number }

type Matrix = [number, number, number, number, number, number];
const multiply = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

let ops: Record<string, number> | null = null;
async function opCodes() {
  if (!ops) ops = (await import('pdfjs-dist/legacy/build/pdf.mjs')).OPS as unknown as Record<string, number>;
  return ops;
}

/** Where on the drawn page (in its pixels) each picture is. */
async function pictureRects(page: PDFPageProxy, viewport: PageViewport): Promise<Rect[]> {
  const OPS = await opCodes();
  const list = await page.getOperatorList();
  const out: Rect[] = [];
  let ctm: Matrix = [1, 0, 0, 1, 0, 0];
  const stack: Matrix[] = [];
  const place = (m: Matrix) => {
    // A picture fills the unit square of its transform.
    const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([x, y]) => viewport.convertToViewportPoint(m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]));
    const xs = corners.map((c) => c[0]);
    const ys = corners.map((c) => c[1]);
    const x = Math.max(0, Math.min(...xs));
    const y = Math.max(0, Math.min(...ys));
    const w = Math.min(viewport.width, Math.max(...xs)) - x;
    const h = Math.min(viewport.height, Math.max(...ys)) - y;
    if (w > 2 && h > 2) out.push({ x, y, w, h });
  };
  for (let i = 0; i < list.fnArray.length; i++) {
    const fn = list.fnArray[i];
    const args = list.argsArray[i] as unknown[];
    if (fn === OPS.save) stack.push(ctm);
    else if (fn === OPS.restore) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.transform) ctm = multiply(ctm, args as Matrix);
    else if (fn === OPS.paintFormXObjectBegin) {
      stack.push(ctm);
      const m = args?.[0] as Matrix | null | undefined;
      if (Array.isArray(m) && m.length === 6) ctm = multiply(ctm, m);
    } else if (fn === OPS.paintFormXObjectEnd) ctm = stack.pop() ?? ctm;
    else if (fn === OPS.paintImageXObject || fn === OPS.paintInlineImageXObject) place(ctm);
  }
  return out;
}

/**
 * True when a region of the drawn page looks like a photo or a coloured
 * picture; false when it is mostly blank paper with dark marks (a scan of
 * text, a black-and-white drawing), which reads best turned around.
 */
function looksLikePhoto(ctx: CanvasRenderingContext2D, r: Rect) {
  const x = Math.floor(r.x);
  const y = Math.floor(r.y);
  const w = Math.max(1, Math.floor(r.w));
  const h = Math.max(1, Math.floor(r.h));
  const data = ctx.getImageData(x, y, w, h).data;
  const step = Math.max(1, Math.floor(Math.sqrt((w * h) / 4000)));
  let n = 0;
  let paper = 0;
  let colour = 0;
  let middle = 0;
  for (let yy = 0; yy < h; yy += step) {
    for (let xx = 0; xx < w; xx += step) {
      const i = (yy * w + xx) * 4;
      const R = data[i], G = data[i + 1], B = data[i + 2];
      const max = Math.max(R, G, B);
      const min = Math.min(R, G, B);
      const lum = (0.2126 * R + 0.7152 * G + 0.0722 * B) / 255;
      const sat = max ? (max - min) / max : 0;
      n++;
      if (lum > 0.82 && sat < 0.18) paper++;
      if (sat > 0.25 && max > 60) colour++;
      if (lum > 0.2 && lum < 0.75) middle++;
    }
  }
  if (!n) return false;
  // A scan of a page: mostly paper, a little ink, hardly any colour.
  if (paper / n > 0.55 && colour / n < 0.08) return false;
  // Otherwise colour, or lots of mid-tones, means a picture.
  return colour / n > 0.08 || middle / n > 0.3;
}

/** The pictures on a drawn page that should keep their own colours on night paper. */
export async function photosOnPage(page: PDFPageProxy, viewport: PageViewport, drawn: HTMLCanvasElement): Promise<Rect[]> {
  const ctx = drawn.getContext('2d', { willReadFrequently: true });
  if (!ctx) return [];
  const pageArea = drawn.width * drawn.height;
  const rects = (await pictureRects(page, viewport))
    // Tiny ones (icons, bullets) stay with the page.
    .filter((r) => r.w * r.h > pageArea * 0.01);
  return rects.filter((r) => looksLikePhoto(ctx, r)).slice(0, 40);
}

/** How a photo looks on night paper: its own colours, a little dimmed so it doesn't glare. */
export const PHOTO_NIGHT_FILTER = 'brightness(0.84) contrast(0.96)';

// ---- the same night look, done by hand, for browsers that can't filter a canvas ----
type M3 = [number, number, number, number, number, number, number, number, number];
const mul3 = (a: M3, b: M3): M3 => [
  a[0] * b[0] + a[1] * b[3] + a[2] * b[6], a[0] * b[1] + a[1] * b[4] + a[2] * b[7], a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
  a[3] * b[0] + a[4] * b[3] + a[5] * b[6], a[3] * b[1] + a[4] * b[4] + a[5] * b[7], a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
  a[6] * b[0] + a[7] * b[3] + a[8] * b[6], a[6] * b[1] + a[7] * b[4] + a[8] * b[7], a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
];
/** hue-rotate(180deg) sepia(0.28) brightness(0.96), as one matrix (CSS filter definitions). */
const NIGHT_MATRIX: M3 = (() => {
  const hue: M3 = [-0.574, 1.43, 0.144, 0.426, 0.43, 0.144, 0.426, 1.43, -0.856];
  const a = 1 - 0.28;
  const sepia: M3 = [
    0.393 + 0.607 * a, 0.769 - 0.769 * a, 0.189 - 0.189 * a,
    0.349 - 0.349 * a, 0.686 + 0.314 * a, 0.168 - 0.168 * a,
    0.272 - 0.272 * a, 0.534 - 0.534 * a, 0.131 + 0.869 * a,
  ];
  const bright: M3 = [0.96, 0, 0, 0, 0.96, 0, 0, 0, 0.96];
  return mul3(bright, mul3(sepia, hue));
})();

/** Turns a drawn page to night paper in place, leaving the given photos in their own colours (dimmed). */
export function nightByHand(canvas: HTMLCanvasElement, keep: Rect[]) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const W = canvas.width;
  const inside = keep.map((r) => ({ x0: Math.floor(r.x), y0: Math.floor(r.y), x1: Math.ceil(r.x + r.w), y1: Math.ceil(r.y + r.h) }));
  const m = NIGHT_MATRIX;
  const inv = 0.88;
  for (let p = 0, i = 0; i < d.length; p++, i += 4) {
    const x = p % W;
    const y = (p - x) / W;
    let photo = false;
    for (const r of inside) if (x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1) { photo = true; break; }
    if (photo) {
      d[i] *= 0.84; d[i + 1] *= 0.84; d[i + 2] *= 0.84;
      continue;
    }
    // invert(0.88), then the matrix
    const r = (d[i] / 255) * (1 - 2 * inv) + inv;
    const g = (d[i + 1] / 255) * (1 - 2 * inv) + inv;
    const b = (d[i + 2] / 255) * (1 - 2 * inv) + inv;
    d[i] = Math.max(0, Math.min(255, (m[0] * r + m[1] * g + m[2] * b) * 255));
    d[i + 1] = Math.max(0, Math.min(255, (m[3] * r + m[4] * g + m[5] * b) * 255));
    d[i + 2] = Math.max(0, Math.min(255, (m[6] * r + m[7] * g + m[8] * b) * 255));
  }
  ctx.putImageData(img, 0, 0);
}
