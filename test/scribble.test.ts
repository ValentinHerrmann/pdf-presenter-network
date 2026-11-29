import { describe, expect, it } from "vitest";
import { findScribbleTargets, isScribble } from "../src/ui/modules/scribble.js";

const W = 1000;
const H = 500;

/** Pixel coordinates → normalized points, with intermediate samples. */
function path(...corners: Array<[number, number]>) {
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 1; i < corners.length; i += 1) {
    const [x0, y0] = corners[i - 1];
    const [x1, y1] = corners[i];
    for (let step = 0; step < 5; step += 1) {
      const t = step / 5;
      points.push({ x: (x0 + (x1 - x0) * t) / W, y: (y0 + (y1 - y0) * t) / H });
    }
  }
  const [x, y] = corners[corners.length - 1];
  points.push({ x: x / W, y: y / H });
  return points;
}

const zigzag = path([100, 100], [200, 105], [102, 112], [198, 118], [104, 124], [196, 130], [106, 136]);

describe("scribble detection", () => {
  it("recognises a back-and-forth scratch-out, horizontal or vertical", () => {
    expect(isScribble(zigzag, W, H)).toBe(true);
    expect(isScribble(path([100, 100], [110, 200], [120, 100], [130, 200], [140, 100], [150, 200]), W, H)).toBe(true);
  });

  it("leaves ordinary ink alone", () => {
    expect(isScribble(path([100, 100], [400, 120]), W, H)).toBe(false);
    const circle = Array.from({ length: 40 }, (_, i) => ({
      x: (300 + 50 * Math.cos((i / 39) * 2 * Math.PI)) / W,
      y: (200 + 50 * Math.sin((i / 39) * 2 * Math.PI)) / H,
    }));
    expect(isScribble(circle, W, H)).toBe(false);
    expect(isScribble(path([100, 100], [120, 150], [140, 110], [160, 150], [180, 100]), W, H)).toBe(false);
    // Cursive "mmm": many up-down reversals, but it advances sideways.
    expect(
      isScribble(
        path([100, 140], [110, 100], [120, 140], [130, 100], [140, 140], [150, 100], [160, 140],
          [170, 100], [180, 140], [190, 100], [200, 140], [210, 100], [220, 140]),
        W,
        H,
      ),
    ).toBe(false);
    // Hand jitter on a straight line is not a reversal.
    expect(isScribble(path([100, 100], [200, 100], [198, 101], [300, 100], [298, 101], [400, 100], [398, 101], [500, 100], [498, 100]), W, H)).toBe(false);
  });

  it("targets strokes it crosses or covers, not distant ones", () => {
    const scribble = { id: "s", points: zigzag, width: 4 };
    const strokes = [
      scribble,
      { id: "crossed", points: path([150, 60], [150, 180]), width: 4 },
      { id: "covered", points: path([140, 115], [145, 118]), width: 4 },
      { id: "far", points: path([600, 300], [700, 320]), width: 4 },
      { id: "near-but-outside", points: path([150, 90], [600, 60]), width: 4 },
      // A fast line sampled only at its ends, crossing the scribble.
      { id: "sparse", points: [{ x: 130 / W, y: 20 / H }, { x: 170 / W, y: 250 / H }], width: 4 },
    ];
    expect(findScribbleTargets(scribble, strokes, W, H)).toEqual(["crossed", "covered", "sparse"]);
  });
});
