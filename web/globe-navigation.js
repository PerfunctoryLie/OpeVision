import {createGlobe, globeRadius, MAX_GLOBE_ZOOM} from './trace-globe.js';

const radians = Math.PI / 180;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const wrap = lon => ((lon + 180) % 360 + 360) % 360 - 180;
const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const midpoint = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];

// Find the north-up camera that puts a geographic anchor at the desired
// orthographic coordinates (east, north, front). Near a pole there can be
// two solutions, so keep the orientation closest to the previous camera.
function anchoredCentre(view, anchor, east, north) {
  const front = Math.sqrt(Math.max(0, 1 - east * east - north * north));
  const vertical = Math.hypot(north, front);
  if (vertical < 1e-8) return null;
  const sine = Math.sin(anchor[1] * radians) / vertical;
  if (Math.abs(sine) > 1 + 1e-9) return null;
  const angle = Math.asin(clamp(sine, -1, 1));
  const tilt = Math.atan2(north, front);
  let closest, best = Infinity;
  for (const solution of [angle, Math.PI - angle]) {
    const lat = wrap((solution - tilt) / radians);
    if (Math.abs(lat) > 90 + 1e-8) continue;
    const delta = Math.atan2(east, front * Math.cos(lat * radians) - north * Math.sin(lat * radians));
    const lon = wrap(anchor[0] - delta / radians);
    const score = Math.hypot(lat - view.lat, wrap(lon - view.lon));
    if (score < best) {
      best = score;
      closest = {lon, lat:clamp(lat, -90, 90)};
    }
  }
  return closest;
}

