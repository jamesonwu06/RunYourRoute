// surface.js — turns OpenRouteService surface codes into runner-friendly categories,
// colors the map by surface, and works out the percentage breakdown.

const Surface = (() => {
  const CATEGORIES = {
    paved:   { label: 'Paved',   color: '#475569' },
    gravel:  { label: 'Gravel',  color: '#d97706' },
    trail:   { label: 'Trail',   color: '#16a34a' },
    unknown: { label: 'Unknown', color: '#cbd5e1' },
  };
  const ORDER = ['paved', 'gravel', 'trail', 'unknown'];

  // OpenRouteService surface codes:
  // https://giscience.github.io/openrouteservice/api-reference/endpoints/directions/extra-info/surface
  const ORS_CODES = {
    0: 'unknown',  // Unknown
    1: 'paved',    // Paved
    2: 'gravel',   // Unpaved
    3: 'paved',    // Asphalt
    4: 'paved',    // Concrete
    5: 'paved',    // Cobblestone
    6: 'paved',    // Metal
    7: 'paved',    // Wood (boardwalks)
    8: 'gravel',   // Compacted gravel
    9: 'gravel',   // Fine gravel
    10: 'gravel',  // Gravel
    11: 'trail',   // Dirt
    12: 'trail',   // Ground
    13: 'unknown', // Ice
    14: 'paved',   // Paving stones
    15: 'trail',   // Sand
    16: 'trail',   // Woodchips
    17: 'trail',   // Grass
    18: 'paved',   // Grass paver
  };

  function categoryOf(code) {
    return ORS_CODES[code] || 'unknown';
  }

  // Many streets (especially in the US) have no surface recorded in OpenStreetMap.
  // For those stretches, guess the surface from the kind of way it is.
  // OpenRouteService way type codes:
  // https://giscience.github.io/openrouteservice/api-reference/endpoints/directions/extra-info/waytype
  const SURFACE_FROM_WAYTYPE = {
    1: 'paved',   // State road (major road)
    2: 'paved',   // Road
    3: 'paved',   // Street
    4: 'trail',   // Path (usually park/woods trails when no surface is recorded)
    5: 'gravel',  // Track
    6: 'paved',   // Cycleway
    7: 'paved',   // Footway (mostly sidewalks)
    8: 'paved',   // Steps
  };

  // Way types counted as "major roads": expressways, highways, primary/trunk roads.
  const MAJOR_ROAD_WAYTYPES = new Set([1]);

  function extra(route, name) {
    const extras = route.feature && route.feature.properties && route.feature.properties.extras;
    return extras && extras[name];
  }

  // ORS gives [fromPoint, toPoint, code] ranges; turn them into one code per stretch
  // between consecutive points (stretch i runs from point i to point i+1).
  function codesPerStretch(info, stretchCount) {
    const codes = new Array(stretchCount).fill(null);
    if (!info || !info.values) return codes;
    for (const [from, to, code] of info.values) {
      for (let i = from; i < to && i < stretchCount; i++) codes[i] = code;
    }
    return codes;
  }

  // Every stretch of the route with its category, whether the category was guessed,
  // whether it's on a major road, and its length. Computed once per route.
  function stretches(route) {
    if (route._stretches) return route._stretches;

    const prof = Elevation.profile(route.coords);
    const count = Math.max(route.coords.length - 1, 0);
    const surfaceCodes = codesPerStretch(extra(route, 'surface'), count);
    const wayCodes = codesPerStretch(extra(route, 'waytype'), count);

    const list = [];
    for (let i = 0; i < count; i++) {
      let category = surfaceCodes[i] === null ? 'unknown' : categoryOf(surfaceCodes[i]);
      let assumed = false;
      if (category === 'unknown' && SURFACE_FROM_WAYTYPE[wayCodes[i]]) {
        category = SURFACE_FROM_WAYTYPE[wayCodes[i]];
        assumed = true;
      }
      list.push({
        from: i,
        category,
        assumed,
        majorRoad: MAJOR_ROAD_WAYTYPES.has(wayCodes[i]),
        km: prof[i + 1].d - prof[i].d,
      });
    }
    route._stretches = list;
    return list;
  }

  // { paved, gravel, trail, unknown } as whole percentages of the route,
  // plus `assumed`: the percentage whose surface was guessed from the way type.
  function breakdown(route) {
    const totals = { paved: 0, gravel: 0, trail: 0, unknown: 0 };
    let assumedKm = 0;
    let totalKm = 0;
    for (const s of stretches(route)) {
      totals[s.category] += s.km;
      if (s.assumed) assumedKm += s.km;
      totalKm += s.km;
    }

    const result = { paved: 0, gravel: 0, trail: 0, unknown: 0, assumed: 0 };
    if (totalKm === 0) {
      result.unknown = 100;
      return result;
    }
    for (const key of ORDER) result[key] = Math.round((totals[key] / totalKm) * 100);
    result.assumed = Math.round((assumedKm / totalKm) * 100);
    return result;
  }

  // Meters of the route that run along major roads.
  function majorRoadM(route) {
    const km = stretches(route).filter((s) => s.majorRoad).reduce((sum, s) => sum + s.km, 0);
    return Math.round(km * 1000);
  }

  // Pieces of the route, each with one surface category, for coloring the map.
  // Neighbouring stretches with the same category are joined into one piece.
  function segments(route) {
    const latlngs = route.coords.map(([lat, lng]) => [lat, lng]);
    const list = stretches(route);
    if (list.length === 0) return [{ category: 'unknown', latlngs }];

    const pieces = [];
    for (const s of list) {
      const last = pieces[pieces.length - 1];
      if (last && last.category === s.category) {
        last.latlngs.push(latlngs[s.from + 1]);
      } else {
        pieces.push({ category: s.category, latlngs: [latlngs[s.from], latlngs[s.from + 1]] });
      }
    }
    return pieces;
  }

  // The parts of the route on major roads, as lists of [lat, lng], for marking on the map.
  function majorRoadSegments(route) {
    const latlngs = route.coords.map(([lat, lng]) => [lat, lng]);
    const pieces = [];
    let current = null;
    for (const s of stretches(route)) {
      if (!s.majorRoad) { current = null; continue; }
      if (!current) { current = [latlngs[s.from]]; pieces.push(current); }
      current.push(latlngs[s.from + 1]);
    }
    return pieces;
  }

  // A thin stacked bar showing the breakdown.
  function barHTML(bd) {
    const parts = ORDER
      .filter((key) => bd[key] > 0)
      .map((key) => `<span style="width:${bd[key]}%;background:${CATEGORIES[key].color}" title="${CATEGORIES[key].label} ${bd[key]}%"></span>`)
      .join('');
    return `<div class="surface-bar">${parts}</div>`;
  }

  // Legend rows with percentages, for the detail panel.
  function listHTML(bd) {
    const note = bd.assumed > 0
      ? `<div class="surface-note">${bd.assumed}% of this route has no surface recorded; it's estimated from the type of road or path.</div>`
      : '';
    return note + ORDER
      .filter((key) => bd[key] > 0)
      .map((key) => `
        <div class="surface-row">
          <span class="surface-dot" style="background:${CATEGORIES[key].color}"></span>
          <span>${CATEGORIES[key].label}</span>
          <span class="surface-pct">${bd[key]}%</span>
        </div>`)
      .join('');
  }

  // Map legend explaining the surface colors (and the major-road marking).
  const MAJOR_ROAD_COLOR = '#dc2626';
  function legendHTML() {
    return '<strong>Surface</strong>' + ORDER.map((key) => `
      <div><span class="surface-dot" style="background:${CATEGORIES[key].color}"></span>${CATEGORIES[key].label}</div>`).join('') +
      `<div><span class="surface-dot dashed" style="border-color:${MAJOR_ROAD_COLOR}"></span>Major road</div>`;
  }

  return {
    CATEGORIES, MAJOR_ROAD_COLOR,
    breakdown, majorRoadM, segments, majorRoadSegments,
    barHTML, listHTML, legendHTML,
  };
})();
