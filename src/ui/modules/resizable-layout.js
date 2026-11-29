// Draggable split handles for the presenter layout.
//
// Three independent splits:
//   --col-left       : on layoutEl        — width of the left column
//   --row-top-left   : on leftColEl       — height of the current-slide row
//                                            inside the left column
//   --row-top-right  : on rightColEl      — height of the next-slide row
//                                            inside the right column
//
// Each is clamped to [MIN_PCT, MAX_PCT] so no pane can fully collapse,
// and persisted to localStorage so the split survives refreshes.

const STORAGE_KEY = "pdf-presenter-layout";
const MIN_PCT = 20;
const MAX_PCT = 72;
const DEFAULT_COL_LEFT_PCT = 66;
const DEFAULT_ROW_TOP_PCT = 60;

function clampPct(n) {
  if (!Number.isFinite(n)) return null;
  return Math.max(MIN_PCT, Math.min(MAX_PCT, n));
}

function loadPersisted() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;
    const col = clampPct(Number(parsed.colLeftPct));
    // Migrate an older single `rowTopPct` value into both left and right.
    const legacyRow = clampPct(Number(parsed.rowTopPct));
    const left = clampPct(Number(parsed.rowTopLeftPct));
    const right = clampPct(Number(parsed.rowTopRightPct));
    return {
      colLeftPct: col ?? DEFAULT_COL_LEFT_PCT,
      rowTopLeftPct: left ?? legacyRow ?? DEFAULT_ROW_TOP_PCT,
      rowTopRightPct: right ?? legacyRow ?? DEFAULT_ROW_TOP_PCT,
    };
  } catch {
    return null;
  }
}

const DIVIDER_PX = 10;

// Natural height of a flex column's content, independent of how tall the
// element currently is (scrollHeight would report the stretched height).
function contentHeight(el) {
  const style = window.getComputedStyle(el);
  const children = [...el.children].filter((child) => child.offsetHeight > 0);
  const gap = parseFloat(style.rowGap) || 0;
  const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
  const border = (parseFloat(style.borderTopWidth) || 0) + (parseFloat(style.borderBottomWidth) || 0);
  const sum = children.reduce((total, child) => total + child.offsetHeight, 0);
  return Math.ceil(sum + gap * Math.max(0, children.length - 1) + padding + border);
}
const KEY_STEP_PCT = 2;
const KEY_STEP_LARGE_PCT = 10;

