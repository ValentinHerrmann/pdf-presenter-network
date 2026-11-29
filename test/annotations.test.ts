import { describe, expect, it } from "vitest";
import { createAnnotationStore } from "../src/ui/modules/annotations.js";

const stroke = (id: string) => ({ id, points: [{ x: 0.5, y: 0.5 }] });

function ids(strokes: Array<{ id: string }>) {
  return strokes.map((s) => s.id);
}

describe("annotation store", () => {
  // Pages 2–4 are one Beamer frame (label "2").
  const labels = ["1", "2", "2", "2", "3"];

  it("shows ink per page, per slide label, or everywhere without moving it", () => {
    const store = createAnnotationStore({ labels });
    store.upsert(2, stroke("a"));
    store.upsert(3, stroke("b"));
    store.upsert(5, stroke("c"));

    expect(store.mode()).toBe("label");
    expect(ids(store.visible(4))).toEqual(["a", "b"]);
    expect(ids(store.visible(5))).toEqual(["c"]);

    store.setMode("page");
    expect(ids(store.visible(3))).toEqual(["b"]);
    expect(ids(store.visible(4))).toEqual([]);

    store.setMode("all");
    expect(ids(store.visible(1))).toEqual(["a", "b", "c"]);

    // Back to label: nothing was lost or moved.
    store.setMode("label");
    expect(ids(store.visible(2))).toEqual(["a", "b"]);
    expect(store.setMode("nonsense")).toBe(false);
  });

  it("treats pages without labels as their own slide", () => {
    const store = createAnnotationStore({ labels: null });
    store.upsert(2, stroke("a"));
    expect(ids(store.visible(2))).toEqual(["a"]);
    expect(ids(store.visible(3))).toEqual([]);
  });

  it("groups ids by the page they are stored on for erasing", () => {
    const store = createAnnotationStore({ labels });
    store.load({ "2": [stroke("a")], "3": [stroke("b"), stroke("c")] });
    const groups = store.groupByPage(["a", "c", "scribble"], 4);
    expect(Object.fromEntries(groups)).toEqual({ 2: ["a"], 3: ["c"], 4: ["scribble"] });
    store.remove(3, ["c"]);
    expect(ids(store.visible(3))).toEqual(["a", "b"]);
  });
});
