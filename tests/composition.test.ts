import assert from "node:assert/strict";
import { test } from "node:test";
import { composeStrip, stripToBlob, type ComposeInput, type ShotSet } from "../lib/compose";
import { filterPixels, FILTERS, getFilter } from "../lib/filters";
import { getLayout, LAYOUTS, layoutsForMembers, type Role, stripSize } from "../lib/layouts";
import { immutableSource, installCanvasEnvironment, RecordingCanvas } from "./helpers/recording-canvas";

function inputFor(layoutId = "strip4", shots: ShotSet = {}): ComposeInput {
  return {
    layout: getLayout(layoutId),
    shots,
    style: {
      frameColor: "#ffffff",
      inkColor: "#000000",
      patternId: "none",
      filterId: "none",
      caption: "",
      showDate: false,
      stickerStyle: "flat",
    },
    stickers: [],
  };
}

const layoutFixtures = [
  { id: "strip4", size: [536, 1522], cells: ["A0", "A1", "A2", "A3"] },
  { id: "grid4", size: [1034, 926], cells: ["A0", "A1", "A2", "A3"] },
  { id: "strip3", size: [536, 1304], cells: ["A0", "A1", "A2"] },
  { id: "duo-alternate", size: [536, 1522], cells: ["A0", "B1", "A2", "B3"] },
  { id: "duo-split", size: [536, 1522], cells: ["A0", "B0", "A1", "B1", "A2", "B2", "A3", "B3"] },
  { id: "duo-twin", size: [1034, 1522], cells: ["A0", "B0", "A1", "B1", "A2", "B2", "A3", "B3"] },
  { id: "trio", size: [1532, 1522], cells: ["A0", "B0", "C0", "A1", "B1", "C1", "A2", "B2", "C2", "A3", "B3", "C3"] },
  { id: "quad-story", size: [2030, 1522], cells: ["A0", "B0", "C0", "D0", "A1", "B1", "C1", "D1", "A2", "B2", "C2", "D2", "A3", "B3", "C3", "D3"] },
  { id: "quad", size: [2030, 1184], cells: ["A0", "B0", "C0", "D0", "A1", "B1", "C1", "D1", "A2", "B2", "C2", "D2"] },
];

const expectedCells: Record<string, { xs: number[]; ys: number[]; height: number }> = {
  strip4: { xs: [28], ys: [28, 366, 704, 1042], height: 320 },
  grid4: { xs: [28, 526], ys: [28, 406], height: 360 },
  strip3: { xs: [28], ys: [28, 406, 784], height: 360 },
  "duo-alternate": { xs: [28], ys: [28, 366, 704, 1042], height: 320 },
  "duo-split": { xs: [28], ys: [28, 366, 704, 1042], height: 320 },
  "duo-twin": { xs: [28, 526], ys: [28, 366, 704, 1042], height: 320 },
  trio: { xs: [28, 526, 1024], ys: [28, 366, 704, 1042], height: 320 },
  "quad-story": { xs: [28, 526, 1024, 1522], ys: [28, 366, 704, 1042], height: 320 },
  quad: { xs: [28, 526, 1024, 1522], ys: [28, 366, 704], height: 320 },
};

for (const fixture of layoutFixtures) {
  test(`${fixture.id}: strip dimensions and participant shot ownership remain intact`, (t) => {
    installCanvasEnvironment(t);
    const shots: ShotSet = {};
    const sourceNames = new Map<unknown, string>();
    for (const role of ["A", "B", "C", "D"] as Role[]) {
      shots[role] = Array.from({ length: 4 }, (_, index) => {
        const source = immutableSource(1200, 800);
        sourceNames.set(source, `${role}${index}`);
        return source;
      });
    }
    const target = new RecordingCanvas();
    const input = inputFor(fixture.id, shots);
    composeStrip(target.element, input);

    assert.deepEqual([target.width, target.height], fixture.size);
    assert.deepEqual(Object.values(stripSize(input.layout)), fixture.size);
    assert.deepEqual(target.context.draws.map((draw) => sourceNames.get(draw.source)), fixture.cells);
    const cells = expectedCells[fixture.id];
    const expectedClips = cells.ys.flatMap((y) => cells.xs.flatMap((x) => {
      const rect = [x, y, 480, cells.height];
      return fixture.id === "duo-split" ? [rect, rect] : [rect];
    }));
    assert.deepEqual(target.context.draws.map((draw) => draw.clip), expectedClips);
    for (const draw of target.context.draws) {
      const [x, y, width, height] = draw.coordinates.slice(-4);
      const [clipX, clipY, clipWidth, clipHeight] = draw.clip!;
      assert(x >= clipX && y >= clipY);
      assert(x + width <= clipX + clipWidth && y + height <= clipY + clipHeight);
      assert(x >= 28 && x + width <= target.width - 28);
      assert(y >= 28 && y + height <= target.height - 160);
    }
    assert.equal(target.context.savedStateCount, 0);
  });
}

