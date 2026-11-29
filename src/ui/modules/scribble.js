// Scribble-to-erase: recognise a back-and-forth scratch-out drawn with the
// pen and find the strokes it covers. Points are normalized (0..1); all
// thresholds work in pixels of the displayed slide.

const REVERSAL_HYSTERESIS_PX = 4;
const MIN_REVERSALS = 4;
const MIN_EXTENT_PX = 15;
const BOX_PADDING_PX = 6;
const CONTAINED_FRACTION = 0.5;

function toPixels(points, width, height) {
  return points.map((point) => ({ x: point.x * width, y: point.y * height }));
}

function boundingBox(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const { x, y } of points) {
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  return { minX, minY, maxX, maxY };
}

/**
 * Direction changes along one axis. Wiggles under the hysteresis (at least
 * a quarter of the span on that axis) do not count, so hand drift is ignored.
 */
function countReversals(values, span) {
  const hysteresis = Math.max(REVERSAL_HYSTERESIS_PX, span / 4);
  let reversals = 0;
  let direction = 0;
  let extreme = values[0];
  for (const value of values.slice(1)) {
    if (direction >= 0 && value > extreme) {
      extreme = value;
      direction = 1;
    } else if (direction <= 0 && value < extreme) {
      extreme = value;
      direction = -1;
    } else if (Math.abs(value - extreme) >= hysteresis) {
      reversals += direction === 0 ? 0 : 1;
      direction = value > extreme ? 1 : -1;
      extreme = value;
    }
  }
  return reversals;
}

export function isScribble(points, width, height) {
  if (!points || points.length < 2 * MIN_REVERSALS) return false;
  const pixels = toPixels(points, width, height);
  const box = boundingBox(pixels);
  const spanX = box.maxX - box.minX;
  const spanY = box.maxY - box.minY;
  if (Math.max(spanX, spanY) < MIN_EXTENT_PX) return false;
  // Reversals must run along the longer axis: a scratch-out sweeps back and
  // forth across its whole extent. Handwriting such as "mmm" or "www" also
  // reverses often, but up and down while it advances along the longer axis.
  const horizontal = spanX >= spanY;
  const values = pixels.map((point) => (horizontal ? point.x : point.y));
  return countReversals(values, horizontal ? spanX : spanY) >= MIN_REVERSALS;
}

function orientation(a, b, c) {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function segmentsCross(a, b, c, d) {
  const d1 = orientation(c, d, a);
  const d2 = orientation(c, d, b);
  const d3 = orientation(a, b, c);
  const d4 = orientation(a, b, d);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function crossesPath(path, other) {
  for (let i = 1; i < other.length; i += 1) {
    for (let j = 1; j < path.length; j += 1) {
      if (segmentsCross(other[i - 1], other[i], path[j - 1], path[j])) return true;
    }
  }
  return false;
}

/** Ids of the strokes the scribble crosses or mostly covers. */
export function findScribbleTargets(scribble, strokes, width, height) {
  const path = toPixels(scribble.points, width, height);
  const box = boundingBox(path);
  const pad = BOX_PADDING_PX + (scribble.width ?? 0) / 2;
  const inside = ({ x, y }) =>
    x >= box.minX - pad && x <= box.maxX + pad && y >= box.minY - pad && y <= box.maxY + pad;
  const targets = [];
  for (const stroke of strokes) {
    if (stroke.id === scribble.id || !stroke.points?.length) continue;
    const pixels = toPixels(stroke.points, width, height);
    const own = boundingBox(pixels);
    const overlaps =
      own.maxX >= box.minX - pad && own.minX <= box.maxX + pad &&
      own.maxY >= box.minY - pad && own.minY <= box.maxY + pad;
    if (!overlaps) continue;
    // Sparse strokes (a fast straight line) may cross with no point inside.
    const contained = pixels.filter(inside).length;
    if (contained / pixels.length >= CONTAINED_FRACTION || crossesPath(path, pixels)) {
      targets.push(stroke.id);
    }
  }
  return targets;
}