// The SVG node stays mounted while its shapes are redrawn. getView returns
// the latest {lon, lat, zoom}; setView commits synchronously and may defer paint.
export function bindGlobeNavigation(svg, {getView, setView}) {
  const pointers = new Map();
  const events = new AbortController();
  const options = {signal:events.signal};
  const oldTouchAction = svg.style.touchAction;
  let dragging = false, suppressClick = false;
  svg.style.touchAction = 'none';

  function geometry() {
    const box = svg.viewBox.baseVal;
    return {width:box.width || svg.clientWidth, height:box.height || svg.clientHeight};
  }

  function point(event) {
    const matrix = svg.getScreenCTM();
    if (!matrix) return null;
    const local = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
    return Number.isFinite(local.x) && Number.isFinite(local.y) ? [local.x, local.y] : null;
  }

  function move(from, to, factor = 1) {
    const view = getView();
    if (!view) return;
    const {width, height} = geometry();
    if (!width || !height) return;
    const zoom = clamp(view.zoom * factor, 1, MAX_GLOBE_ZOOM);
    const dx = to[0] - from[0], dy = to[1] - from[1];
    if (zoom === view.zoom && !dx && !dy) return;
    const globe = createGlobe(view, width, height);
    const radius = globe.radius * zoom / view.zoom;
    const anchor = globe.invert(from);
    let centre;
    if (anchor) {
      let east = (to[0] - width / 2) / radius;
      let north = (height / 2 - to[1]) / radius;
      // A zoom-out can put the pointer outside the new limb. Aim for the
      // nearest point on the visible face instead of flipping hemispheres.
      const length = Math.hypot(east, north);
      if (length >= 1) {
        east *= .999 / length;
        north *= .999 / length;
      }
      centre = anchoredCentre(view, anchor, east, north);
    }
    if (!centre) {
      // Sky drags and a north-up globe at its poles have no exact surface
      // anchor. Continue turning in the drag direction at a bounded speed.
      const latitudeScale = Math.max(.2, Math.cos(view.lat * radians));
      centre = {lon:wrap(view.lon - dx / (radius * radians * latitudeScale)),
        lat:clamp(view.lat + dy / (radius * radians), -90, 90)};
    }
    setView({...centre, zoom});
  }

  function zoom(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const {width, height} = geometry();
    const centre = [width / 2, height / 2];
    move(centre, centre, factor);
  }

  function startDrag() {
    dragging = true;
    suppressClick = true;
    svg.classList.add('tm-dragging');
    svg.focus({preventScroll:true});
    for (const id of pointers.keys()) {
      if (!svg.hasPointerCapture(id)) svg.setPointerCapture(id);
    }
  }

  function pointerDown(event) {
    if (event.button !== 0 || pointers.size >= 2) return;
    const local = point(event);
    if (!local) return;
    if (!pointers.size) suppressClick = false;
    pointers.set(event.pointerId, {position:local, start:[event.clientX, event.clientY]});
    // Keep the original hit target for a tap on a pin or route.
    if (pointers.size === 2) startDrag();
  }

  function pointerMove(event) {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    if (event.pointerType === 'mouse' && !(event.buttons & 1)) {
      release(event.pointerId);
      return;
    }
    const next = point(event);
    if (!next) return;
    if (!dragging) {
      if (distance(pointer.start, [event.clientX, event.clientY]) < 5) return;
      startDrag();
    }
    if (event.cancelable) event.preventDefault();
    const previous = pointer.position;
    pointer.position = next;
    if (pointers.size === 1) {
      move(previous, next);
      return;
    }
    const other = [...pointers.values()].find(p => p !== pointer).position;
    const before = Math.max(4, distance(previous, other));
    const after = Math.max(4, distance(next, other));
    move(midpoint(previous, other), midpoint(next, other), after / before);
  }

  function release(id) {
    if (!pointers.delete(id)) return;
    if (svg.hasPointerCapture(id)) svg.releasePointerCapture(id);
    if (!pointers.size) {
      dragging = false;
      svg.classList.remove('tm-dragging');
    }
  }

  function releaseAll() {
    for (const id of pointers.keys()) release(id);
  }

  function wheel(event) {
    const local = point(event);
    if (!local || !event.deltaY) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? svg.clientHeight : 1;
    const step = clamp(-event.deltaY * unit * .0045, -1.4, 1.4);
    move(local, local, Math.exp(step));
  }

  function keyDown(event) {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const horizontal = event.key === 'ArrowLeft' || event.key === 'ArrowRight';
    const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
    if (!horizontal && !vertical && !['+', '=', '-'].includes(event.key)) return;
    event.preventDefault();
    svg.focus({preventScroll:true});
    if (!horizontal && !vertical) {
      zoom(event.key === '-' ? .5 : 2);
      return;
    }
    const view = getView();
    const {width, height} = geometry();
    if (!view || !width || !height) return;
    const angle = .16 * Math.min(width, height) / (globeRadius(width, height, view.zoom) * radians);
    if (horizontal) {
      // Follow a latitude circle. Cap polar steps where meridians converge.
      const step = Math.min(45, angle / Math.max(.2, Math.cos(view.lat * radians)));
      setView({...view, lon:wrap(view.lon + (event.key === 'ArrowRight' ? step : -step))});
    } else {
      setView({...view, lat:clamp(view.lat + (event.key === 'ArrowUp' ? angle : -angle), -90, 90)});
    }
  }

  svg.addEventListener('pointerdown', pointerDown, options);
  // Track releases outside the SVG even before a drag passes the threshold.
  // Other pointers are ignored, and wheel/keyboard/click remain SVG-local.
  window.addEventListener('pointermove', pointerMove, {...options, passive:false});
  window.addEventListener('pointerup', e => release(e.pointerId), options);
  window.addEventListener('pointercancel', e => release(e.pointerId), options);
  svg.addEventListener('lostpointercapture', e => {
    if (e.target === svg && !svg.hasPointerCapture(e.pointerId)) release(e.pointerId);
  }, options);
  window.addEventListener('blur', releaseAll, options);
  svg.addEventListener('wheel', wheel, {...options, passive:false});
  svg.addEventListener('keydown', keyDown, options);
  svg.addEventListener('click', event => {
    if (suppressClick && event.detail !== 0) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, {...options, capture:true});

  return {zoom, destroy() {
    events.abort();
    releaseAll();
    svg.style.touchAction = oldTouchAction;
  }};
}