test("shared rooms offer layouts for two, three and four participants", () => {
  assert.equal(LAYOUTS.filter((layout) => layout.legacy).length, 9);
  assert.deepEqual(layoutsForMembers(2).map((layout) => layout.id), ["duo-alternate", "duo-split", "duo-twin"]);
  assert.deepEqual(layoutsForMembers(3).map((layout) => layout.id), ["trio"]);
  assert.deepEqual(layoutsForMembers(4).map((layout) => layout.id), ["trio", "quad", "quad-story"]);
});

const row = (y: number, h: number, xs: number[], w = 480) => xs.map((x) => [x, y, w, h]);
const v3Fixtures: { id: string; size: [number, number]; cells: string[]; clips: number[][] }[] = [
  { id: "strip2", size: [536, 846], cells: ["A0", "A1"], clips: [...row(28, 320, [28]), ...row(366, 320, [28])] },
  { id: "square4", size: [1034, 1166], cells: ["A0", "A1", "A2", "A3"], clips: [...row(28, 480, [28, 526]), ...row(526, 480, [28, 526])] },
  { id: "feature3", size: [1034, 1178], cells: ["A0", "A1", "A2"], clips: [...row(28, 652, [28], 978), ...row(698, 320, [28, 526])] },
  { id: "feature4", size: [1034, 1172], cells: ["A0", "A1", "A2", "A3"], clips: [...row(28, 652, [28], 978), ...row(698, 314, [28, 360, 692], 314)] },
  { id: "film4", size: [2030, 828], cells: ["A0", "A1", "A2", "A3"], clips: row(28, 640, [28, 526, 1024, 1522]) },
  { id: "polaroid", size: [536, 668], cells: ["A0"], clips: row(28, 480, [28]) },
  { id: "grid6", size: [1034, 1304], cells: ["A0", "A1", "A2", "A3", "A4", "A5"], clips: [28, 406, 784].flatMap((y) => row(y, 360, [28, 526])) },
  { id: "cut8", size: [1034, 1522], cells: ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7"], clips: [28, 366, 704, 1042].flatMap((y) => row(y, 320, [28, 526])) },
  { id: "duo-grid", size: [1034, 846], cells: ["A0", "B0", "B1", "A1"], clips: [...row(28, 320, [28, 526]), ...row(366, 320, [28, 526])] },
  { id: "duo-film", size: [2030, 1486], cells: ["A0", "A1", "A2", "A3", "B0", "B1", "B2", "B3"], clips: [...row(28, 640, [28, 526, 1024, 1522]), ...row(686, 640, [28, 526, 1024, 1522])] },
  { id: "trio-split", size: [1034, 1982], cells: [0, 1, 2, 3].flatMap((shot) => ["A", "B", "C"].map((role) => `${role}${shot}`)), clips: [28, 481, 934, 1387].flatMap((y) => [0, 1, 2].map(() => [28, y, 978, 435])) },
  { id: "quad-split", size: [1034, 1546], cells: [0, 1, 2, 3].flatMap((shot) => ["A", "B", "C", "D"].map((role) => `${role}${shot}`)), clips: [28, 372, 716, 1060].flatMap((y) => [0, 1, 2, 3].map(() => [28, y, 978, 326])) },
  { id: "trio-row", size: [1532, 828], cells: ["A0", "B0", "C0"], clips: row(28, 640, [28, 526, 1024]) },
  { id: "quad-grid", size: [1034, 926], cells: ["A0", "B0", "C0", "D0"], clips: [...row(28, 360, [28, 526]), ...row(406, 360, [28, 526])] },
];

for (const fixture of v3Fixtures) {
  test(`${fixture.id}: V3 strip size, cell rectangles and shot ownership`, (t) => {
    installCanvasEnvironment(t);
    const shots: ShotSet = {}, sourceNames = new Map<unknown, string>();
    for (const role of ["A", "B", "C", "D"] as Role[]) shots[role] = Array.from({ length: 8 }, (_, index) => {
      const source = immutableSource(1200, 800); sourceNames.set(source, `${role}${index}`); return source;
    });
    const target = new RecordingCanvas();
    composeStrip(target.element, inputFor(fixture.id, shots));
    assert.equal(getLayout(fixture.id).id, fixture.id);
    assert.deepEqual([target.width, target.height], fixture.size);
    assert.deepEqual(target.context.draws.map((draw) => sourceNames.get(draw.source)), fixture.cells);
    assert.deepEqual(target.context.draws.map((draw) => draw.clip), fixture.clips);
    for (const draw of target.context.draws) {
      const [x, y, width, height] = draw.coordinates.slice(-4), [clipX, clipY, clipWidth, clipHeight] = draw.clip!;
      assert(x >= clipX - 1e-9 && y >= clipY && x + width <= clipX + clipWidth + 1e-9 && y + height <= clipY + clipHeight);
      assert(y + height <= target.height - 160);
    }
    assert.equal(target.context.savedStateCount, 0);
  });
}

test("three- and four-way split frames give each person an equal slice and cover-crop the whole photo", (t) => {
  installCanvasEnvironment(t);
  for (const [id, parts, width, height] of [["trio-split", 3, 326, 435], ["quad-split", 4, 244.5, 326]] as const) {
    const target = new RecordingCanvas(), source = immutableSource(1200, 800);
    composeStrip(target.element, inputFor(id, { A: [source], B: [source], C: [source], D: [source] }));
    const slices = target.context.draws.map((draw) => draw.coordinates.slice(-4));
    assert.equal(slices.length, parts);
    slices.forEach(([x, y, w, h], part) => assert.deepEqual([x, y, w, h], [28 + part * width, 28, width, height]));
    const [sx, sy, sw, sh] = target.context.draws[0].coordinates;
    assert(Math.abs(sw / sh - width / height) < 1e-9 && sy === 0 && Math.abs(sx - (1200 - sw) / 2) < 1e-9);
  }
});

test("cover fitting crops wide and tall originals centrally without stretching", (t) => {
  installCanvasEnvironment(t);
  const landscape = immutableSource(1600, 900);
  const portrait = immutableSource(600, 1200);
  const target = new RecordingCanvas();
  composeStrip(target.element, inputFor("strip4", { A: [landscape, portrait] }));

  assert.deepEqual(target.context.draws[0].coordinates, [125, 0, 1350, 900, 28, 28, 480, 320]);
  assert.deepEqual(target.context.draws[1].coordinates, [0, 400, 600, 400, 28, 366, 480, 320]);
  assert.deepEqual([landscape.width, landscape.height, portrait.width, portrait.height], [1600, 900, 600, 1200]);
});

test("split cells take a centred portrait crop from each participant into separate halves", (t) => {
  installCanvasEnvironment(t);
  const target = new RecordingCanvas();
  composeStrip(target.element, inputFor("duo-split", {
    A: [immutableSource(1600, 900)],
    B: [immutableSource(1600, 900)],
  }));

  assert.deepEqual(target.context.draws.map((draw) => draw.coordinates), [
    [462.5, 0, 675, 900, 28, 28, 240, 320],
    [462.5, 0, 675, 900, 268, 28, 240, 320],
  ]);
  assert.deepEqual(target.context.draws.map((draw) => draw.clip), [[28, 28, 480, 320], [28, 28, 480, 320]]);
});

for (const supportsFilter of [true, false]) {
  test(`output filters preserve originals and spare the caption (canvas filters ${supportsFilter ? "supported" : "unavailable"})`, (t) => {
    installCanvasEnvironment(t, { supportsFilter });
    const source = immutableSource(1200, 800);
    const input = inputFor("strip4", { A: [source] });
    input.style.filterId = "bw";
    input.style.caption = "Our photo";
    Object.freeze(input.style);
    Object.freeze(input.shots.A);
    const target = new RecordingCanvas({ supportsFilter });
    composeStrip(target.element, input);

    if (supportsFilter) {
      assert.equal(target.context.draws[0].source, source);
      assert.equal(target.context.draws[0].filter, getFilter("bw").css);
    } else {
      // Safari: the photo is drawn on its own first, and the filter is worked out pixel by pixel.
      const { context } = target.context.draws[0].source as RecordingCanvas;
      assert.equal(context.draws[0].source, source);
      const [red, green, blue, alpha] = context.pixels[0];
      assert(red === green && green === blue && red > 40 && red < 80, `dark red turns grey, not ${context.pixels[0]}`);
      assert.equal(alpha, 255);
      assert.deepEqual(target.context.draws[0].coordinates, [28, 28, 480, 320]);
    }
    assert.equal(target.context.texts.at(-1)?.text, "Our photo");
    assert.equal(target.context.texts.at(-1)?.filter, supportsFilter ? "none" : undefined);
    assert.equal(target.context.fills[0].filter, supportsFilter ? "none" : undefined);
    assert.deepEqual([source.width, source.height], [1200, 800]);
  });
}

test("a filtered photo is as sharp as the strip it's on, whatever its size, without canvas filters", (t) => {
  installCanvasEnvironment(t, { supportsFilter: false });
  const input = inputFor("strip4", { A: [immutableSource(1200, 800)] }); input.style.filterId = "bw";
  for (const [scale, read] of [[2, [0, 0, 960, 640]], [0.5, [0, 0, 240, 160]], [1.3, [0, 0, 625, 417]]] as const) {
    const target = new RecordingCanvas({ supportsFilter: false }); composeStrip(target.element, input, scale);
    const [{ source, coordinates: [x, y, width, height] }] = target.context.draws, { context } = source as RecordingCanvas;
    assert.deepEqual(context.reads[0], read, `at ${scale}x`); assert.deepEqual(context.transforms.at(-1), { kind: "scale", values: [scale, scale] });
    // It lands on whole pixels, because anything in between would blur it again.
    for (const edge of [x, y, x + width, y + height]) assert(Math.abs(edge * scale - Math.round(edge * scale)) < 1e-9, `${edge} at ${scale}x`);
    assert(x <= 28 && y <= 28 && x + width >= 508 && y + height >= 348);
  }
});

test("Together falls back to original photos when cutouts or a known scene are missing", (t) => {
  installCanvasEnvironment(t);
  const source = immutableSource(1200, 800);
  for (const sceneId of ["studio-cream", "unknown-scene"]) {
    const input = inputFor("strip4", { A: [source] });
    input.together = { sceneId, places: {} };
    if (sceneId === "unknown-scene") input.cutouts = { A: [immutableSource(600, 800)] };
    const target = new RecordingCanvas();
    composeStrip(target.element, input);
    assert.equal(target.context.draws.length, 1);
    assert.equal(target.context.draws[0].source, source);
    assert.deepEqual(target.context.draws[0].coordinates, [0, 0, 1200, 800, 28, 28, 480, 320]);
  }
});

test("Together uses both cutouts in the shared cell without modifying raw shots", (t) => {
  installCanvasEnvironment(t);
  const cutA = immutableSource(600, 800);
  const cutB = immutableSource(600, 800);
  const input = inputFor("duo-split", {
    A: [immutableSource(1200, 800)],
    B: [immutableSource(1200, 800)],
  });
  input.together = { sceneId: "studio-cream", places: {} };
  input.cutouts = { A: [cutA], B: [cutB] };
  const target = new RecordingCanvas();
  composeStrip(target.element, input);

  assert.deepEqual(target.context.draws.map((draw) => draw.source), [cutA, cutB]);
  const [left, right] = target.context.draws;
  assert(left.coordinates[0] < right.coordinates[0]);
  assert.deepEqual(left.clip, [28, 28, 480, 320]);
  assert.deepEqual(right.clip, left.clip);
  for (const draw of [left, right]) {
    const [, top, width, height] = draw.coordinates;
    assert(Math.abs(width / height - 0.75) < 1e-10);
    assert(Math.abs(top + height - 348) < 1e-10);
  }
});

test("Together falls back independently for later shots with no cutouts", (t) => {
  installCanvasEnvironment(t);
  const cutout = immutableSource(600, 800);
  const originals = [immutableSource(1200, 800), immutableSource(1200, 800)];
  const input = inputFor("strip4", { A: originals });
  input.together = { sceneId: "studio-cream", places: {} };
  input.cutouts = { A: [cutout, null] };
  const target = new RecordingCanvas();
  composeStrip(target.element, input);

  assert.deepEqual(target.context.draws.map((draw) => draw.source), [cutout, originals[1]]);
  assert.deepEqual(target.context.draws[1].coordinates, [0, 0, 1200, 800, 28, 366, 480, 320]);
  assert.deepEqual(target.context.texts.map((entry) => entry.text), ["…", "…"]);
});

test("missing frames remain explicit placeholders instead of copying another shot", (t) => {
  installCanvasEnvironment(t);
  const target = new RecordingCanvas();
  composeStrip(target.element, inputFor());
  assert.equal(target.context.draws.length, 0);
  assert.deepEqual(target.context.texts.map((entry) => entry.text), ["…", "…", "…", "…"]);
});

for (const fixture of layoutFixtures) {
  test(`${fixture.id}: PNG export doubles resolution while preserving preview geometry`, async (t) => {
    const env = installCanvasEnvironment(t);
    const input = inputFor(fixture.id, { A: [immutableSource(1600, 900)] });
    const preview = new RecordingCanvas();
    composeStrip(preview.element, input);
    const blob = await stripToBlob(input);
    const exported = env.canvases.find((canvas) => canvas.encodes.length > 0)!;

    assert.equal(blob.type, "image/png");
    assert.deepEqual([exported.width, exported.height], fixture.size.map((dimension) => dimension * 2));
    assert.deepEqual(exported.context.draws, preview.context.draws);
    assert.deepEqual(exported.context.transforms[0], { kind: "scale", values: [2, 2] });
    assert.deepEqual(exported.encodes, [{ type: "image/png", quality: undefined }]);
  });
}

test("PNG export failure rejects without claiming a downloadable file", async (t) => {
  installCanvasEnvironment(t, { blobResult: null });
  await assert.rejects(stripToBlob(inputFor()), /export failed/);
});

test("a filter without help from the canvas gives the colours the specification asks for", () => {
  // Worked out by hand from https://www.w3.org/TR/filter-effects-1/
  const colour = (css: string, ...rgb: number[]) => { const pixels = new Uint8ClampedArray([...rgb, 200]); filterPixels(pixels, css); assert.equal(pixels[3], 200); return [...pixels.slice(0, 3)]; };
  assert.deepEqual(colour("none", 10, 20, 30), [10, 20, 30]);
  assert.deepEqual(colour("grayscale(1)", 255, 0, 0), [54, 54, 54]);
  assert.deepEqual(colour("sepia(1)", 100, 100, 100), [135, 120, 94]);
  assert.deepEqual(colour("saturate(0)", 0, 255, 0), [182, 182, 182]);
  assert.deepEqual(colour("hue-rotate(180deg)", 255, 0, 0), [0, 109, 109]);
  assert.deepEqual(colour("brightness(2)", 100, 200, 0), [200, 255, 0]);
  assert.deepEqual(colour("contrast(0)", 0, 90, 255), [128, 128, 128]);
  for (const filter of FILTERS) if (filter.id !== "none") assert.notDeepEqual(colour(filter.css, 120, 40, 20), [120, 40, 20], `${filter.name} does something`);
});
