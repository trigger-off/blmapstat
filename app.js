import { createFlatMap } from "./flat-map.js";
import { createProjection, drawHeat, drawTracks, Markers, panOffset } from "./render.js";

const visualizerConfig = await fetch("./api/config.json", { cache: "no-store" }).then((response) => {
  if (!response.ok) throw new Error(`Visualizer config request failed: ${response.status}`);
  return response.json();
}).catch(error => {
  document.querySelector("#preloadMessage").textContent = "Не удалось загрузить конфигурацию визуализатора.";
  throw error;
});
let frame = document.querySelector("#mapFrame");
let flatMap = null;
if (visualizerConfig.flatMap) {
  const canvas = document.createElement("canvas");
  canvas.id = frame.id;
  canvas.setAttribute("aria-label", frame.title);
  frame.replaceWith(canvas);
  frame = canvas;
}
const overlay = document.querySelector("#mapOverlay");
const context = overlay.getContext("2d");
const selectionOverlay = document.querySelector("#selectionOverlay");
const status = document.querySelector("#status");
const preloadScreen = document.querySelector("#mapPreload");
const preloadMessage = document.querySelector("#preloadMessage");
const preloadProgress = document.querySelector("#preloadProgress");
const openMapButton = document.querySelector("#openMapButton");
const overlayToggle = document.querySelector("#overlayToggle");
const overlayOpacity = document.querySelector("#overlayOpacity");
const overlayOpacityValue = document.querySelector("#overlayOpacityValue");
const heatCellSize = document.querySelector("#heatCellSize");
const heatCellSizeValue = document.querySelector("#heatCellSizeValue");
const pointsWorker = new Worker("./worker.js", { type: "module" });
const pending = new Map();
let requestId = 0;
const tracks = new Map();
let markers = new Markers();
let loading = false;
let heatTimer;
let bboxRequest = 0;
let cameraFrame = 0;
let margin = 0;
let renderedPlane = null;
let selectionStart = null;
let selectionBox = null;
let selectedBounds = null;
let heatBins = [];
let heatMaxCount = 1;
let overlayEnabled = true;
let heatRequest = 0;

function callWorker(type, payload) {
  const id = ++requestId;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    pointsWorker.postMessage({ id, type, payload });
  });
}

pointsWorker.onmessage = ({ data }) => {
  const resolve = pending.get(data.id);
  if (!resolve) return;
  pending.delete(data.id);
  resolve(data);
};
pointsWorker.onerror = ({ message }) => {
  for (const resolve of pending.values()) resolve({ error: message });
  pending.clear();
  status.textContent = `Ошибка обработки данных: ${message}`;
};

function mapApp() {
  try {
    return frame.contentWindow?.bluemap || null;
  } catch {
    return null;
  }
}

function updateFrameReady() {
  const bluemap = mapApp();
  const viewer = bluemap?.mapViewer;
  const loaded = viewer?.data?.mapState === "loaded";
  if (loaded) {
    if (!viewer.analyticsFlatViewSet && viewer.map?.data?.flatView) {
      viewer.analyticsFlatViewSet = true;
      bluemap.setFlatView(0, 5);
    }
    preloadProgress.value = 1;
    preloadProgress.max = 1;
    preloadMessage.textContent = "Карта BlueMap загружена.";
    preloadScreen.hidden = true;
    scheduleOverlayRedraw();
    return true;
  }
  return false;
}

function scheduleOverlayRedraw() {
  if (cameraFrame) return;
  cameraFrame = requestAnimationFrame(() => {
    cameraFrame = 0;
    drawAnalyticsOverlay();
  });
}

function resizeOverlay(padding = margin) {
  margin = padding;
  renderedPlane = null;
  const rect = frame.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const width = rect.width + 2 * margin, height = rect.height + 2 * margin;
  overlay.style.left = overlay.style.top = `-${margin}px`;
  overlay.style.width = `${width}px`;
  overlay.style.height = `${height}px`;
  const pixelWidth = Math.round(width * ratio), pixelHeight = Math.round(height * ratio);
  if (overlay.width !== pixelWidth) overlay.width = pixelWidth;
  if (overlay.height !== pixelHeight) overlay.height = pixelHeight;
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  scheduleOverlayRedraw();
}

