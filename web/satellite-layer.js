import { globeRadius } from './trace-globe.js';

const tau = 2 * Math.PI;
const radians = Math.PI / 180;
const emptyPixel = 65535;
const maxConcurrent = 5;
const maxVisibleRequests = 64;
const cacheLimit = 96;
const failureCooldown = 60000;
const tileSize = 256;
const mercatorLimit = Math.PI * 6378137;
const clamp = (n, low, high) => Math.max(low, Math.min(high, n));
const keyOf = (z, x, y) => z + '/' + x + '/' + y;

function tileUrl(template, tile) {
  return template.replace(/\{(z|x|y|bbox3857)\}/g, (_, field) => {
    if (field !== 'bbox3857') return tile[field];
    const span = 2 * mercatorLimit / 2 ** tile.z;
    const west = tile.x * span - mercatorLimit, north = mercatorLimit - tile.y * span;
    return [west, north - span, west + span, north].map(n => n.toFixed(6)).join(',');
  });
}

// Inverse-map the visible face to XYZ. All longitude and source subpixel math
// runs in double precision, including at street zoom across the antimeridian.
// Cache the mapping separately so arriving images never repaint an old camera.
function viewMapping(camera, width, height, radius, zoom) {
  const count = 2 ** zoom;
  const sinLat = Math.sin(camera.lat * radians), cosLat = Math.cos(camera.lat * radians);
  const centerX = 0.5 + camera.lon / 360;
  const ids = new Uint16Array(width * height).fill(emptyPixel);
  const fractions = new Uint32Array(width * height);
  const byCoordinate = new Map(), groups = [];
  let lastKey = -1, lastId = -1;

  function inverse(x, y) {
    const east = (x - width / 2) / radius, north = (height / 2 - y) / radius;
    const depth2 = 1 - east * east - north * north;
    if (depth2 < 0) return null;
    const front = Math.sqrt(depth2);
    const sine = clamp(front * sinLat + north * cosLat, -1, 1);
    const delta = Math.atan2(east, front * cosLat - north * sinLat);
    return [(centerX + delta / tau) * count,
      (0.5 - Math.atanh(clamp(sine, -0.99999999999999, 0.99999999999999)) / tau) * count];
  }
  function record(index, u, v) {
    if (v < 0 || v >= count) return; // The polar caps have no Web Mercator imagery.
    const col = Math.floor(u), row = Math.floor(v);
    const x = ((col % count) + count) % count;
    const key = row * count + x;
    if (lastKey !== key) {
      lastKey = key;
      lastId = byCoordinate.get(key);
      if (lastId === undefined) {
        if (groups.length >= emptyPixel) { lastId = emptyPixel; return; }
        lastId = groups.length;
        byCoordinate.set(key, lastId);
        groups.push({z: zoom, x, y: row, key: keyOf(zoom, x, row), area: 0});
      }
    }
    if (lastId === emptyPixel) return;
    groups[lastId].area++;
    ids[index] = lastId;
    fractions[index] = (((u - col) * 65536 | 0) << 16) | ((v - row) * 65536 | 0);
  }
  // Interpolate small interior patches only when their midpoint agrees with
  // the exact inverse to a fraction of a source pixel. Sample the curved limb,
  // Mercator cutoff and meridian discontinuity directly.
  function patch(x, y, w, h) {
    const dx = Math.max(0, width / 2 - x - w, x - width / 2);
    const dy = Math.max(0, height / 2 - y - h, y - height / 2);
    if (dx * dx + dy * dy > radius * radius) return;
    const a = inverse(x, y), b = inverse(x + w, y);
    const c = inverse(x, y + h), d = inverse(x + w, y + h);
    const m = inverse(x + w / 2, y + h / 2);
    if (a && b && c && d && m) {
      const acrossDateSeam = Math.max(a[0], b[0], c[0], d[0]) - Math.min(a[0], b[0], c[0], d[0]) > count / 2;
      // Midpoint alone misses opposite curvature in X and Y. Check one pair
      // of parallel edges as well, especially at oblique northern latitudes.
      const top = inverse(x + w / 2, y), left = inverse(x, y + h / 2);
      const error = Math.max(...[0, 1].map(i => Math.max(
        Math.abs((a[i] + b[i] + c[i] + d[i]) / 4 - m[i]),
        Math.abs((a[i] + b[i]) / 2 - top[i]), Math.abs((a[i] + c[i]) / 2 - left[i]))));
      if (!acrossDateSeam && error < 0.25 / tileSize) {
        for (let j = 0; j < h; j++) {
          const t = (j + 0.5) / h;
          const u0 = a[0] + (c[0] - a[0]) * t, v0 = a[1] + (c[1] - a[1]) * t;
          const du = (b[0] + (d[0] - b[0]) * t - u0) / w;
          const dv = (b[1] + (d[1] - b[1]) * t - v0) / w;
          let u = u0 + du / 2, v = v0 + dv / 2, index = (y + j) * width + x;
          for (let i = 0; i < w; i++, u += du, v += dv, index++) {
            // Choose the actual tile/cutoff side when subpixel interpolation
            // error could cross a tile boundary. This also prevents fine seams.
            if (Math.min(Math.abs(u - Math.round(u)), Math.abs(v - Math.round(v))) < 0.5 / tileSize) {
              const exact = inverse(x + i + 0.5, y + j + 0.5);
              record(index, exact[0], exact[1]);
            } else {
              record(index, u, v);
            }
          }
        }
        return;
      }
    }
    if (w > 6 && h > 6) {
      const midX = Math.floor(w / 2), midY = Math.floor(h / 2);
      patch(x, y, midX, midY); patch(x + midX, y, w - midX, midY);
      patch(x, y + midY, midX, h - midY); patch(x + midX, y + midY, w - midX, h - midY);
      return;
    }
    for (let j = y; j < y + h; j++) {
      for (let i = x; i < x + w; i++) {
        const point = inverse(i + 0.5, j + 0.5);
        if (point) record(j * width + i, point[0], point[1]);
      }
    }
  }
  for (let y = 0; y < height; y += 24) {
    for (let x = 0; x < width; x += 24) patch(x, y, Math.min(24, width - x), Math.min(24, height - y));
  }
  return {ids, fractions, groups};
}

