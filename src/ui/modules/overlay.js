import { findScribbleTargets, isScribble } from "./scribble.js";

const GLOW_MS = 550;
const GLOW_COLOR = "#fde047";

function clamp(value) {
  return Math.max(0, Math.min(1, value));
}

function pointFromEvent(event, canvas) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  return {
    x: clamp((event.clientX - rect.left) / rect.width),
    y: clamp((event.clientY - rect.top) / rect.height),
  };
}

function drawStroke(ctx, stroke, width, height) {
  if (!stroke.points?.length) return;
  ctx.beginPath();
  ctx.moveTo(stroke.points[0].x * width, stroke.points[0].y * height);
  for (const point of stroke.points.slice(1)) {
    ctx.lineTo(point.x * width, point.y * height);
  }
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke();
}

export function createOverlay({
  canvas,
  overlay,
  interactive = false,
  getTool = () => "pen",
  getPenColor = () => "#2563eb",
  getStrokes = () => [],
  onStroke = () => {},
  onErase = () => {},
  onLaser = () => {},
  onScribbleErase = () => {},
  onStrokeEnd = () => {},
}) {
  const context = overlay.getContext("2d");
  // Stroke id → glow start time, for strokes about to be erased.
  const glowing = new Map();
  let glowFrame = null;
  let activeStroke = null;
  let activePointerId = null;
  let laser = null;
  let acceptsPointer = false;

  function resize() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (width <= 0 || height <= 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    overlay.width = Math.floor(width * dpr);
    overlay.height = Math.floor(height * dpr);
    overlay.style.width = `${width}px`;
    overlay.style.height = `${height}px`;
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    redraw();
  }

  function redraw() {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    context.clearRect(0, 0, width, height);
    const now = performance.now();
    for (const stroke of getStrokes()) {
      const start = glowing.get(stroke.id);
      if (start === undefined) drawStroke(context, stroke, width, height);
      else drawGlowingStroke(stroke, (now - start) / GLOW_MS, width, height);
    }
    if (laser) drawLaser(laser);
  }

  // Bright halo that pulses once while the stroke fades out.
  function drawGlowingStroke(stroke, progress, width, height) {
    const t = Math.min(1, Math.max(0, progress));
    context.save();
    context.globalAlpha = 1 - t * t;
    context.shadowColor = GLOW_COLOR;
    context.shadowBlur = 10 + 14 * Math.sin(Math.PI * Math.min(1, t * 1.6));
    drawStroke(context, { ...stroke, width: stroke.width + 6, color: GLOW_COLOR }, width, height);
    context.shadowBlur = 0;
    drawStroke(context, { ...stroke, color: "#ffffff" }, width, height);
    context.restore();
  }

  function animateGlow() {
    glowFrame = null;
    redraw();
    if (glowing.size > 0) glowFrame = window.requestAnimationFrame(animateGlow);
  }

  /** Let the strokes glow and fade, then call `onDone` to remove them. */
  function flash(ids, onDone = () => {}) {
    const start = performance.now();
    for (const id of ids) glowing.set(id, start);
    if (glowFrame === null) glowFrame = window.requestAnimationFrame(animateGlow);
    window.setTimeout(() => {
      for (const id of ids) {
        if (glowing.get(id) === start) glowing.delete(id);
      }
      onDone();
      redraw();
    }, GLOW_MS);
  }

  function drawLaser(point) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    context.beginPath();
    context.arc(point.x * width, point.y * height, 8, 0, Math.PI * 2);
    context.fillStyle = point.color || "#2563eb";
    context.shadowColor = point.color || "#2563eb";
    context.shadowBlur = 12;
    context.fill();
    context.shadowBlur = 0;
  }

  function setLaser(point) {
    laser = point && !point.hidden ? point : null;
    redraw();
  }

  function beginStroke(event) {
    event.stopPropagation();
    if (getTool() === "laser") return;
    const point = pointFromEvent(event, canvas);
    if (!point) return;
    if (activeStroke) return;
    event?.preventDefault?.();
    overlay.setPointerCapture?.(event.pointerId);
    activePointerId = event.pointerId;
    if (getTool() === "eraser") {
      activeStroke = { erase: true, point };
      return;
    }
    activeStroke = {
      erase: false,
      stroke: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        points: [point],
        color: getPenColor(),
        width: 4,
      },
    };
    onStroke(activeStroke.stroke);
  }

  function moveStroke(event) {
    event.stopPropagation();
    const point = pointFromEvent(event, canvas);
    if (!point) return;
    if (getTool() === "laser") {
      onLaser(point);
      return;
    }
    if (!activeStroke) return;
    event.preventDefault();
    if (activeStroke.erase) {
      activeStroke.point = point;
      const match = getStrokes().find((stroke) =>
        stroke.points.some(
          (candidate) =>
            Math.hypot(candidate.x - point.x, candidate.y - point.y) < 0.025,
        ),
      );
      if (match) onErase(match.id);
      return;
    }
    activeStroke.stroke.points.push(point);
    onStroke(activeStroke.stroke);
  }

  function endStroke(event) {
    event?.stopPropagation?.();
    if (!activeStroke) return;
    if (
      event?.pointerId !== undefined &&
      activePointerId !== null &&
      event.pointerId !== activePointerId
    ) {
      return;
    }
    event?.preventDefault?.();
    if (
      event?.pointerId !== undefined &&
      overlay.hasPointerCapture?.(event.pointerId)
    ) {
      overlay.releasePointerCapture(event.pointerId);
    }
    const finished = activeStroke;
    activeStroke = null;
    activePointerId = null;
    if (!finished.erase) detectScribble(finished.stroke);
    onStrokeEnd();
  }

  // A scratch-out over existing ink erases it; anywhere else it stays ink.
  function detectScribble(stroke) {
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!isScribble(stroke.points, width, height)) return;
    const targets = findScribbleTargets(stroke, getStrokes(), width, height);
    if (targets.length > 0) onScribbleErase(stroke.id, targets);
  }

  function leave() {
    if (getTool() === "laser") onLaser({ hidden: true });
  }

  function setInteractive(value) {
    if (!value) endStroke();
    acceptsPointer = value;
    overlay.style.pointerEvents = acceptsPointer ? "auto" : "none";
  }

  if (interactive) {
    overlay.addEventListener("pointerdown", beginStroke);
    overlay.addEventListener("pointermove", moveStroke);
    overlay.addEventListener("pointerup", endStroke);
    overlay.addEventListener("pointercancel", endStroke);
    overlay.addEventListener("lostpointercapture", endStroke);
    overlay.addEventListener("pointerleave", leave);
    window.addEventListener("pointerup", endStroke);
    window.addEventListener("pointercancel", endStroke);
    window.addEventListener("blur", endStroke);
    window.addEventListener("pagehide", endStroke);
    document.addEventListener("visibilitychange", endStroke);
  }

  setInteractive(interactive);

  return {
    resize,
    redraw,
    setLaser,
    setInteractive,
    flash,
    isDrawing: () => activeStroke !== null,
  };
}