if (visualizerConfig.flatMap) {
  preloadScreen.hidden = true;
  flatMap = createFlatMap(frame, visualizerConfig.flatMap, () => {
    if (!cameraFrame) drawAnalyticsOverlay(true);
  });
} else {
  frame.addEventListener("load", () => {
    preloadMessage.textContent = "Ждём, пока BlueMap завершит загрузку тайлов…";
    const started = Date.now();
    const poll = () => {
      if (updateFrameReady()) return;
      if (Date.now() - started > 30000) {
        preloadMessage.textContent = "Карта загружается дольше обычного. Можно продолжить ожидание.";
        openMapButton.hidden = false;
        return;
      }
      setTimeout(poll, 250);
    };
    poll();
    startCameraPolling();
  });
  frame.src = `./bluemap/#${encodeURIComponent(visualizerConfig.mapId)}`;

  openMapButton.addEventListener("click", () => {
    preloadScreen.hidden = true;
  });
}

function startCameraPolling() {
  const previousMatrices = new Float64Array(32);
  let previousCanvasRect = null;
  const poll = () => {
    const viewer = mapApp()?.mapViewer;
    const camera = viewer?.camera;
    const matrices = [camera?.matrixWorld?.elements, camera?.projectionMatrix?.elements];
    const canvasRect = viewer?.renderer?.domElement?.getBoundingClientRect();
    if (matrices.every(Boolean) && canvasRect) {
      let viewChanged = !previousCanvasRect;
      let matrixIndex = 0;
      for (const matrix of matrices) {
        for (const value of matrix) {
          if (value !== previousMatrices[matrixIndex]) viewChanged = true;
          matrixIndex++;
        }
      }
      viewChanged = viewChanged ||
        canvasRect.left !== previousCanvasRect.left ||
        canvasRect.top !== previousCanvasRect.top ||
        canvasRect.width !== previousCanvasRect.width ||
        canvasRect.height !== previousCanvasRect.height;
      if (viewChanged) {
        previousMatrices.set(matrices[0], 0);
        previousMatrices.set(matrices[1], 16);
        previousCanvasRect = {
          left: canvasRect.left,
          top: canvasRect.top,
          width: canvasRect.width,
          height: canvasRect.height
        };
        const cameraOnly = !cameraFrame;
        if (cameraFrame) {
          cancelAnimationFrame(cameraFrame);
          cameraFrame = 0;
        }
        drawAnalyticsOverlay(cameraOnly);
      }
    }
    if (viewer?.data?.mapState !== "loaded") updateFrameReady();
    requestAnimationFrame(poll);
  };
  requestAnimationFrame(poll);
}

window.addEventListener("resize", () => resizeOverlay());
new ResizeObserver(() => resizeOverlay()).observe(frame);
resizeOverlay();

const dateFrom = document.querySelector("#dateFrom");
const dateTo = document.querySelector("#dateTo");
const playerSelect = document.querySelector("#playerSelect");
const heatmapToggle = document.querySelector("#heatmapToggle");
const trajectoryToggle = document.querySelector("#trajectoryToggle");
const bboxButton = document.querySelector("#bboxButton");
const bboxStats = document.querySelector("#bboxStats");

