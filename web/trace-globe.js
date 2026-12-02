import { geoContains, geoDistance, geoGraticule10, geoOrthographic, geoPath } from './geo/d3-globe.js';
import overview from './geo/overview.js';
import regionalCells from './geo/regional.js';
import detailCells from './geo/detail.js';
import countryLabels from './geo/labels.js';
import labelAreas from './geo/label-areas.js';
import { landBounds, landRings } from './hong-kong-land.js';

const rad = Math.PI / 180;
const earthRadiusKm = 6371.0088;
const graticule = geoGraticule10();
const hongKong = { type: 'MultiPolygon', coordinates: landRings.map(ring => [ring]) };
const regionalCache = new Map();
const detailCache = new Map();
// At a typical 400 px map height this reaches street-scale imagery (XYZ z19–20).
export const MAX_GLOBE_ZOOM = 262144;

export function globeRadius(width, height, zoom = 1) {
  return 0.44 * Math.min(width, height) * zoom;
}

export function fitGlobe(points, width, height) {
  if (!points.length) return { lon: 15, lat: 20, zoom: 1 };
  let x = 0, y = 0, z = 0;
  for (const [lon, lat] of points) {
    x += Math.cos(lat * rad) * Math.cos(lon * rad);
    y += Math.cos(lat * rad) * Math.sin(lon * rad);
    z += Math.sin(lat * rad);
  }
  // An antipodal pair belongs at opposite limbs of the same hemisphere.
  const balanced = Math.hypot(x, y, z) < points.length * 1e-8;
  const lon = balanced ? (points[0][0] + 270) % 360 - 180 : Math.atan2(y, x) / rad;
  const lat = balanced ? 0 : Math.atan2(z, Math.hypot(x, y)) / rad;
  const projection = geoOrthographic().rotate([-lon, -lat]).scale(1).translate([0, 0]);
  let extentX = 0, extentY = 0;
  for (const point of points) {
    if (geoDistance([lon, lat], point) > Math.PI / 2 + 1e-8) return { lon, lat, zoom: 1 };
    const [px, py] = projection(point);
    extentX = Math.max(extentX, Math.abs(px));
    extentY = Math.max(extentY, Math.abs(py));
  }
  const base = globeRadius(width, height);
  // Preserve surrounding geography when there is only one distinct location.
  const zoom = Math.min(520, width * 0.38 / (base * extentX), height * 0.32 / (base * extentY));
  return { lon, lat, zoom: Math.max(1, zoom) };
}

// Cells contain clockwise polygon rings and separate international boundary lines.
// Coordinate offsets are unsigned 16-bit little-endian values relative to the cell.
function decodeCell(encoded, west, south, step) {
  const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
  const data = new DataView(bytes.buffer);
  let offset = 0;
  function count() {
    let n = 0, shift = 0, byte;
    do {
      byte = bytes[offset++];
      n += (byte & 127) * 2 ** shift;
      shift += 7;
    } while (byte & 128);
    return n;
  }
  function points() {
    const length = count();
    const line = [];
    for (let i = 0; i < length; i++) {
      line.push([west + step * data.getUint16(offset, true) / 65535,
        south + step * data.getUint16(offset + 2, true) / 65535]);
      offset += 4;
    }
    return line;
  }
  const polygons = [], coast = [], borders = [];
  for (let p = count(); p > 0; p--) {
    const rings = [];
    for (let r = count(); r > 0; r--) {
      const ring = points();
      if (ring.length < 4) continue;
      const outline = [ring[0]];
      let shore = [];
      for (let i = 1; i < ring.length; ++i) {
        const a = ring[i - 1], b = ring[i];
        const onLatitude = a[1] === b[1] && (a[1] === south || a[1] === south + step);
        const onLongitude = a[0] === b[0] && (a[0] === west || a[0] === west + step);
        if (onLatitude || onLongitude) {
          if (shore.length) coast.push(shore);
          shore = [];
          // A tile boundary follows a parallel, while D3 links vertices on great
          // circles. Use the same longitude subdivisions on both sides of a seam.
          if (onLatitude) {
            const low = Math.min(a[0], b[0]), high = Math.max(a[0], b[0]);
            const extra = [];
            for (let k = Math.floor(low * 8) + 1; k < high * 8; k++) extra.push([k / 8, a[1]]);
            outline.push(...(a[0] < b[0] ? extra : extra.reverse()));
          }
        } else {
          if (!shore.length) shore.push(a);
          shore.push(b);
        }
        outline.push(b);
      }
      if (shore.length) coast.push(shore);
      rings.push(outline);
    }
    if (rings.length) polygons.push(rings);
  }
  for (let b = count(); b > 0; b--) {
    const line = points();
    if (line.length > 1) borders.push(line);
  }
  return {
    land: { type: 'MultiPolygon', coordinates: polygons },
    coast: { type: 'MultiLineString', coordinates: coast },
    borders: { type: 'MultiLineString', coordinates: borders }
  };
}

