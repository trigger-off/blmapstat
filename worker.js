import { Track, heatmap, inBounds } from "./analytics.js";

const tracks = new Map();

async function readDay(url, start, end) {
  const response = await fetch(url);
  if (response.status === 404) return 0;
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);

  let count = 0;
  function consume(line) {
    if (!line) return;
    let p;
    try { p = JSON.parse(line); } catch { return; }
    if (!p || !Number.isFinite(p.t) || p.t < start || p.t > end ||
        typeof p.n !== "string" || !Number.isInteger(p.x) || !Number.isInteger(p.z) ||
        Math.abs(p.x) > 32000 || Math.abs(p.z) > 32000) return;
    let track = tracks.get(p.n);
    if (!track) {
      track = new Track();
      tracks.set(p.n, track);
    }
    track.add(p.t, p.x, p.z);
    count++;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let remainder = "";
  while (true) {
    const { done, value } = await reader.read();
    const text = remainder + decoder.decode(value, { stream: !done });
    let offset = 0;
    for (let newline; (newline = text.indexOf("\n", offset)) !== -1; offset = newline + 1) {
      consume(text.slice(offset, newline));
    }
    remainder = text.slice(offset);
    if (done) break;
  }
  consume(remainder);
  return count;
}

async function load({ start, end, maxSpeed }) {
  tracks.clear();
  const response = await fetch("./api/dates.json", { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const first = new Date(start).toISOString().slice(0, 10);
  const last = new Date(end).toISOString().slice(0, 10);
  let count = 0;
  for (const day of await response.json()) {
    if (day < first || day > last) continue;
    count += await readDay(`./data/data_${day}.jsonl`, start, end);
  }
  const geometry = [];
  for (const [name, track] of tracks) {
    geometry.push({ name, ...track.geometry(maxSpeed) });
  }
  return { count, tracks: geometry };
}

self.onmessage = async ({ data: { id, type, payload } }) => {
  try {
    if (type === "load") {
      const result = await load(payload);
      const buffers = result.tracks.flatMap(track => [track.coords.buffer, track.connected.buffer, track.bounds.buffer]);
      self.postMessage({ id, ...result }, buffers);
    } else if (type === "bbox") {
      self.postMessage({ id, ...inBounds(tracks, payload) });
    } else if (type === "heat") {
      const result = heatmap(tracks, payload);
      self.postMessage({ id, ...result }, [result.cells.buffer]);
    }
  } catch (error) {
    if (type === "load") tracks.clear();
    self.postMessage({ id, error: error.message });
  }
};
