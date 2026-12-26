import { BLOCK_SIZE } from "./analytics.js";

// Project the X/Z plane with one camera snapshot. Coordinates are local to the
// overlay, which has the same origin as the iframe.
export function createProjection(camera, rect) {
  const m = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse).elements;
  const halfWidth = rect.width / 2, halfHeight = rect.height / 2;
  const centerX = rect.left + halfWidth, centerY = rect.top + halfHeight;
  const flat = Math.abs(m[3]) + Math.abs(m[11]) + Math.abs(m[2]) + Math.abs(m[10]) < 1e-12;
  return {
    x: 0, y: 0,
    axisAligned: flat && Math.abs(m[1]) + Math.abs(m[8]) < 1e-12,
    // On a flat map the whole X/Z plane moves by one screen-space offset.
    plane: flat && m[15] > 0 && Math.abs(m[14]) <= m[15] ? {
      xx: halfWidth * m[0] / m[15], xz: halfWidth * m[8] / m[15],
      yx: -halfHeight * m[1] / m[15], yz: -halfHeight * m[9] / m[15],
      x: centerX + halfWidth * m[12] / m[15], y: centerY - halfHeight * m[13] / m[15]
    } : null,
    project(x, z) {
      const w = m[3] * x + m[11] * z + m[15];
      const depth = m[2] * x + m[10] * z + m[14];
      if (w <= 0 || depth < -w || depth > w) return false;
      this.x = centerX + halfWidth * (m[0] * x + m[8] * z + m[12]) / w;
      this.y = centerY - halfHeight * (m[1] * x + m[9] * z + m[13]) / w;
      return true;
    }
  };
}

export function panOffset(previous, next, margin) {
  if (!previous || !next || !margin ||
      previous.xx !== next.xx || previous.xz !== next.xz ||
      previous.yx !== next.yx || previous.yz !== next.yz) return null;
  const x = next.x - previous.x, y = next.y - previous.y;
  if (Math.abs(x) > margin || Math.abs(y) > margin) return null;
  return { x, y };
}

function outside(view, bounds, offset, width, height) {
  // Reject only when all four corners lie beyond the same screen edge.
  let edges = 15;
  for (let i = 0; i < 4; i++) {
    if (!view.project(bounds[offset + (i & 1)], bounds[offset + 2 + (i >> 1)])) return false;
    const { x, y } = view;
    edges &= (x < -2 ? 1 : x > width + 2 ? 2 : 0) | (y < -2 ? 4 : y > height + 2 ? 8 : 0);
    if (!edges) return false;
  }
  return true;
}

// Keep marker positions until after the lines and selection have been drawn.
// One bit per screen pixel limits overdraw regardless of the period length.
export class Markers {
  seen = new Uint32Array(0);
  positions = new Float32Array(1024);
  edges = new Uint32Array(2 * 65536);

  reset(width, height) {
    this.width = width + 4;
    this.height = height + 4;
    this.length = 0;
    this.edges.fill(0);
    const words = Math.ceil(this.width * this.height / 32);
    if (this.seen.length !== words) this.seen = new Uint32Array(words);
    else this.seen.fill(0);
  }

  // A bounded cache of undirected segments on the pixel grid. Only matching
  // endpoints can suppress a line. Hash collisions just evict the old entry.
  repeatedEdge(a, b) {
    if (a < 0 || b < 0) return false;
    if (a === b) return true;
    const low = Math.min(a, b), high = Math.max(a, b);
    const slot = ((Math.imul(low, 0x9e3779b1) ^ Math.imul(high, 0x85ebca77)) >>> 16) * 2;
    if (this.edges[slot] === low && this.edges[slot + 1] === high) return true;
    this.edges[slot] = low;
    this.edges[slot + 1] = high;
    return false;
  }

  add(x, y) {
    const col = Math.floor(x) + 2, row = Math.floor(y) + 2;
    if (col < 0 || col >= this.width || row < 0 || row >= this.height) return -1;
    const pixel = row * this.width + col;
    const bit = 1 << (pixel & 31);
    if (this.seen[pixel >>> 5] & bit) return pixel;
    this.seen[pixel >>> 5] |= bit;
    if (this.length === this.positions.length) {
      const next = new Float32Array(this.length * 2);
      next.set(this.positions);
      this.positions = next;
    }
    this.positions[this.length++] = x;
    this.positions[this.length++] = y;
    return pixel;
  }

