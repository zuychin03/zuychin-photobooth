import type { TestContext } from "node:test";

type Rect = [number, number, number, number];

export interface ImageDraw {
  source: unknown;
  coordinates: number[];
  filter: string | undefined;
  clip: Rect | null;
}

interface CanvasState {
  filter: string | undefined;
  fillStyle: unknown;
  clip: Rect | null;
  zoom: number;
  paint: Pick<RecordingContext, "shadowColor" | "shadowBlur" | "shadowOffsetY" | "strokeStyle" | "lineWidth" | "globalAlpha">;
}

interface CanvasOptions {
  supportsFilter?: boolean;
  blobResult?: Blob | null;
  drawError?: Error;
  missingContext?: boolean;
}

// Records geometry and state; it does not rasterise or validate visual output.
export class RecordingContext {
  filter: string | undefined;
  fillStyle: unknown = "#000000";
  font = "10px sans-serif";
  textAlign = "start";
  textBaseline = "alphabetic";
  shadowColor = "transparent";
  shadowBlur = 0;
  shadowOffsetY = 0;
  strokeStyle: unknown = "#000000";
  lineWidth = 1;
  globalAlpha = 1;
  readonly draws: ImageDraw[] = [];
  readonly rounded: { rect: Rect; radius: number }[] = [];
  readonly pathFills: { rect: Rect | null; fillStyle: unknown; alpha: number }[] = [];
  readonly strokes: { coordinates: number[]; strokeStyle: unknown; lineWidth: number }[] = [];
  readonly shadowFills: { coordinates: number[]; blur: number }[] = [];
  readonly textDraws: { text: string; font: string; align: string; x: number; y: number; fillStyle: unknown }[] = [];
  readonly fills: { coordinates: number[]; filter: string | undefined }[] = [];
  readonly texts: { text: string; filter: string | undefined }[] = [];
  readonly transforms: { kind: string; values: number[] }[] = [];
  readonly pixels: number[][] = [];
  readonly reads: number[][] = [];
  private readonly stack: CanvasState[] = [];
  private pathRect: Rect | null = null;
  private clipRect: Rect | null = null;
  private zoom = 1;

  constructor(private options: CanvasOptions) {
    this.filter = options.supportsFilter === false ? undefined : "none";
  }

  save(): void {
    const { shadowColor, shadowBlur, shadowOffsetY, strokeStyle, lineWidth, globalAlpha } = this;
    this.stack.push({ filter: this.filter, fillStyle: this.fillStyle, clip: this.clipRect, zoom: this.zoom, paint: { shadowColor, shadowBlur, shadowOffsetY, strokeStyle, lineWidth, globalAlpha } });
  }

  restore(): void {
    const state = this.stack.pop();
    if (!state) throw new Error("Unbalanced canvas restore");
    this.filter = state.filter;
    this.fillStyle = state.fillStyle;
    this.clipRect = state.clip;
    this.zoom = state.zoom;
    Object.assign(this, state.paint);
  }

  get savedStateCount(): number {
    return this.stack.length;
  }

  // Every pixel starts as the same dark red.
  getImageData(x: number, y: number, width: number, height: number): ImageData {
    this.reads.push([x, y, width, height]);
    return { width, height, data: new Uint8ClampedArray(width * height * 4).map((_, index) => [120, 40, 20, 255][index % 4]) } as unknown as ImageData;
  }

  putImageData(image: ImageData): void {
    this.pixels.push([...image.data.slice(0, 4)]);
  }

  translate(...values: number[]): void {
    this.transforms.push({ kind: "translate", values });
  }

  scale(...values: number[]): void {
    this.transforms.push({ kind: "scale", values });
    this.zoom *= values[0];
  }

  // Strips are only ever scaled the same both ways.
  getTransform(): Pick<DOMMatrix, "a" | "d"> {
    return { a: this.zoom, d: this.zoom };
  }

  rotate(...values: number[]): void {
    this.transforms.push({ kind: "rotate", values });
  }

  beginPath(): void {
    this.pathRect = null;
  }

  rect(x: number, y: number, width: number, height: number): void {
    this.pathRect = [x, y, width, height];
  }

  roundRect(x: number, y: number, width: number, height: number, radius: number): void {
    this.pathRect = [x, y, width, height];
    this.rounded.push({ rect: [x, y, width, height], radius });
  }

  clip(): void {
    this.clipRect = this.pathRect;
  }

  fill(): void {
    this.pathFills.push({ rect: this.pathRect, fillStyle: this.fillStyle, alpha: this.globalAlpha });
  }

  strokeRect(...coordinates: number[]): void {
    this.strokes.push({ coordinates, strokeStyle: this.strokeStyle, lineWidth: this.lineWidth });
  }

  drawImage(source: unknown, ...coordinates: number[]): void {
    if (this.options.drawError) throw this.options.drawError;
    this.draws.push({ source, coordinates, filter: this.filter, clip: this.clipRect });
  }

  fillRect(...coordinates: number[]): void {
    this.fills.push({ coordinates, filter: this.filter });
    if (this.shadowBlur > 0) this.shadowFills.push({ coordinates, blur: this.shadowBlur });
  }

  fillText(text: string, x = 0, y = 0): void {
    this.texts.push({ text, filter: this.filter });
    this.textDraws.push({ text, font: this.font, align: this.textAlign, x, y, fillStyle: this.fillStyle });
  }

  createLinearGradient(): { addColorStop: (offset: number, colour: string) => void } {
    const stops: [number, string][] = [];
    return { addColorStop: (offset, colour) => { stops.push([offset, colour]); } };
  }

  createRadialGradient(): { addColorStop: (offset: number, colour: string) => void } {
    return this.createLinearGradient();
  }
}

export class RecordingCanvas {
  width = 300;
  height = 150;
  readonly context: RecordingContext;
  readonly encodes: { type: string; quality: number | undefined }[] = [];

  constructor(private options: CanvasOptions = {}) {
    this.context = new RecordingContext(options);
  }

  get element(): HTMLCanvasElement {
    return this as unknown as HTMLCanvasElement;
  }

  getContext(kind: string): RecordingContext | null {
    if (kind !== "2d") throw new Error(`Unsupported test context: ${kind}`);
    return this.options.missingContext ? null : this.context;
  }

  toBlob(callback: BlobCallback, type = "image/png", quality?: number): void {
    this.encodes.push({ type, quality });
    const result = this.options.blobResult;
    callback(result === undefined ? new Blob(["encoded fixture"], { type }) : result);
  }
}

export function stubGlobal(t: TestContext, name: string, value: unknown): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  });
}

export function installCanvasEnvironment(t: TestContext, options: CanvasOptions = {}) {
  const canvases: RecordingCanvas[] = [];
  stubGlobal(t, "document", {
    documentElement: {},
    createElement(tag: string) {
      if (tag !== "canvas") throw new Error(`Unexpected element: ${tag}`);
      const canvas = new RecordingCanvas(options);
      canvases.push(canvas);
      return canvas.element;
    },
  });
  stubGlobal(t, "getComputedStyle", () => ({ getPropertyValue: () => "" }));
  return { canvases };
}

export function immutableSource(width: number, height: number): HTMLCanvasElement {
  return Object.freeze({
    width,
    height,
    getContext() {
      throw new Error("Composition must not draw into an original");
    },
  }) as unknown as HTMLCanvasElement;
}
