// Scales the presenter console to the space it gets. The content is laid out
// at its natural size, then zoomed (CSS `zoom`) by the largest factor that
// still fits the console's width and height. Making the right column wider
// or dragging its row divider up therefore makes every control larger.
//
// The content is absolutely positioned inside the console, so it never
// pushes the grid track: resizable-layout.js asks `minHeight()` instead to
// keep the console at least as tall as the unscaled content.

export function createConsoleScale({
  container,
  content,
  minScale = 1,
  maxScale = 2,
  // Stacked layout (narrow windows): the console height follows its
  // content, so only the width limits it; stay moderate there.
  stackedMaxScale = 1.3,
  isStacked = () => false,
  onFit,
}) {
  let scale = 1;
  let naturalHeight = 0;
  let idealHeight = 0;
  let padY = 0;
  let fitting = false;

  function measure(width) {
    content.style.width = width === null ? "max-content" : `${width}px`;
    return { width: content.offsetWidth, height: content.offsetHeight };
  }

  function fit() {
    if (fitting) return;
    fitting = true;
    const style = window.getComputedStyle(container);
    const padX = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    padY = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    const stacked = isStacked();
    content.style.zoom = "1";
    content.style.height = "auto";
    if (stacked) container.style.height = "";

    const availW = Math.max(0, container.clientWidth - padX);
    const preferred = measure(null).width || 1;
    // Unscaled content at the full width: the console's minimum height.
    naturalHeight = measure(availW).height;
    // Smallest console height at which the controls reach the largest scale.
    idealHeight = measure(availW / maxScale).height * maxScale;

    let next = Math.min(stacked ? stackedMaxScale : maxScale, availW / preferred);
    if (!stacked) {
      const availH = Math.max(0, container.clientHeight - padY);
      next = Math.min(next, availH / Math.max(1, measure(availW / Math.max(next, minScale)).height));
    }
    scale = Math.max(minScale, next);

    const width = availW / scale;
    const height = measure(width).height;
    content.style.zoom = String(scale);
    if (stacked) {
      container.style.height = `${Math.ceil(height * scale + padY)}px`;
    } else {
      // Fill the console so the slide controls sit at its bottom.
      const availH = Math.max(0, container.clientHeight - padY);
      content.style.height = `${Math.max(height, availH / scale)}px`;
    }
    fitting = false;
    onFit?.();
  }

  let frame = 0;
  function schedule() {
    if (frame) return;
    frame = window.requestAnimationFrame(() => {
      frame = 0;
      fit();
    });
  }

  if (typeof ResizeObserver === "function") new ResizeObserver(schedule).observe(container);
  // Buttons that appear later (← All PDFs, Stop, Update) change the content.
  new MutationObserver(schedule).observe(content, {
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "hidden"],
  });
  window.addEventListener("resize", schedule);
  document.fonts?.ready.then(schedule);
  fit();

  return {
    fit,
    scale: () => scale,
    // Height the console needs so the unscaled content is not cut off.
    idealHeight: () => Math.ceil(idealHeight + padY),
    minHeight: () => Math.ceil(naturalHeight + padY),
  };
}
