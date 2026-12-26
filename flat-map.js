// The Pages build uses the same X/Z projection for the map, overlay and selection.
export function flatView(x, z, scale, width, height, margin = 0) {
  const left = width / 2 - x * scale + margin;
  const top = height / 2 - z * scale + margin;
  return {
    axisAligned: true,
    plane: { xx: scale, xz: 0, yx: 0, yz: scale, x: left, y: top },
    project(wx, wz) {
      this.x = left + wx * scale;
      this.y = top + wz * scale;
      return true;
    },
    world(px, py) {
      return { x: (px - left) / scale, z: (py - top) / scale };
    }
  };
}

export function visibleTiles(config, view, width, height) {
  const { tileSize, lodCount, lodFactor } = config;
  const scale = view.plane.xx;
  let level = 1, factor = 1;
  const across = Math.max(width / tileSize[0], height / tileSize[1]);
  while (level < lodCount && (factor * scale * lodFactor <= 2 || across > 6 * factor * scale)) {
    level++;
    factor *= lodFactor;
  }
  const w = tileSize[0] * factor, h = tileSize[1] * factor;
  const start = view.world(0, 0), end = view.world(width, height);
  const tiles = [];
  for (let x = Math.floor(start.x / w); x < Math.ceil(end.x / w); x++) {
    for (let z = Math.floor(start.z / h); z < Math.ceil(end.z / h); z++) {
      const url = `${config.tiles}/${level}/x${x}/z${z}.png`;
      view.project(x * w, z * h);
      const left = Math.round(view.x), top = Math.round(view.y);
      view.project((x + 1) * w, (z + 1) * h);
      tiles.push({ url, left, top, width: Math.round(view.x) - left, height: Math.round(view.y) - top });
    }
  }
  return tiles;
}

export function createFlatMap(canvas, config, onMove) {
  const ctx = canvas.getContext("2d", { alpha: false });
  const cache = new Map();
  const controls = document.querySelector("#mapControls");
  const message = document.querySelector("#tileStatus");
  controls.hidden = false;
  let [x, z] = config.startPos;
  let scale = 0.25, drag, pending, moved = false;
  const projection = margin => flatView(x, z, scale, canvas.clientWidth, canvas.clientHeight, margin);

  function redraw(cameraChanged = false) {
    moved ||= cameraChanged;
    if (pending) return;
    pending = requestAnimationFrame(() => {
      pending = null;
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      ctx.fillStyle = "#182331";
      ctx.fillRect(0, 0, width, height);
      ctx.imageSmoothingEnabled = scale < 1;
      const tiles = visibleTiles(config, projection(), width, height);
      let loaded = 0, failed = 0;
      for (const tile of tiles) {
        let image = cache.get(tile.url);
        if (!image) {
          image = new Image();
          image.referrerPolicy = "no-referrer";
          image.onload = image.onerror = () => redraw();
          image.src = tile.url;
        }
        cache.delete(tile.url);
        cache.set(tile.url, image);
        if (!image.complete) continue;
        if (!image.naturalWidth) {
          failed++;
          continue;
        }
        // BlueMap PNGs store colour above elevation, with one shared border pixel.
        ctx.drawImage(image, 0, 0, ...config.tileSize, tile.left, tile.top, tile.width, tile.height);
        loaded++;
      }
      while (cache.size > Math.max(24, tiles.length)) {
        const oldest = cache.keys().next().value;
        const image = cache.get(oldest);
        image.onload = image.onerror = null;
        cache.delete(oldest);
      }
      message.textContent = loaded ? "" : failed === tiles.length ? "Нет тайлов в этой области" : "Загрузка карты…";
      if (moved) onMove();
      moved = false;
    });
  }

  function clampScale(value) {
    // Limit requests even at the widest zoom or on maps with only one level.
    const [tw, th] = config.tileSize;
    const largest = config.lodFactor ** (config.lodCount - 1);
    const minScale = Math.max(canvas.clientWidth / tw, canvas.clientHeight / th) / (6 * largest);
    return Math.max(minScale, Math.min(16, value));
  }

  function update() {
    scale = clampScale(scale);
    x = Math.max(-32000, Math.min(32000, x));
    z = Math.max(-32000, Math.min(32000, z));
    redraw(true);
  }

  function zoom(factor, px = canvas.clientWidth / 2, py = canvas.clientHeight / 2) {
    const before = projection().world(px, py);
    scale = clampScale(scale * factor);
    const after = projection().world(px, py);
    x += before.x - after.x;
    z += before.z - after.z;
    update();
  }

  canvas.addEventListener("wheel", event => {
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.25 : 0.8, event.offsetX, event.offsetY);
  }, { passive: false });
  canvas.addEventListener("pointerdown", event => {
    if (event.button !== 0 || drag) return;
    canvas.setPointerCapture(event.pointerId);
    drag = { id: event.pointerId, x, z, px: event.clientX, py: event.clientY };
  });
  canvas.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    x = drag.x - (event.clientX - drag.px) / scale;
    z = drag.z - (event.clientY - drag.py) / scale;
    update();
  });
  canvas.addEventListener("lostpointercapture", () => { drag = null; });
  document.querySelector("#zoomIn").onclick = () => zoom(2);
  document.querySelector("#zoomOut").onclick = () => zoom(0.5);
  document.querySelector("#resetMap").onclick = () => {
    [x, z] = config.startPos;
    scale = 0.25;
    update();
  };
  new ResizeObserver(update).observe(canvas);
  update();
  return { projection };
}
