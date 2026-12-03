/**
 * Extracts a 4-colour palette from album art for the mesh gradient. The image is
 * downsampled to 48x48, pixels are bucketed by hue/lightness and weighted by saturation,
 * and the strongest distinct buckets win. Dull covers fall back to tinted greys.
 */
export type RGB = [number, number, number];

/** Idle backdrop (nothing playing): quiet graphite with a hint of warm taupe and cool slate. */
export const fallbackPalette: RGB[] = [
  [92, 86, 84],
  [54, 60, 72],
  [74, 68, 78],
  [24, 24, 28],
];

/**
 * Keep artwork colours recognisable but calm: pull saturation ~25% toward grey and cap
 * brightness, so neon covers tint the window rather than flood it.
 */
function soften([r, g, b]: RGB): RGB {
  const grey = 0.299 * r + 0.587 * g + 0.114 * b;
  const mix = (v: number) => v + (grey - v) * 0.25;
  let out: RGB = [mix(r), mix(g), mix(b)];
  const max = Math.max(...out);
  if (max > 190) out = out.map((v) => (v * 190) / max) as RGB;
  return out;
}

function rgbToHsl([r, g, b]: RGB): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s, l];
}

const cache = new Map<string, RGB[]>();

export async function extractPalette(url: string): Promise<RGB[]> {
  const hit = cache.get(url);
  if (hit) return hit;
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.src = url;
  try {
    await img.decode();
  } catch {
    return fallbackPalette;
  }
  const size = 48;
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return fallbackPalette;
  ctx.drawImage(img, 0, 0, size, size);
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, size, size).data;
  } catch {
    return fallbackPalette;
  }

  type Bucket = { r: number; g: number; b: number; w: number; n: number };
  const buckets = new Map<number, Bucket>();
  for (let i = 0; i < data.length; i += 4) {
    const rgb: RGB = [data[i], data[i + 1], data[i + 2]];
    const [h, s, l] = rgbToHsl(rgb);
    const key = Math.round(h / 24) * 10 + Math.min(4, Math.floor(l * 5));
    const w = 0.15 + s * s * (1 - Math.abs(l - 0.5) * 1.4);
    const bkt = buckets.get(key) ?? { r: 0, g: 0, b: 0, w: 0, n: 0 };
    bkt.r += rgb[0] * w;
    bkt.g += rgb[1] * w;
    bkt.b += rgb[2] * w;
    bkt.w += w;
    bkt.n++;
    buckets.set(key, bkt);
  }
  const ranked = [...buckets.values()]
    .filter((b) => b.w > 0)
    .map((b) => ({ c: [b.r / b.w, b.g / b.w, b.b / b.w] as RGB, score: b.w }))
    .sort((a, b) => b.score - a.score);

  const picked: RGB[] = [];
  const dist = (a: RGB, b: RGB) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  for (const { c } of ranked) {
    if (picked.every((p) => dist(p, c) > 48)) picked.push(c);
    if (picked.length === 4) break;
  }
  while (picked.length < 4) {
    const base = picked[0] ?? fallbackPalette[0];
    picked.push(base.map((v, i) => v * (0.55 + i * 0.1)) as RGB);
  }
  const result = picked.map(soften);
  cache.set(url, result);
  return result;
}

export const rgbCss = (c: RGB, a = 1) => `rgb(${c[0] | 0} ${c[1] | 0} ${c[2] | 0} / ${a})`;