  draw(context) {
    context.fillStyle = "#ffb000";
    for (let i = 0; i < this.length; i += 2) {
      context.fillRect(Math.round(this.positions[i]) - 2, Math.round(this.positions[i + 1]) - 2, 4, 4);
    }
  }
}

export function drawTracks(context, view, tracks, markers, width, height) {
  markers.reset(width, height);
  context.strokeStyle = "#00d4ff";
  context.lineWidth = 2;
  context.beginPath();
  let lines = 0;
  for (const { coords, connected, bounds } of tracks) {
    let previous = false, drawing = false;
    let px, py, previousPixel;
    for (let i = 0; i < connected.length; i++) {
      if (i % BLOCK_SIZE === 0 && outside(view, bounds, 4 * (i / BLOCK_SIZE), width, height)) {
        i += BLOCK_SIZE - 1;
        previous = drawing = false;
        continue;
      }
      if (!view.project(coords[2 * i], coords[2 * i + 1])) {
        previous = drawing = false;
        continue;
      }
      const { x, y } = view;
      const pixel = markers.add(x, y);
      // Short edges lie under the 4px markers. Keep lines crossing the viewport
      // even if both endpoints are outside.
      if (!previous || !connected[i] ||
          (Math.abs(x - px) < 2 && Math.abs(y - py) < 2) ||
          (px < -1 && x < -1) || (px > width + 1 && x > width + 1) ||
          (py < -1 && y < -1) || (py > height + 1 && y > height + 1) ||
          markers.repeatedEdge(previousPixel, pixel)) {
        drawing = false;
      } else {
        if (!drawing) context.moveTo(px, py);
        context.lineTo(x, y);
        drawing = true;
        if (++lines === 256) {
          context.stroke();
          context.beginPath();
          drawing = false;
          lines = 0;
        }
      }
      previous = true;
      previousPixel = pixel;
      px = x;
      py = y;
    }
  }
  if (lines) context.stroke();
}

const HEAT_STEPS = 96;
const heatColors = Array.from({ length: HEAT_STEPS + 1 }, (_, level) => {
  const strength = level / HEAT_STEPS;
  const channel = value => Math.round(255 * Math.max(0, Math.min(1, value)));
  const red = channel(3 * strength - 1);
  const green = channel(Math.min(3 * strength, 3 - 3 * strength));
  const blue = channel(2 - 3 * strength);
  return `rgba(${red}, ${green}, ${blue}, ${0.3 + 0.6 * strength})`;
});

export function drawHeat(context, view, cells, maxCount, { size, width, height, ratio = 1 }) {
  // Snap shared edges to the same physical pixel to avoid seams at fractional zoom.
  const snap = value => Math.round(value * ratio) / ratio;
  let previousLevel = -1;
  for (let i = 0; i < cells.length; i += 3) {
    const x = cells[i] * size, z = cells[i + 1] * size;
    if (!view.project(x, z)) continue;
    const ax = view.x, ay = view.y;
    if (!view.project(x + size, z + size)) continue;
    const cx = view.x, cy = view.y;
    const level = Math.round(HEAT_STEPS * cells[i + 2] / maxCount);
    if (view.axisAligned) {
      if (Math.max(ax, cx) <= 0 || Math.min(ax, cx) >= width ||
          Math.max(ay, cy) <= 0 || Math.min(ay, cy) >= height) continue;
      if (level !== previousLevel) context.fillStyle = heatColors[level];
      if (Math.min(Math.abs(cx - ax), Math.abs(cy - ay)) * ratio < 1) {
        context.fillRect(ax, ay, cx - ax, cy - ay);
      } else {
        const left = snap(ax), top = snap(ay);
        context.fillRect(left, top, snap(cx) - left, snap(cy) - top);
      }
    } else {
      // A rotated or tilted camera projects a world square to a quadrilateral.
      if (!view.project(x + size, z)) continue;
      const bx = view.x, by = view.y;
      if (!view.project(x, z + size)) continue;
      const dx = view.x, dy = view.y;
      if (Math.max(ax, bx, cx, dx) <= 0 || Math.min(ax, bx, cx, dx) >= width ||
          Math.max(ay, by, cy, dy) <= 0 || Math.min(ay, by, cy, dy) >= height) continue;
      if (level !== previousLevel) context.fillStyle = heatColors[level];
      context.beginPath();
      context.moveTo(ax, ay);
      context.lineTo(bx, by);
      context.lineTo(cx, cy);
      context.lineTo(dx, dy);
      context.closePath();
      context.fill();
    }
    previousLevel = level;
  }
}