export function createResizableLayout({
  layoutEl,
  colDividerEl,
  leftColEl,
  rowDividerLeftEl,
  rightColEl,
  rowDividerRightEl,
  // Content below the right row divider that must never be cut off.
  minBottomRightEl = null,
  onResize,
}) {
  const persisted = loadPersisted();
  let colLeftPct = persisted?.colLeftPct ?? DEFAULT_COL_LEFT_PCT;
  let rowTopLeftPct = persisted?.rowTopLeftPct ?? DEFAULT_ROW_TOP_PCT;
  let rowTopRightPct = persisted?.rowTopRightPct ?? DEFAULT_ROW_TOP_PCT;

  // Largest top share that still leaves the bottom content its full height.
  function maxRowTopRightPct() {
    const height = rightColEl.getBoundingClientRect().height;
    if (!minBottomRightEl || height <= 0) return MAX_PCT;
    const needed = contentHeight(minBottomRightEl) + DIVIDER_PX;
    return Math.max(MIN_PCT, Math.min(MAX_PCT, ((height - needed) / height) * 100));
  }

  function clampRight(value) {
    return Math.min(clampPct(value) ?? DEFAULT_ROW_TOP_PCT, maxRowTopRightPct());
  }

  const splits = [
    {
      dividerEl: colDividerEl,
      containerEl: layoutEl,
      axis: "col",
      get: () => colLeftPct,
      set: (v) => {
        colLeftPct = clampPct(v) ?? colLeftPct;
      },
      max: () => MAX_PCT,
    },
    {
      dividerEl: rowDividerLeftEl,
      containerEl: leftColEl,
      axis: "row",
      get: () => rowTopLeftPct,
      set: (v) => {
        rowTopLeftPct = clampPct(v) ?? rowTopLeftPct;
      },
      max: () => MAX_PCT,
    },
    {
      dividerEl: rowDividerRightEl,
      containerEl: rightColEl,
      axis: "row",
      get: () => rowTopRightPct,
      set: (v) => {
        rowTopRightPct = clampRight(v);
      },
      max: maxRowTopRightPct,
    },
  ];

  function apply() {
    layoutEl.style.setProperty("--col-left", `${colLeftPct}%`);
    leftColEl.style.setProperty("--row-top-left", `${rowTopLeftPct}%`);
    rightColEl.style.setProperty("--row-top-right", `${rowTopRightPct}%`);
    for (const split of splits) {
      split.dividerEl.setAttribute("aria-valuemin", String(MIN_PCT));
      split.dividerEl.setAttribute("aria-valuemax", String(Math.round(split.max())));
      split.dividerEl.setAttribute("aria-valuenow", String(Math.round(split.get())));
    }
  }

  function persist() {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ colLeftPct, rowTopLeftPct, rowTopRightPct }),
      );
    } catch {
      /* storage disabled / quota — ignore */
    }
  }

  function finish() {
    persist();
    if (typeof onResize === "function") onResize();
  }

  // Axis-agnostic drag with pointer events (mouse, touch and pen): picks
  // clientX/rect.width for "col", clientY/rect.height for "row".
  // `containerEl` is the element whose bounding box we measure.
  function attach(split) {
    const { dividerEl, containerEl, axis, get, set } = split;
    dividerEl.tabIndex = 0;
    dividerEl.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      ev.preventDefault();
      dividerEl.setPointerCapture?.(ev.pointerId);
      const rect = containerEl.getBoundingClientRect();
      const startValue = get();
      const startX = ev.clientX;
      const startY = ev.clientY;
      dividerEl.classList.add("dragging");
      const prevCursor = document.body.style.cursor;
      const prevSelect = document.body.style.userSelect;
      document.body.style.cursor = axis === "col" ? "col-resize" : "row-resize";
      document.body.style.userSelect = "none";

      function onMove(mev) {
        if (mev.pointerId !== ev.pointerId) return;
        set(
          axis === "col"
            ? startValue + ((mev.clientX - startX) / rect.width) * 100
            : startValue + ((mev.clientY - startY) / rect.height) * 100,
        );
        apply();
      }
      function onUp(uev) {
        if (uev.pointerId !== ev.pointerId) return;
        dividerEl.removeEventListener("pointermove", onMove);
        dividerEl.removeEventListener("pointerup", onUp);
        dividerEl.removeEventListener("pointercancel", onUp);
        dividerEl.classList.remove("dragging");
        document.body.style.cursor = prevCursor;
        document.body.style.userSelect = prevSelect;
        finish();
      }
      dividerEl.addEventListener("pointermove", onMove);
      dividerEl.addEventListener("pointerup", onUp);
      dividerEl.addEventListener("pointercancel", onUp);
    });
    // Keyboard: arrows along the divider's axis, Shift for bigger steps.
    dividerEl.addEventListener("keydown", (ev) => {
      const back = axis === "col" ? "ArrowLeft" : "ArrowUp";
      const forward = axis === "col" ? "ArrowRight" : "ArrowDown";
      let next = null;
      const step = ev.shiftKey ? KEY_STEP_LARGE_PCT : KEY_STEP_PCT;
      if (ev.key === back) next = get() - step;
      else if (ev.key === forward) next = get() + step;
      else if (ev.key === "Home") next = MIN_PCT;
      else if (ev.key === "End") next = split.max();
      if (next === null) return;
      ev.preventDefault();
      ev.stopPropagation();
      set(next);
      apply();
      finish();
    });
  }

  for (const split of splits) attach(split);

  // The window or the console content may change size: re-check the limit.
  function reclamp() {
    const clamped = clampRight(rowTopRightPct);
    if (clamped !== rowTopRightPct) rowTopRightPct = clamped;
    apply();
  }
  window.addEventListener("resize", reclamp);
  if (minBottomRightEl && typeof ResizeObserver === "function") {
    new ResizeObserver(reclamp).observe(minBottomRightEl);
  }

  apply();
  // Layout is final only after fonts/styles settle.
  window.requestAnimationFrame(reclamp);
}