function parentOf(tile, level) {
  const by = 2 ** (tile.z - level);
  const x = Math.floor(tile.x / by), y = Math.floor(tile.y / by);
  return {z: level, x, y, key: keyOf(level, x, y)};
}

// Read a tile once. Keeping RGBA samples supports transparent provider tiles,
// Canvas2D-only/virtual-machine Edge installations and cross-origin-safe export.
async function readTile(response) {
  const bitmap = await createImageBitmap(await response.blob());
  try {
    const image = new OffscreenCanvas(tileSize, tileSize);
    const ctx = image.getContext('2d', {willReadFrequently: true});
    ctx.drawImage(bitmap, 0, 0, tileSize, tileSize);
    const pixels = ctx.getImageData(0, 0, tileSize, tileSize).data;
    for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) return pixels;
    return null;
  } finally {
    bitmap.close();
  }
}

export function createSatelliteLayer(canvas, config, onStatus = () => {}) {
  const ctx = canvas.getContext('2d', {alpha: true});
  const min = clamp(Math.floor(config.minZoom ?? 0), 0, 22);
  const max = clamp(Math.floor(config.maxZoom ?? 19), min, 22);
  const cache = new Map(), failures = new Map(), running = new Map();
  let mapping, surface, desired = new Map(), timer = 0, frame = 0, dead = false;
  let denied = false, lastView = '', lastStatus = '', zoom = min, retryTimer = 0;

  function report(state, loaded, total) {
    const signature = [state, zoom, loaded, total].join('/');
    if (signature === lastStatus) return;
    lastStatus = signature;
    canvas.dataset.tileZoom = String(zoom); canvas.dataset.tileState = state;
    onStatus({state, zoom, loaded, total});
  }
  function use(tile) {
    const found = cache.get(tile.key);
    if (found === undefined) return undefined;
    cache.delete(tile.key); cache.set(tile.key, found);
    return found;
  }
  function sourceFor(tile) {
    for (let z = tile.z; z >= min; z--) {
      const ancestor = z === tile.z ? tile : parentOf(tile, z);
      const pixels = use(ancestor);
      // A confirmed 204/404 at the requested level has no coverage. Do not
      // magnify an ancestor over that known empty footprint.
      if (pixels === null && z === tile.z) return null;
      if (!pixels) continue;
      const factor = 2 ** (tile.z - z);
      return {pixels, factor, x: tile.x % factor, y: tile.y % factor};
    }
    return null;
  }
  function paint() {
    frame = 0;
    if (!mapping || !ctx || dead) return;
    const {ids, fractions, groups} = mapping;
    const sources = groups.map(sourceFor);
    const any = sources.some(Boolean);
    const rgba = surface.data;
    rgba.fill(0);
    for (let i = 0; any && i < ids.length; i++) {
      const source = sources[ids[i]];
      if (!source) continue;
      const fraction = fractions[i];
      const u = clamp(((fraction >>> 16) / 256 + source.x * tileSize) / source.factor - .5, 0, 255);
      const v = clamp(((fraction & 65535) / 256 + source.y * tileSize) / source.factor - .5, 0, 255);
      const x = u | 0, y = v | 0, fx = u - x, fy = v - y;
      const a = (y * tileSize + x) * 4, b = x < 255 ? a + 4 : a;
      const c = y < 255 ? a + tileSize * 4 : a, d = c + (b - a);
      const src = source.pixels;
      for (let k = 0; k < 4; k++) {
        const top = src[a+k] + fx * (src[b+k] - src[a+k]);
        rgba[i*4+k] = top + fy * (src[c+k] + fx * (src[d+k] - src[c+k]) - top);
      }
    }
    ctx.putImageData(surface, 0, 0);
    const total = groups.length;
    const loaded = sources.reduce((n, source) => n + (source?.factor === 1 ? 1 : 0), 0);
    const pending = !denied && [...desired.keys()].some(key => !cache.has(key) && !failures.has(key));
    const allEmpty = total && groups.every(tile => cache.get(tile.key) === null);
    const state = !total || allEmpty ? 'outside' : loaded === total ? 'ready' :
      pending ? 'loading' : any ? 'partial' : 'unavailable';
    report(state, loaded, total);
  }
  function schedulePaint() {
    if (!dead && !frame) frame = requestAnimationFrame(paint);
  }
  function pump() {
    if (dead || denied || timer) return;
    for (const tile of desired.values()) {
      if (running.size >= maxConcurrent) break;
      if (running.has(tile.key) || cache.has(tile.key) || failures.has(tile.key)) continue;
      load(tile);
    }
  }
  function resumeFailures() {
    clearTimeout(retryTimer);
    const now = Date.now();
    for (const [key, until] of failures) if (until <= now) failures.delete(key);
    if (!dead && !denied && failures.size) {
      retryTimer = setTimeout(() => {resumeFailures(); pump();}, Math.max(1, Math.min(...failures.values()) - now));
    }
  }
  async function load(tile) {
    const controller = new AbortController();
    running.set(tile.key, controller);
    const timeout = setTimeout(() => controller.abort('timeout'), config.requestTimeoutMs ?? 12000);
    try {
      const url = tileUrl(config.tileUrl, tile);
      const response = await fetch(url, {signal: controller.signal, credentials: 'same-origin'});
      if (response.status === 401 || response.status === 403) {
        denied = true;
        for (const other of running.values()) if (other !== controller) other.abort();
        return;
      }
      const empty = response.status === 204 || response.status === 404;
      if (!response.ok && !empty) throw Error('Tile HTTP ' + response.status);
      const pixels = empty ? null : await readTile(response);
      if (dead || controller.signal.aborted || !desired.has(tile.key)) return;
      cache.set(tile.key, pixels);
      if (cache.size > cacheLimit) {
        for (const cachedKey of cache.keys()) {
          if (!desired.has(cachedKey)) cache.delete(cachedKey);
          if (cache.size <= cacheLimit) break;
        }
      }
    } catch {
      if (!dead && (!controller.signal.aborted || controller.signal.reason === 'timeout')) {
        failures.set(tile.key, Date.now() + failureCooldown);
        resumeFailures();
      }
    } finally {
      clearTimeout(timeout);
      running.delete(tile.key);
      schedulePaint();
      pump();
    }
  }
  function update(camera, width, height) {
    if (dead || !width || !height) return;
    const scale = Math.min(window.devicePixelRatio || 1, 1.5, Math.sqrt(480000 / (width * height)));
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    const signature = [camera.lon, camera.lat, camera.zoom, w, h].join('/');
    if (signature === lastView) return;
    lastView = signature;
    if (canvas.width !== w || canvas.height !== h || !surface) {
      canvas.width = w; canvas.height = h;
      if (ctx) surface = ctx.createImageData(w, h);
    }
    if (!ctx) { report('unavailable', 0, 0); return; }
    const radius = globeRadius(w, h, camera.zoom);
    const angularExtent = Math.asin(Math.min(1, Math.hypot(w, h) / (2 * radius))) / radians;
    const representativeLat = Math.max(0, Math.abs(camera.lat) - Math.min(10, angularExtent / 2));
    const ideal = Math.round(Math.log2(tau * radius * Math.cos(representativeLat * radians) / tileSize));
    zoom = clamp(ideal, min, max);
    const outside = ideal < min - 2 || Math.abs(camera.lat) - angularExtent > 85.05112878;
    mapping = outside ? {ids: [], fractions: [], groups: []} : viewMapping(camera, w, h, radius, zoom);
    const priority = mapping.groups.slice().sort((a, b) => b.area - a.area).slice(0, maxVisibleRequests);
    desired = new Map();
    // Only request ancestors that contain visible target samples. These keep
    // navigation responsive while exact imagery loads or on partial failures.
    if (zoom > min && priority.some(tile => !cache.has(tile.key))) {
      for (const tile of priority) {
        if (cache.has(tile.key)) continue;
        const parent = parentOf(tile, Math.max(min, zoom - 2));
        desired.set(parent.key, parent);
        if (desired.size >= 16) break;
      }
    }
    for (const tile of priority) desired.set(tile.key, tile);
    for (const [key, controller] of running) if (!desired.has(key)) controller.abort();
    clearTimeout(timer);
    // Coalesce fetches across wheel bursts. Cached samples are reprojected now,
    // before another camera can become visible.
    timer = setTimeout(() => {timer = 0; pump();}, 85);
    if (frame) cancelAnimationFrame(frame);
    paint();
  }
  function destroy() {
    dead = true;
    clearTimeout(timer); clearTimeout(retryTimer); cancelAnimationFrame(frame);
    for (const controller of running.values()) controller.abort();
    cache.clear(); failures.clear(); desired.clear(); mapping = null; surface = null;
    ctx?.clearRect(0, 0, canvas.width, canvas.height);
  }
  return {update, destroy};
}