function formatLocalDateTime(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

// A published snapshot may be much older than the visitor's current day.
const dayMs = 86400000;
const initialEnd = visualizerConfig.latestDay
  ? Date.parse(visualizerConfig.latestDay + "T00:00:00Z") + dayMs
  : Date.now();
dateTo.value = formatLocalDateTime(new Date(initialEnd));
dateFrom.value = formatLocalDateTime(new Date(initialEnd - dayMs));

async function loadPeriod() {
  if (!dateFrom.value || !dateTo.value || dateFrom.value > dateTo.value) {
    status.textContent = "Укажите корректный диапазон дат";
    return;
  }
  const loadButton = document.querySelector("#loadButton");
  loadButton.disabled = bboxButton.disabled = true;
  status.textContent = "Загрузка данных...";
  const start = new Date(dateFrom.value).getTime();
  const end = new Date(dateTo.value).getTime();
  loading = true;
  tracks.clear();
  markers = new Markers();
  selectionOverlay.classList.remove("active");
  selectionBox?.remove();
  selectionBox = selectionStart = null;
  selectedBounds = null;
  bboxRequest++;
  bboxStats.replaceChildren();
  playerSelect.replaceChildren(new Option("Все игроки", ""));
  resetHeatmap();
  scheduleOverlayRedraw();

  try {
    const result = await callWorker("load", {
      start, end, maxSpeed: visualizerConfig.maxTeleportSpeedBlocksPerSecond
    });
    if (result.error) throw new Error(result.error);
    for (const track of result.tracks) tracks.set(track.name, track);
    // Reserve a small border only for long histories. Keep its physical size
    // bounded on high-DPI displays and reuse the same canvas for panning.
    const padding = result.count >= 100000 ? Math.floor(128 / (window.devicePixelRatio || 1)) : 0;
    if (padding !== margin) resizeOverlay(padding);
    const options = document.createDocumentFragment();
    for (const name of [...tracks.keys()].sort()) options.append(new Option(name, name));
    playerSelect.append(options);
    status.textContent = `Загружено точек: ${result.count}`;
  } catch (error) {
    status.textContent = `Ошибка загрузки: ${error.message}`;
  } finally {
    loadButton.disabled = bboxButton.disabled = false;
    loading = false;
    refreshHeatmap();
  }
}

function resetHeatmap() {
  clearTimeout(heatTimer);
  heatRequest++;
  heatBins = [];
  heatMaxCount = 1;
}

function refreshHeatmap(delay = 0) {
  resetHeatmap();
  scheduleOverlayRedraw();
  if (loading || !tracks.size || !heatmapToggle.checked) return;
  const currentRequest = heatRequest;
  heatTimer = setTimeout(async () => {
    const result = await callWorker("heat", {
      player: playerSelect.value, size: Number(heatCellSize.value)
    });
    if (currentRequest !== heatRequest) return;
    if (result.error) {
      status.textContent = `Ошибка тепловой карты: ${result.error}`;
      return;
    }
    heatBins = result.cells;
    heatMaxCount = result.maxCount || 1;
    scheduleOverlayRedraw();
  }, delay);
}

function drawAnalyticsOverlay(cameraOnly = false) {
  const width = overlay.clientWidth;
  const height = overlay.clientHeight;
  const viewer = mapApp()?.mapViewer;
  const canvas = viewer?.renderer?.domElement;
  let view;
  if (overlayEnabled && (tracks.size || selectedBounds) && flatMap) {
    view = flatMap.projection(margin);
  } else if (overlayEnabled && (tracks.size || selectedBounds) && viewer?.camera && canvas) {
    const rect = canvas.getBoundingClientRect();
    view = createProjection(viewer.camera, {
      left: rect.left + margin, top: rect.top + margin, width: rect.width, height: rect.height
    });
  }
  if (view) {
    const offset = cameraOnly && panOffset(renderedPlane, view.plane, margin);
    if (offset) {
      overlay.style.transform = `translate3d(${offset.x}px, ${offset.y}px, 0)`;
      return;
    }
  }
  overlay.style.transform = "";
  renderedPlane = view?.plane;
  context.clearRect(0, 0, width, height);
  if (!view) return;
  context.save();
  context.globalAlpha = Number(overlayOpacity.value) / 100;
  if (heatmapToggle.checked) {
    drawHeat(context, view, heatBins, heatMaxCount, {
      ratio: window.devicePixelRatio || 1, size: Number(heatCellSize.value), width, height
    });
  }

  if (trajectoryToggle.checked) {
    const player = playerSelect.value;
    const visible = player ? [tracks.get(player)] : tracks.values();
    drawTracks(context, view, visible, markers, width, height);
  }

  if (selectedBounds) {
    const { west, east, south, north } = selectedBounds;
    const corners = [[west, south], [east, south], [east, north], [west, north]];
    context.beginPath();
    if (corners.every(([x, z], i) => {
      if (!view.project(x, z)) return false;
      if (i === 0) context.moveTo(view.x, view.y);
      else context.lineTo(view.x, view.y);
      return true;
    })) {
      context.closePath();
      context.fillStyle = "rgba(255, 204, 0, 0.12)";
      context.strokeStyle = "#ffcc00";
      context.lineWidth = 2;
      context.fill();
      context.stroke();
    }
  }

  if (trajectoryToggle.checked) markers.draw(context);
  context.restore();
}

function startSelection() {
  selectionOverlay.classList.add("active");
  status.textContent = "Протяните прямоугольник по карте";
}

selectionOverlay.addEventListener("pointerdown", (event) => {
  if (!selectionOverlay.classList.contains("active")) return;
  selectionStart = { x: event.clientX, y: event.clientY };
  selectionBox = document.createElement("div");
  selectionBox.className = "selection-box";
  selectionOverlay.append(selectionBox);
  selectionOverlay.setPointerCapture(event.pointerId);
});

selectionOverlay.addEventListener("pointermove", (event) => {
  if (!selectionStart || !selectionBox) return;
  const left = Math.min(selectionStart.x, event.clientX);
  const top = Math.min(selectionStart.y, event.clientY);
  selectionBox.style.left = `${left}px`;
  selectionBox.style.top = `${top}px`;
  selectionBox.style.width = `${Math.abs(event.clientX - selectionStart.x)}px`;
  selectionBox.style.height = `${Math.abs(event.clientY - selectionStart.y)}px`;
});

selectionOverlay.addEventListener("pointerup", async (event) => {
  if (!selectionStart) return;
  selectionOverlay.classList.remove("active");
  if (selectionBox) selectionBox.remove();
  selectionBox = null;
  const start = selectionStart;
  selectionStart = null;
  const first = screenToWorld(start.x, start.y);
  const second = screenToWorld(event.clientX, event.clientY);
  if (!first || !second) {
    status.textContent = "Не удалось получить координаты карты. Проверьте, что BlueMap загружена.";
    return;
  }

  selectedBounds = {
    west: Math.min(first.x, second.x),
    east: Math.max(first.x, second.x),
    north: Math.max(first.z, second.z),
    south: Math.min(first.z, second.z)
  };
  const request = ++bboxRequest;
  const result = await callWorker("bbox", selectedBounds);
  if (request !== bboxRequest) return;
  if (result.error) {
    status.textContent = `Ошибка поиска в области: ${result.error}`;
    return;
  }
  bboxStats.innerHTML = `<b>В зоне: ${result.count} точек</b><br>` +
    result.players.map((player) =>
      `${escapeHtml(player.name)} — ${player.count} т., ~${Math.round(player.dwellMs / 60000)} мин`
    ).join("<br>");
  status.textContent = "Область рассчитана по координатам карты";
  scheduleOverlayRedraw();
});

function screenToWorld(clientX, clientY) {
  if (flatMap) {
    const rect = frame.getBoundingClientRect();
    return flatMap.projection().world(clientX - rect.left, clientY - rect.top);
  }
  const bluemap = mapApp();
  const camera = bluemap?.mapViewer?.camera;
  const THREE = frame.contentWindow?.BlueMap?.Three;
  if (!camera || !THREE?.Vector3) return null;
  const canvas = bluemap.mapViewer.renderer?.domElement;
  const canvasRect = canvas?.getBoundingClientRect();
  const frameRect = frame.getBoundingClientRect();
  if (!canvasRect || canvasRect.width === 0 || canvasRect.height === 0) return null;
  const x = ((clientX - frameRect.left - canvasRect.left) / canvasRect.width) * 2 - 1;
  const y = -((clientY - frameRect.top - canvasRect.top) / canvasRect.height) * 2 + 1;
  const near = new THREE.Vector3(x, y, -1).unproject(camera);
  const far = new THREE.Vector3(x, y, 1).unproject(camera);
  const direction = far.sub(near);
  if (Math.abs(direction.y) < 1e-6) return null;
  const distance = -near.y / direction.y;
  if (distance < 0) return null;
  const position = near.add(direction.multiplyScalar(distance));
  return { x: position.x, z: position.z };
}

function escapeHtml(value) {
  const element = document.createElement("span");
  element.textContent = value;
  return element.innerHTML;
}

document.querySelector("#loadButton").addEventListener("click", loadPeriod);
bboxButton.addEventListener("click", startSelection);
overlayToggle.addEventListener("click", () => {
  overlayEnabled = !overlayEnabled;
  overlayToggle.textContent = `Оверлей: ${overlayEnabled ? "включён" : "выключен"}`;
  overlayToggle.setAttribute("aria-pressed", String(overlayEnabled));
  scheduleOverlayRedraw();
});
overlayOpacity.addEventListener("input", () => {
  overlayOpacityValue.textContent = `${overlayOpacity.value}%`;
  scheduleOverlayRedraw();
});
heatmapToggle.addEventListener("change", () => refreshHeatmap());
trajectoryToggle.addEventListener("change", scheduleOverlayRedraw);
heatCellSize.addEventListener("input", () => {
  heatCellSizeValue.textContent = `${heatCellSize.value} блоков`;
  if (heatmapToggle.checked) refreshHeatmap(120);
});
playerSelect.addEventListener("change", () => refreshHeatmap());

loadPeriod();
