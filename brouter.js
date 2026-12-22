// brouter.js — loops and point-to-point legs from the public BRouter server
// (https://brouter.de), no API key needed.
//
// We upload our own "runner" routing rules, which refuse major roads, so loops are
// built around them instead of being thrown away afterwards.
//
// The public server is run by volunteers: no uptime guarantee, so routing.js falls back
// to OpenRouteService if this fails. A public site with many users should run its own
// BRouter server instead.

const BRouter = (() => {
  const SERVER = 'https://brouter.de/brouter';

  // Routing rules (BRouter profile language). costfactor is how much a way "costs"
  // per meter compared with an ideal path; 10000 means never use it.
  const RUNNER_PROFILE = `
---context:global
assign validForFoot 1
assign processUnusedTags 1

---context:way
assign isPrivate or access=private|no foot=private|no
assign costfactor
  switch isPrivate 10000
  switch highway=motorway|motorway_link|trunk|trunk_link|primary|primary_link 10000
  switch highway=secondary|secondary_link 4
  switch highway=footway|path|pedestrian|track|cycleway|living_street|residential|steps|bridleway 1
  switch highway=service|unclassified|tertiary|tertiary_link|road 1.3
  10000

assign turncost 0
assign initialcost 0

---context:node
assign initialcost 0
`;

  // BRouter sizes a loop by the radius to its turning points, not by length.
  // Loops come out roughly 7x the radius; each loop is then corrected toward the target.
  const LOOP_LENGTH_PER_RADIUS = 7;
  const DISTANCE_TOLERANCE = 0.1; // accept loops within 10% of the target
  const MAX_ATTEMPTS = 3;         // per loop: 1 request + up to 2 corrections
  const PARALLEL_REQUESTS = 3;    // be gentle with the volunteer-run server

  // Starting directions (degrees). The first five are spread evenly; the rest are
  // backups, because some directions fail ("target island": the turning point lands
  // on paths that don't connect back).
  const DIRECTIONS = [0, 72, 144, 216, 288, 36, 108, 180, 252, 324];

  // ---------- Uploading the routing rules ----------
  // Uploaded once per page load; the server only keeps custom profiles for a while.
  let profileIdPromise = null;
  function profileId() {
    if (!profileIdPromise) {
      profileIdPromise = fetch(`${SERVER}/profile`, { method: 'POST', body: RUNNER_PROFILE })
        .then((res) => {
          if (!res.ok) throw new Error(`BRouter profile upload failed (${res.status})`);
          return res.json();
        })
        .then((data) => {
          if (!data.profileid) throw new Error(`BRouter rejected the routing rules: ${data.error || 'unknown error'}`);
          return data.profileid;
        })
        .catch((err) => {
          profileIdPromise = null; // try again next time
          throw err;
        });
    }
    return profileIdPromise;
  }

  // ---------- Turning BRouter's road tags into the format surface.js reads ----------
  // surface.js was written for OpenRouteService, which reports numbered surface and
  // way-type codes for ranges of route points. BRouter reports raw OpenStreetMap tags
  // per road segment, so we convert.

  const SURFACE_CODES = {
    paved: 1, unpaved: 2, asphalt: 3, concrete: 4, 'concrete:plates': 4, 'concrete:lanes': 4,
    cobblestone: 5, sett: 5, unhewn_cobblestone: 5, metal: 6, wood: 7, compacted: 8,
    fine_gravel: 9, gravel: 10, pebblestone: 10, dirt: 11, earth: 11, ground: 12, mud: 12,
    ice: 13, snow: 13, paving_stones: 14, sand: 15, woodchips: 16, grass: 17, grass_paver: 18,
  };

  function wayTypeCode(highway = '') {
    const h = highway.replace(/_link$/, '');
    if (['motorway', 'trunk', 'primary'].includes(h)) return 1;                       // major road
    if (['secondary', 'tertiary', 'unclassified', 'road'].includes(h)) return 2;     // road
    if (['residential', 'service', 'living_street'].includes(h)) return 3;           // street
    if (['path', 'bridleway'].includes(h)) return 4;                                 // path
    if (h === 'track') return 5;
    if (h === 'cycleway') return 6;
    if (['footway', 'pedestrian'].includes(h)) return 7;                             // footway / sidewalk
    if (h === 'steps') return 8;
    return 0;
  }

  function parseTags(text = '') {
    const tags = {};
    for (const pair of text.split(' ')) {
      const i = pair.indexOf('=');
      if (i > 0) tags[pair.slice(0, i)] = pair.slice(i + 1);
    }
    return tags;
  }

  // Each message row describes one road segment and gives the coordinates where it ends.
  // Find that point in the route geometry to know which points the segment covers.
  function buildExtras(feature) {
    const coords = feature.geometry.coordinates;
    const messages = feature.properties.messages || [];
    if (messages.length < 2) return {};

    const header = messages[0];
    const iLon = header.indexOf('Longitude');
    const iLat = header.indexOf('Latitude');
    const iTags = header.indexOf('WayTags');
    const surface = [];
    const waytype = [];
    let from = 0;

    for (const row of messages.slice(1)) {
      const lon = Number(row[iLon]);  // in millionths of a degree
      const lat = Number(row[iLat]);
      let to = -1;
      for (let i = from + 1; i < coords.length; i++) {
        if (Math.round(coords[i][0] * 1e6) === lon && Math.round(coords[i][1] * 1e6) === lat) { to = i; break; }
      }
      if (to < 0) continue; // couldn't place it; the next segment covers the gap

      const tags = parseTags(row[iTags]);
      surface.push([from, to, SURFACE_CODES[tags.surface] || 0]);
      waytype.push([from, to, wayTypeCode(tags.highway)]);
      from = to;
    }
    return { surface: { values: surface }, waytype: { values: waytype } };
  }

  // ---------- Asking the server for a route ----------
  const lonLat = (p) => `${p.lng.toFixed(6)},${p.lat.toFixed(6)}`;

  // One request with our runner rules. `extraParams` picks the kind of route.
  async function request(points, extraParams = {}) {
    const params = new URLSearchParams({
      lonlats: points.map(lonLat).join('|'),
      profile: await profileId(),
      alternativeidx: '0',
      format: 'geojson',
      ...extraParams,
    });
    const res = await fetch(`${SERVER}?${params}`);
    if (!res.ok) {
      const text = (await res.text()).trim();
      if (/profile/i.test(text)) profileIdPromise = null; // our rules expired on the server; re-upload next time
      throw new Error(`BRouter: ${text || res.status}`);
    }

    const feature = (await res.json()).features[0];
    return {
      source: 'brouter',
      coords: feature.geometry.coordinates.map(([lng, lat, ele]) => [lat, lng, ele]),
      distanceKm: Number(feature.properties['track-length']) / 1000,
      // Same shape as an OpenRouteService result, so surface.js works unchanged.
      feature: { properties: { extras: buildExtras(feature) } },
    };
  }

  // ---------- Removing dead-end spurs ----------
  // Round trips often run down a street to a turning point and straight back the same way.
  // Runners don't want those, so cut them out: ... A B X B A ... becomes ... A ...
  // (A "stick" out of a dead-end start isn't cut: it doesn't double back on itself in one go.)
  // Works on any route shaped { coords: [[lat, lng, ele]], feature: { properties: { extras } } }.

  // Two path points count as the same place if they're within about 2 m.
  const samePlace = (a, b) => Math.abs(a[0] - b[0]) < 0.00002 && Math.abs(a[1] - b[1]) < 0.000026;

  function removeSpurs(route) {
    const extras = route.feature.properties.extras || {};
    // One surface / way-type code per stretch (stretch i runs from point i to point i + 1).
    const perStretch = (info) => {
      const codes = new Array(Math.max(route.coords.length - 1, 0)).fill(null);
      if (info) for (const [from, to, code] of info.values) for (let i = from; i < to && i < codes.length; i++) codes[i] = code;
      return codes;
    };
    const pts = route.coords.slice();
    const surface = perStretch(extras.surface);
    const waytype = perStretch(extras.waytype);
    const removeStretches = (at, count) => { surface.splice(at, count); waytype.splice(at, count); };

    // Repeated points hide turnarounds (... B X X B ...), so drop them first.
    for (let i = pts.length - 1; i > 0; i--) {
      if (samePlace(pts[i], pts[i - 1])) { pts.splice(i, 1); removeStretches(i - 1, 1); }
    }

    // A turnaround at point i: the points either side of it are the same place.
    // Widen it while the way out and the way back keep matching, then cut it out.
    let i = 1;
    let cut = false;
    while (i < pts.length - 1) {
      if (!samePlace(pts[i - 1], pts[i + 1])) { i++; continue; }
      let k = 1;
      while (i - k - 1 >= 0 && i + k + 1 < pts.length && samePlace(pts[i - k - 1], pts[i + k + 1])) k++;
      pts.splice(i - k + 1, 2 * k);  // keep point i - k, drop the spur and the duplicate of i - k
      removeStretches(i - k, 2 * k);
      cut = true;
      i = Math.max(1, i - k); // the join can uncover another turnaround
    }
    if (!cut) return route;
    if (pts.length < 3) return route; // the whole route was one out-and-back; nothing sensible to keep

    // Codes back into [from, to, code] ranges.
    const ranges = (codes) => {
      const values = [];
      codes.forEach((code, s) => {
        if (code === null) return;
        const last = values[values.length - 1];
        if (last && last[2] === code && last[1] === s) last[1] = s + 1;
        else values.push([s, s + 1, code]);
      });
      return { values };
    };
    let km = 0;
    for (let s = 1; s < pts.length; s++) km += Elevation.haversineKm(pts[s - 1], pts[s]);

    return {
      ...route,
      coords: pts,
      distanceKm: km,
      feature: { properties: { extras: { surface: ranges(surface), waytype: ranges(waytype) } } },
    };
  }

  // ---------- Point to point (for drawing your own route) ----------
  // The runner-friendly way between two points {lat, lng}, following roads and paths.
  // Returns { coords: [[lat, lng, ele]], distanceKm, feature: { properties: { extras } } }.
  function routeBetween(from, to) {
    return request([from, to]);
  }

  // ---------- Fetching loops ----------
  async function fetchLoop(start, radiusM, direction, id) {
    const route = await request([start], {
      engineMode: '4', // round trip
      roundTripDistance: String(Math.round(radiusM)),
      direction: String(direction),
    });
    // Trimmed before it's measured, so the distance correction makes up what the spurs added.
    return { id, ...removeSpurs(route) };
  }

  // One loop as close to the target distance as we can get: if it comes back too long,
  // ask again with a proportionally smaller radius (and vice versa). Keeps the closest.
  async function loopNearTarget(start, goals, direction, id) {
    const targetKm = goals.distanceKm;
    const miss = (route) => Math.abs(route.distanceKm - targetKm);
    let radiusM = (targetKm * 1000) / LOOP_LENGTH_PER_RADIUS;
    let best = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let route;
      try {
        route = await fetchLoop(start, radiusM, direction, id);
      } catch (err) {
        if (best) break; // a correction failed; keep what we have
        throw err;
      }
      if (!best || miss(route) < miss(best)) best = route;
      if (miss(best) / targetKm <= DISTANCE_TOLERANCE) break;
      radiusM = Math.min(20000, Math.max(100, radiusM * (targetKm / route.distanceKm)));
    }
    return best;
  }

  // Up to `count` different loops from the same start, a few requests at a time.
  async function findLoops(start, goals, count) {
    const routes = [];
    let next = 0;
    let firstError = null;

    async function worker() {
      while (routes.length < count && next < DIRECTIONS.length) {
        const index = next++;
        try {
          routes.push(await loopNearTarget(start, goals, DIRECTIONS[index], 100 + index));
        } catch (err) {
          if (!firstError) firstError = err;
        }
      }
    }
    await Promise.all(Array.from({ length: PARALLEL_REQUESTS }, worker));

    if (routes.length === 0) throw firstError || new Error('BRouter found no loops here.');
    // Requests already in progress can finish after we have enough; keep only `count`.
    return routes.slice(0, count);
  }

  return { findLoops, routeBetween, removeSpurs };
})();
