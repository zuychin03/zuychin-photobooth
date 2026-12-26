// Each filter is one CSS filter string used twice: as `filter` on the live
// <video> preview and as `ctx.filter` at compose time, so what you pose
// with is exactly what prints.
export interface BoothFilter {
  id: string;
  name: string;
  css: string;
}

export const FILTERS: BoothFilter[] = [
  { id: "none", name: "Original", css: "none" },
  { id: "bw", name: "B&W", css: "grayscale(1) contrast(1.08) brightness(1.02)" },
  { id: "sepia", name: "Sepia", css: "sepia(0.75) contrast(0.95) brightness(1.05)" },
  {
    id: "film",
    name: "Warm film",
    css: "sepia(0.22) saturate(1.28) contrast(1.05) brightness(1.04) hue-rotate(-6deg)",
  },
  {
    id: "cool",
    name: "Cool tone",
    css: "saturate(1.08) contrast(1.05) brightness(1.02) hue-rotate(8deg)",
  },
  {
    id: "glow",
    name: "Soft glow",
    css: "brightness(1.09) contrast(0.9) saturate(1.18)",
  },
];

export function getFilter(id: string): BoothFilter {
  return FILTERS.find((f) => f.id === id) ?? FILTERS[0];
}

/** Safari has no ctx.filter unless a developer setting is on. */
export function supportsCanvasFilter(): boolean {
  if (typeof document === "undefined") return false;
  const ctx = document.createElement("canvas").getContext("2d");
  return !!ctx && typeof ctx.filter === "string";
}

const IDENTITY = [1, 0, 0, 0, 1, 0, 0, 0, 1];
const GREY = [0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722, 0.2126, 0.7152, 0.0722];
const LUMA = [0.213, 0.715, 0.072, 0.213, 0.715, 0.072, 0.213, 0.715, 0.072];
const SEPIA = [0.393, 0.769, 0.189, 0.349, 0.686, 0.168, 0.272, 0.534, 0.131];
const mix = (to: number[], amount: number) => IDENTITY.map((value, index) => value * (1 - amount) + to[index] * amount);
// https://www.w3.org/TR/filter-effects-1/#ShorthandEquivalents
const FUNCTIONS: Record<string, (amount: number) => number[]> = {
  grayscale: amount => mix(GREY, amount),
  sepia: amount => mix(SEPIA, amount),
  saturate: amount => mix(LUMA, 1 - amount),
  brightness: amount => IDENTITY.map(value => value * amount),
  contrast: amount => IDENTITY.map(value => value * amount),
  "hue-rotate": degrees => {
    const cos = Math.cos(degrees * Math.PI / 180), sin = Math.sin(degrees * Math.PI / 180);
    const turned = [0.787, -0.715, -0.072, -0.213, 0.285, -0.072, -0.213, -0.715, 0.928], across = [-0.213, -0.715, 0.928, 0.143, 0.14, -0.283, -0.787, 0.715, 0.072];
    return LUMA.map((value, index) => value + cos * turned[index] + sin * across[index]);
  },
};

/** Does to RGBA pixels what the CSS filter would. The array rounds and clamps after each function, like the browser. */
export function filterPixels(pixels: Uint8ClampedArray, css: string): void {
  for (const [, name, value] of css.matchAll(/([a-z-]+)\((-?[\d.]+)(?:deg)?\)/g)) {
    const [a, b, c, d, e, f, g, h, i] = FUNCTIONS[name](Number(value)), add = name === "contrast" ? 127.5 * (1 - Number(value)) : 0;
    for (let at = 0; at < pixels.length; at += 4) {
      const red = pixels[at], green = pixels[at + 1], blue = pixels[at + 2];
      pixels[at] = a * red + b * green + c * blue + add;
      pixels[at + 1] = d * red + e * green + f * blue + add;
      pixels[at + 2] = g * red + h * green + i * blue + add;
    }
  }
}
