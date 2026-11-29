import { findScribbleTargets, isScribble } from "./scribble.js";

const GLOW_MS = 550;
const GLOW_COLOR = "#fde047";
// How long laser positions stay visible as a fading trail.
const TRAIL_MS = 320;
const LASER_RADIUS = 8;
const HIGHLIGHT_WIDTH = 22;
const HIGHLIGHT_ALPHA = 0.4;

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

/** The same colour with zero alpha, so gradients fade without tinting. */
function transparent(color) {
  const match = /^#([0-9a-f]{6})$/i.exec(color);
  if (!match) return "rgba(0,0,0,0)";
  const value = parseInt(match[1], 16);
  return `rgba(${value >> 16},${(value >> 8) & 255},${value & 255},0)`;
}

function drawStroke(ctx, stroke, width, height) {
  if (!stroke.points?.length) return;
  ctx.beginPath();
  ctx.moveTo(stroke.points[0].x * width, stroke.points[0].y * height);
  for (const point of stroke.points.slice(1)) {
    ctx.lineTo(point.x * width, point.y * height);
  }
  ctx.save();
  if (stroke.highlight) ctx.globalAlpha *= HIGHLIGHT_ALPHA;
  ctx.strokeStyle = stroke.color;
  ctx.lineWidth = stroke.width;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.stroke();
  ctx.restore();
}

export function createOverlay({
  canvas,
  overlay,
  interactive = false,
  getTool = () => "pen",
  getPenColor = () => "#2563eb",
  getHighlightColor = () => "#facc15",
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
  let frame = null;
  let activeStroke = null;
  let activePointerId = null;
  // Recent laser positions, oldest first: {x, y, t, color}.
  let trail = [];
  // Where the dot is drawn; it stays while the pointer rests.
  let laserHead = null;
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
    // Marker ink goes beneath pen ink so text stays readable.
    const strokes = getStrokes();
    const ordered = [
      ...strokes.filter((stroke) => stroke.highlight),
      ...strokes.filter((stroke) => !stroke.highlight),
    ];
    for (const stroke of ordered) {
      const start = glowing.get(stroke.id);
      if (start === undefined) drawStroke(context, stroke, width, height);
      else drawGlowingStroke(stroke, (now - start) / GLOW_MS, width, height);
    }
    drawLaser(now, width, height);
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

  // One animation loop for glow and laser trail; it stops when both are idle.
  function animating() {
    return glowing.size > 0 || trail.length > 0;
  }

  function animate() {
    frame = null;
    redraw();
    if (animating()) frame = window.requestAnimationFrame(animate);
  }

  function startAnimation() {
    if (frame === null) frame = window.requestAnimationFrame(animate);
  }

  /** Let the strokes glow and fade, then call `onDone` to remove them. */
  function flash(ids, onDone = () => {}) {
    const start = performance.now();
    for (const id of ids) glowing.set(id, start);
    startAnimation();
    window.setTimeout(() => {
      for (const id of ids) {
        if (glowing.get(id) === start) glowing.delete(id);
      }
      onDone();
      redraw();
    }, GLOW_MS);
  }

  // The trail is one tapered shape (filled once, so translucent pieces do
  // not overlap into beads), fading from transparent tail to the head.
  function drawTrail(now, width, height, color) {
    const points = trail.map((point) => ({
      x: point.x * width,
      y: point.y * height,
      life: Math.max(0, 1 - (now - point.t) / TRAIL_MS),
    }));
    if (points.length < 2) return;
    const left = [];
    const right = [];
    for (let i = 0; i < points.length; i += 1) {
      const prev = points[Math.max(0, i - 1)];
      const next = points[Math.min(points.length - 1, i + 1)];
      const dx = next.x - prev.x;
      const dy = next.y - prev.y;
      const length = Math.hypot(dx, dy) || 1;
      const half = (LASER_RADIUS - 1) * points[i].life;
      const nx = (-dy / length) * half;
      const ny = (dx / length) * half;
      left.push([points[i].x + nx, points[i].y + ny]);
      right.push([points[i].x - nx, points[i].y - ny]);
    }
    const tail = points[0];
    const head = points[points.length - 1];
    const gradient = context.createLinearGradient(tail.x, tail.y, head.x, head.y);
    gradient.addColorStop(0, transparent(color));
    gradient.addColorStop(1, color);
    context.beginPath();
    context.moveTo(left[0][0], left[0][1]);
    for (const [x, y] of left.slice(1)) context.lineTo(x, y);
    for (const [x, y] of right.reverse()) context.lineTo(x, y);
    context.closePath();
    context.globalAlpha = 0.7;
    context.fillStyle = gradient;
    context.shadowColor = color;
    context.shadowBlur = 10;
    context.fill();
  }

  // A tapering, fading trail behind the dot so movement is easy to follow.
  function drawLaser(now, width, height) {
    trail = trail.filter((point) => now - point.t < TRAIL_MS);
    if (trail.length === 0 && !laserHead) return;
    const color = (laserHead ?? trail[trail.length - 1]).color || "#2563eb";
    context.save();
    drawTrail(now, width, height, color);
    if (laserHead) {
      context.globalAlpha = 1;
      context.shadowColor = color;
      context.shadowBlur = 14;
      context.fillStyle = color;
      context.beginPath();
      context.arc(laserHead.x * width, laserHead.y * height, LASER_RADIUS, 0, Math.PI * 2);
      context.fill();
    }
    context.restore();
  }

  function setLaser(point) {
    if (!point || point.hidden) {
      // The dot goes; what is left of the trail fades out.
      laserHead = null;
    } else {
      laserHead = { x: point.x, y: point.y, t: performance.now(), color: point.color };
      trail.push(laserHead);
    }
    if (trail.length > 0) startAnimation();
    else redraw();
  }

  function beginStroke(event) {
    event.stopPropagation();
    const point = pointFromEvent(event, canvas);
    if (!point) return;
    if (getTool() === "laser") {
      // Touch has no hover: show the laser while the finger is down.
      event.preventDefault();
      onLaser(point);
      return;
    }
    // A second finger or the palm landing mid-stroke must not start ink.
    if (activeStroke) return;
    event?.preventDefault?.();
    overlay.setPointerCapture?.(event.pointerId);
    activePointerId = event.pointerId;
    if (getTool() === "eraser") {
      activeStroke = { erase: true, point };
      return;
    }
    const highlight = getTool() === "highlighter";
    activeStroke = {
      erase: false,
      stroke: {
        id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
        points: [point],
        color: highlight ? getHighlightColor() : getPenColor(),
        width: highlight ? HIGHLIGHT_WIDTH : 4,
        ...(highlight ? { highlight: true } : {}),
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
    if (
      getTool() === "laser" &&
      event?.pointerType &&
      event.pointerType !== "mouse" &&
      (event.type === "pointerup" || event.type === "pointercancel")
    ) {
      onLaser({ hidden: true });
    }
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
    if (stroke.highlight) return;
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