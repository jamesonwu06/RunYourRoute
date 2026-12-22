// draw.js — the data behind a route you draw yourself. No map code here, so it can be tested alone.
//
// A drawn route is a list of waypoints joined by legs:
//   points: [{ lat, lng }, ...]       points[0] is the start
//   legs[i] runs from points[i] to points[i + 1] (or back to points[0] if it's the closing leg)
//   closed: true when the last leg returns to the start
//
// Each leg has a mode:
//   'snap'     follows roads and paths (BRouter works out the way)
//   'straight' a straight line between the two points
//   'sketch'   a freehand line; `via` holds the drawn points between the two ends
//
// Once a leg's path is known, it's stored on the leg as `result`
// ({ coords: [[lat, lng, ele]], extras }), with `resultKey` saying which ends it was worked out for.
// If a waypoint moves, the key no longer matches and the leg needs working out again.

const DrawRoute = (() => {
  const STRAIGHT_STEP_KM = 0.025; // straight and freehand lines get a point every 25 m (for elevation)

  function create() {
    return { points: [], legs: [], closed: false };
  }

  // Copy for the undo history. Paths are never changed in place, so they can be shared.
  function clone(route) {
    return {
      points: route.points.map((p) => ({ ...p })),
      legs: route.legs.map((l) => ({ mode: l.mode, via: l.via, result: l.result, resultKey: l.resultKey, note: l.note })),
      closed: route.closed,
    };
  }

  function legEnds(route, i) {
    return [route.points[i], route.points[(i + 1) % route.points.length]];
  }

  const pointKey = (p) => `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`;
  function legKey(route, i) {
    const leg = route.legs[i];
    const [from, to] = legEnds(route, i);
    return `${leg.mode}|${pointKey(from)}|${pointKey(to)}|${leg.via.length}`;
  }

  // Legs whose path is missing or out of date.
  function staleLegs(route) {
    return route.legs.map((_, i) => i).filter((i) => route.legs[i].resultKey !== legKey(route, i));
  }

  // ---------- Editing ----------

  // Add a waypoint at the end. Adding to a closed loop reopens it first.
  function addPoint(route, point, mode = 'snap', via = []) {
    if (route.closed) {
      route.legs.pop();
      route.closed = false;
    }
    if (route.points.length > 0) route.legs.push({ mode, via });
    route.points.push({ lat: point.lat, lng: point.lng });
  }

  function movePoint(route, i, point) {
    route.points[i] = { lat: point.lat, lng: point.lng };
    // Freehand legs keep their drawn shape; only the end moves. Other legs are redone (keys change).
  }

  // Remove waypoint i (not the start). Its two legs become one.
  function removePoint(route, i) {
    const n = route.points.length;
    if (i <= 0 || i >= n) return;

    if (i === n - 1 && !route.closed) {
      route.points.pop();
      route.legs.pop();
      return;
    }
    const a = route.legs[i - 1];
    const b = route.legs[i];
    const p = route.points[i];
    let merged;
    if (a.mode === 'sketch' && b.mode === 'sketch') {
      merged = { mode: 'sketch', via: [...a.via, [p.lat, p.lng], ...b.via] };
    } else {
      merged = { mode: a.mode === 'snap' || b.mode === 'snap' ? 'snap' : 'straight', via: [] };
    }
    route.points.splice(i, 1);
    route.legs.splice(i - 1, 2, merged);

    if (route.points.length < 2) { // a "loop" with only the start left
      route.legs = [];
      route.closed = false;
    }
  }

  // Join the last waypoint back to the start.
  function close(route, mode = 'snap') {
    if (route.closed || route.points.length < 2) return false;
    const first = route.points[0], last = route.points[route.points.length - 1];
    if (pointKey(first) === pointKey(last)) return false; // already back at the start (e.g. out and back)
    route.legs.push({ mode, via: [] });
    route.closed = true;
    return true;
  }

  // Run back the way you came: every leg again, reversed, ending at the start.
  function outAndBack(route) {
    if (route.closed || route.points.length < 2) return false;
    for (let i = route.legs.length - 1; i >= 0; i--) {
      const leg = route.legs[i];
      route.legs.push({ mode: leg.mode, via: [...leg.via].reverse(), result: reverseResult(leg.result) });
      route.points.push({ ...route.points[i] });
      const added = route.legs.length - 1;
      if (route.legs[added].result) route.legs[added].resultKey = legKey(route, added);
    }
    return true;
  }

  // Add a waypoint on leg `legIndex`, at `segment` (between path points segment and
  // segment + 1), a fraction `t` of the way along. The leg's path is split, not redone.
  function insertPoint(route, legIndex, segment, t) {
    const leg = route.legs[legIndex];
    const [from, to] = legEnds(route, legIndex);
    let first, second, point;

    if (leg.result && leg.resultKey === legKey(route, legIndex)) {
      const [a, b] = splitResult(leg.result, segment, t);
      point = { lat: b.coords[0][0], lng: b.coords[0][1] };
      const viaOf = (r) => (leg.mode === 'sketch' ? r.coords.slice(1, -1).map(([lat, lng]) => [lat, lng]) : []);
      first = { mode: leg.mode, via: viaOf(a), result: a };
      second = { mode: leg.mode, via: viaOf(b), result: b };
    } else {
      point = { lat: from.lat + (to.lat - from.lat) * t, lng: from.lng + (to.lng - from.lng) * t };
      first = { mode: leg.mode, via: [] };
      second = { mode: leg.mode, via: [] };
    }

    route.points.splice(legIndex + 1, 0, point);
    route.legs.splice(legIndex, 1, first, second);
    if (first.result) first.resultKey = legKey(route, legIndex);
    if (second.result) second.resultKey = legKey(route, legIndex + 1);
    return legIndex + 1; // index of the new waypoint
  }

  // ---------- Working with leg paths ----------

  // Points along a straight or freehand leg, every STRAIGHT_STEP_KM.
  function straightLatLngs(from, via, to) {
    const corners = [[from.lat, from.lng], ...via, [to.lat, to.lng]];
    const out = [corners[0]];
    for (let i = 1; i < corners.length; i++) {
      const a = corners[i - 1], b = corners[i];
      const steps = Math.max(1, Math.ceil(Elevation.haversineKm(a, b) / STRAIGHT_STEP_KM));
      for (let s = 1; s <= steps; s++) {
        out.push([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
      }
    }
    return out;
  }

  // The same path driven the other way. Surface ranges [from, to, code] are flipped too.
  function reverseResult(result) {
    if (!result) return null;
    const last = result.coords.length - 1;
    const flip = (info) => info && { values: info.values.map(([f, t, c]) => [last - t, last - f, c]).reverse() };
    return {
      coords: [...result.coords].reverse(),
      extras: { surface: flip(result.extras.surface), waytype: flip(result.extras.waytype) },
    };
  }

  // Split a path in two at a point a fraction t along segment `segment`.
  function splitResult(result, segment, t) {
    let coords = result.coords;
    let shift = (i) => i;
    let k = segment + 1; // the split happens at path point k
    if (t <= 0.001) k = segment;
    else if (t < 0.999) {
      // Add a new path point at the split.
      const a = coords[segment], b = coords[segment + 1];
      const ele = typeof a[2] === 'number' && typeof b[2] === 'number' ? a[2] + (b[2] - a[2]) * t : undefined;
      coords = [...coords.slice(0, segment + 1), [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, ele], ...coords.slice(segment + 1)];
      shift = (i) => (i > segment ? i + 1 : i);
    }
    k = Math.max(1, Math.min(coords.length - 2, k)); // both halves need at least one stretch

    const part = (info, lo, hi) => info && {
      values: info.values
        .map(([f, to, c]) => [Math.max(shift(f), lo) - lo, Math.min(shift(to), hi) - lo, c])
        .filter(([f, to]) => to > f),
    };
    const last = coords.length - 1;
    const extras = result.extras || {};
    return [
      { coords: coords.slice(0, k + 1), extras: { surface: part(extras.surface, 0, k), waytype: part(extras.waytype, 0, k) } },
      { coords: coords.slice(k), extras: { surface: part(extras.surface, k, last), waytype: part(extras.waytype, k, last) } },
    ];
  }

  // The leg and segment closest to a spot on the map, for adding a waypoint there.
  // Returns { leg, segment, t, meters } or null.
  function nearestSegment(route, lat, lng) {
    const mPerLat = 111320;
    const mPerLng = 111320 * Math.cos((lat * Math.PI) / 180);
    let best = null;
    route.legs.forEach((leg, li) => {
      const [from, to] = legEnds(route, li);
      const fresh = leg.result && leg.resultKey === legKey(route, li);
      const coords = fresh ? leg.result.coords : [[from.lat, from.lng], [to.lat, to.lng]];
      for (let s = 0; s < coords.length - 1; s++) {
        const ax = (coords[s][1] - lng) * mPerLng, ay = (coords[s][0] - lat) * mPerLat;
        const bx = (coords[s + 1][1] - lng) * mPerLng, by = (coords[s + 1][0] - lat) * mPerLat;
        const dx = bx - ax, dy = by - ay;
        const len2 = dx * dx + dy * dy;
        const t = len2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
        const meters = Math.hypot(ax + dx * t, ay + dy * t);
        if (!best || meters < best.meters) best = { leg: li, segment: s, t, meters };
      }
    });
    return best;
  }

  // All legs joined into one route, in the same shape as a found loop
  // ({ coords, feature: { properties: { extras } } }), so the stats code works on it.
  // Legs not worked out yet are drawn as straight lines for now.
  function combine(route) {
    const coords = [];
    const surface = [];
    const waytype = [];
    route.legs.forEach((leg, i) => {
      const fresh = leg.result && leg.resultKey === legKey(route, i);
      let legCoords;
      if (fresh) {
        legCoords = leg.result.coords;
      } else {
        const [from, to] = legEnds(route, i);
        legCoords = [[from.lat, from.lng], [to.lat, to.lng]];
      }
      const offset = coords.length ? coords.length - 1 : 0;
      coords.push(...(coords.length ? legCoords.slice(1) : legCoords));
      if (fresh && leg.result.extras) {
        const add = (info, list) => info && info.values.forEach(([f, t, c]) => list.push([f + offset, t + offset, c]));
        add(leg.result.extras.surface, surface);
        add(leg.result.extras.waytype, waytype);
      }
    });
    return { coords, feature: { properties: { extras: { surface: { values: surface }, waytype: { values: waytype } } } } };
  }

  return {
    create, clone, legEnds, legKey, staleLegs,
    addPoint, movePoint, removePoint, close, outAndBack, insertPoint,
    straightLatLngs, reverseResult, splitResult, nearestSegment, combine,
  };
})();