function visibleCells(center, angle, zoom) {
  const detailed = zoom >= 18;
  const [step, source, cache] = detailed ? [5, detailCells, detailCache] : [15, regionalCells, regionalCache];
  const across = 360 / step;
  // The path from the centre of a tile to its corner is at most one half-step
  // north/south plus one half-step east/west, even at a pole or the date line.
  const reach = angle + step * rad;
  const from = Math.max(0, Math.floor((center[1] + 90 - reach / rad) / step));
  const to = Math.min(180 / step - 1, Math.floor((center[1] + 90 + reach / rad) / step));
  const visible = [];
  for (let row = from; row <= to; row++) {
    const south = row * step - 90;
    for (let col = 0; col < across; col++) {
      const id = row * across + col;
      if (!source[id]) continue;
      const west = col * step - 180;
      if (geoDistance(center, [west + step / 2, south + step / 2]) > reach) continue;
      let geometry = cache.get(id);
      if (!geometry) {
        geometry = decodeCell(source[id], west, south, step);
        cache.set(id, geometry);
      }
      visible.push(geometry);
    }
  }
  // Keep decoding local to the session without accumulating a second, expanded
  // representation of every detailed coastline as the user explores.
  while (cache.size > 120) cache.delete(cache.keys().next().value);
  return visible;
}

