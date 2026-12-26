// Fixed-size pages avoid copying a player's entire history as new days arrive.
const PAGE_SIZE = 1024;
export const BLOCK_SIZE = 128;

function createPage(capacity) {
  return {
    time: new Float64Array(capacity),
    x: new Int16Array(capacity),
    z: new Int16Array(capacity),
    length: 0
  };
}

// Include both adjacent points so skipping a block cannot hide an edge
// crossing the viewport at a block boundary.
function blockBounds(coords, count) {
  const bounds = new Int16Array(4 * Math.ceil(count / BLOCK_SIZE));
  for (let start = 0, k = 0; start < count; start += BLOCK_SIZE) {
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    const end = Math.min(count, start + BLOCK_SIZE + 1);
    for (let i = Math.max(0, start - 1); i < end; i++) {
      const x = coords[i * 2], z = coords[i * 2 + 1];
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, z);
      bottom = Math.max(bottom, z);
    }
    bounds[k++] = left;
    bounds[k++] = right;
    bounds[k++] = top;
    bounds[k++] = bottom;
  }
  return bounds;
}

export class Track {
  pages = [];
  length = 0;
  ordered = true;
  lastTime = -Infinity;

  add(t, x, z) {
    const i = this.length % PAGE_SIZE;
    if (i === 0) this.pages.push(createPage(this.length ? PAGE_SIZE : 32));
    let page = this.pages[this.pages.length - 1];
    // Occasional visitors should not reserve a full page.
    if (i === page.time.length) {
      const larger = createPage(i * 2);
      larger.time.set(page.time);
      larger.x.set(page.x);
      larger.z.set(page.z);
      larger.length = i;
      this.pages[0] = larger;
      page = larger;
    }
    page.time[i] = t;
    page.x[i] = x;
    page.z[i] = z;
    page.length++;
    this.length++;
    if (t < this.lastTime) this.ordered = false;
    this.lastTime = t;
  }

  // Normally the parser appends in time order. Only sort indices for late samples.
  sortedIndices() {
    if (this.ordered) return null;
    const time = i => this.pages[Math.floor(i / PAGE_SIZE)].time[i % PAGE_SIZE];
    const indices = new Uint32Array(this.length);
    for (let i = 0; i < indices.length; i++) indices[i] = i;
    return indices.sort((a, b) => time(a) - time(b));
  }

  geometry(maxSpeed) {
    const order = this.sortedIndices();
    const coords = new Int16Array(this.length * 2);
    const connected = new Uint8Array(this.length);
    let count = 0;
    let lastX, lastZ, lastTime;
    for (let i = 0; i < this.length; i++) {
      const index = order ? order[i] : i;
      const page = this.pages[Math.floor(index / PAGE_SIZE)];
      const offset = index % PAGE_SIZE;
      const x = page.x[offset], z = page.z[offset], time = page.time[offset];
      // A stationary player has one marker, but speed uses the last observation.
      if (x !== lastX || z !== lastZ) {
        const seconds = count ? (time - lastTime) / 1000 : 0;
        if (seconds > 0 && Math.hypot(x - lastX, z - lastZ) / seconds <= maxSpeed) {
          connected[count] = 1;
        }
        coords[2 * count] = x;
        coords[2 * count + 1] = z;
        count++;
        lastX = x;
        lastZ = z;
      }
      lastTime = time;
    }
    const bounds = blockBounds(coords, count);
    if (count === this.length) return { coords, connected, bounds };
    return { coords: coords.slice(0, 2 * count), connected: connected.slice(0, count), bounds };
  }
}

export function inBounds(tracks, { west, east, south, north }) {
  const players = [];
  let count = 0;
  for (const [name, track] of tracks) {
    let hits = 0, first = Infinity, last = -Infinity;
    for (const { length, x, z, time } of track.pages) {
      for (let i = 0; i < length; i++) {
        if (x[i] < west || x[i] > east || z[i] < south || z[i] > north) continue;
        hits++;
        first = Math.min(first, time[i]);
        last = Math.max(last, time[i]);
      }
    }
    if (hits) players.push({ name, count: hits, dwellMs: last - first });
    count += hits;
  }
  players.sort((a, b) => b.count - a.count);
  return { count, players: players.slice(0, 20) };
}

export function heatmap(tracks, { size, player }) {
  if (!Number.isInteger(size) || size < 16 || size > 1024 || size % 16 !== 0) {
    throw new Error("Сторона квадрата должна быть кратна 16 и составлять от 16 до 1024 блоков");
  }
  // Coordinates are bounded to ±32000. Pack signed cell indices into one numeric key.
  const bins = new Map();
  let maxCount = 0;
  for (const [name, track] of tracks) {
    if (player && name !== player) continue;
    for (const { length, x, z } of track.pages) {
      for (let i = 0; i < length; i++) {
        const key = Math.floor(x[i] / size) * 65536 + Math.floor(z[i] / size);
        const count = (bins.get(key) || 0) + 1;
        bins.set(key, count);
        if (count > maxCount) maxCount = count;
      }
    }
  }
  // Send only occupied cells as (gx, gz, count) triples.
  const cells = new Int32Array(3 * bins.size);
  let i = 0;
  for (const [key, count] of bins) {
    const gx = Math.round(key / 65536);
    cells[i++] = gx;
    cells[i++] = key - gx * 65536;
    cells[i++] = count;
  }
  return { cells, maxCount };
}