function escapeText(value) {
  return value.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

// A half-degree cell has a label candidate only if it intersects exactly one
// administrative area. Confirm actual land beneath the label with the 1:10m shape.
// Cells traversed by a border deliberately have no fallback label.
function localLabel(invert, width, height, lang) {
  for (const [fx, fy] of [[0.56, 0.32], [0.36, 0.62], [0.7, 0.65]]) {
    const x = fx * width, y = fy * height;
    const point = invert([x, y]);
    if (!point) continue;
    const lon = (point[0] + 540) % 360, lat = Math.min(179.999999, Math.max(0, point[1] + 90));
    const row = atob(labelAreas[Math.floor(lat * 2)]);
    let id = 255;
    for (let i = 0; i < row.length; i += 3) {
      if (Math.floor(lon * 2) < row.charCodeAt(i) + 256 * row.charCodeAt(i + 1)) {
        id = row.charCodeAt(i + 2);
        break;
      }
    }
    const cell = detailCache.get(Math.floor(lat / 5) * 72 + Math.floor(lon / 5));
    if (id === 255 || !cell || !geoContains(cell.land, point)) continue;
    const title = countryLabels[id][lang === 'en' ? 3 : 4];
    return `<text class="tm-globe-label" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${escapeText(title)}</text>`;
  }
  return '';
}

function labelsFor(project, invert, center, zoom, width, height, lang) {
  const level = Math.log2(zoom) + 2.4;
  const occupied = [];
  const labels = [];
  for (const [lon, lat, minimum, en, zh] of countryLabels) {
    if (minimum > level || geoDistance(center, [lon, lat]) > 77 * rad) continue;
    const xy = project([lon, lat]);
    if (!xy) continue;
    const title = lang === 'en' ? en : zh;
    const [x, y] = xy;
    const half = Math.max(12, Array.from(title).reduce((length, ch) => length + (ch.codePointAt(0) > 255 ? 10 : 5.9), 0) / 2);
    if (x - half < 2 || x + half > width - 2 || y < 16 || y > height - 18) continue;
    const radius = globeRadius(width, height, zoom);
    if (Math.hypot(Math.abs(x - width / 2) + half, Math.abs(y - height / 2) + 6) > radius) continue;
    if (occupied.some(b => Math.abs(b.y - y) < 16 && Math.abs(b.x - x) < b.half + half + 5)) continue;
    occupied.push({ x, y, half });
    labels.push(`<text class="tm-globe-label" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${escapeText(title)}</text>`);
  }
  return !labels.length && zoom >= 18 ? localLabel(invert, width, height, lang) : labels.join('');
}

function scaleBar(radius, width, height) {
  const targetKm = Math.min(width * 0.19, 76) * earthRadiusKm / radius;
  const power = 10 ** Math.floor(Math.log10(targetKm));
  const km = [5, 2, 1].map(n => n * power).find(n => n <= targetKm);
  const length = radius * km / earthRadiusKm;
  const text = km < 1 ? Math.round(km * 1000) + ' m' : km + ' km';
  const y = height - 12;
  return `<g class="tm-scale"><path d="M12 ${y - 4}v4h${length.toFixed(1)}v-4" fill="none"/><text x="12" y="${y - 6}">${text}</text></g>`;
}

export function createGlobe(camera, width, height) {
  const center = [camera.lon, camera.lat];
  const radius = globeRadius(width, height, camera.zoom);
  const cx = width / 2, cy = height / 2;
  const projection = geoOrthographic().rotate([-center[0], -center[1]]).translate([cx, cy])
    .scale(radius).precision(0.5).clipAngle(90).clipExtent([[-1, -1], [width + 1, height + 1]]);
  const path = geoPath(projection).digits(1);
  function project(point) {
    if (geoDistance(center, point) > Math.PI / 2 + 1e-9) return null;
    const [x, y] = projection(point);
    return x >= 0 && x <= width && y >= 0 && y <= height ? [x, y] : null;
  }
  function invert([x, y]) {
    return Math.hypot(x - cx, y - cy) <= radius ? projection.invert([x, y]) : null;
  }
  function routePath(from, to) {
    if (geoDistance(from, to) < 1e-9) {
      const point = project(from);
      return point ? `M${point[0]},${point[1] - 7}c-22,-28 22,-28 0,0` : '';
    }
    return path({ type: 'LineString', coordinates: [from, to] }) || '';
  }
  function background(lang) {
    const zoom = camera.zoom;
    const angle = Math.asin(Math.min(1, Math.hypot(cx + 2, cy + 2) / radius));
    let land, borders, shore = '', tiled = false;
    if (zoom < 3) {
      land = path(overview.land) || '';
      borders = path(overview.borders) || '';
    } else {
      const cells = visibleCells(center, angle, zoom);
      const [west, south, east, north] = landBounds;
      const withinHongKong = zoom > 100 && [[0, 0], [width, 0], [0, height], [width, height]].every(pixel => {
        const point = invert(pixel);
        return point && point[0] > west && point[0] < east && point[1] > south && point[1] < north;
      });
      land = withinHongKong ? path(hongKong) || '' : cells.map(cell => path(cell.land) || '').join('');
      tiled = !withinHongKong;
      if (tiled) shore = cells.map(cell => path(cell.coast) || '').join('');
      borders = cells.map(cell => path(cell.borders) || '').join('');
    }
    // Cell edges participate only in the land fill. Only actual coastlines get stroked.
    const landPath = `<path class="tm-land" ${tiled ? 'style="stroke:none"' : ''} d="${land}"/>`;
    const coast = shore ? `<path class="tm-coast" fill="none" stroke="#aab9c3" stroke-width=".65" d="${shore}"/>` : '';
    const grid = zoom < 6 ? `<path class="tm-grid" fill="none" d="${path(graticule) || ''}"/>` : '';
    const circle = `cx="${cx}" cy="${cy}" r="${radius}"`;
    return `<rect class="tm-space" width="${width}" height="${height}"/><circle class="tm-sea" ${circle}/>` +
      landPath + coast + `<path class="tm-border" d="${borders}"/>` + grid +
      `<circle class="tm-limb" ${circle}/>` + labelsFor(project, invert, center, zoom, width, height, lang) + scaleBar(radius, width, height);
  }
  return { radius, project, invert, routePath, background };
}
