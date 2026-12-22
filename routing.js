// routing.js — finds loop routes of a target length.
// Tries BRouter first (brouter.js); OpenRouteService below is the fallback.
//
// The API key (ORS_API_KEY) lives in config.js, which is kept out of git.
// To set it up, copy config.example.js to config.js and paste your key there.
// Note: anyone who views the page in a browser can see the key. Fine for personal use;
// put a small server in front of it before making the site public.

// True when config.js has loaded with a real key.
function hasOrsKey() {
  return typeof ORS_API_KEY !== 'undefined' && ORS_API_KEY && ORS_API_KEY !== 'PASTE_YOUR_KEY_HERE';
}
const MISSING_KEY_MESSAGE = 'No API key found. Copy config.example.js to config.js and add your OpenRouteService key.';

const Routing = (() => {
  // api.openrouteservice.org was shut down in Nov 2026 (returns 410); same API, new address.
  const ORS_URL = 'https://api.heigit.org/openrouteservice/v2/directions';
  // Ask for more loops than we show, so difficulty.js has options to filter.
  // (Free tier allows ~40 route requests per minute.)
  const ROUTE_COUNT = 5;
  // Extra loops to try when too few of the first ones pass the major-road check.
  const EXTRA_ROUTE_COUNT = 5;

  // ORS treats the requested length loosely (a 5 km request can return 11 km),
  // so each loop is re-requested with a corrected length until it's close enough.
  const DISTANCE_TOLERANCE = 0.1; // accept loops within 10% of the target
  const MAX_ATTEMPTS = 3;         // per loop: 1 request + up to 2 corrections

  // Trail runners get the hiking profile (prefers paths); everyone else gets walking.
  function profileFor(goals) {
    return goals.surface === 'trail' ? 'foot-hiking' : 'foot-walking';
  }

  // One loop route of roughly `lengthM` meters. `seed` makes ORS pick a different loop shape.
  async function fetchLoop(start, goals, seed, lengthM) {
    const res = await fetch(`${ORS_URL}/${profileFor(goals)}/geojson`, {
      method: 'POST',
      headers: {
        'Authorization': ORS_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        coordinates: [[start.lng, start.lat]], // ORS wants [lng, lat]
        elevation: true,
        extra_info: ['surface', 'steepness', 'waytype'], // used in steps 3–5
        options: {
          round_trip: {
            length: Math.round(lengthM),
            points: 5,
            seed,
          },
        },
      }),
    });

    if (!res.ok) {
      let message = `OpenRouteService error ${res.status}`;
      try {
        const body = await res.json();
        if (body.error) message += `: ${body.error.message || body.error}`;
      } catch (_) { /* response wasn't JSON */ }
      throw new Error(message);
    }

    const data = await res.json();
    const feature = data.features[0];

    const route = {
      id: seed,
      // Our data uses [lat, lng]; keep elevation as the third value.
      coords: feature.geometry.coordinates.map(([lng, lat, ele]) => [lat, lng, ele]),
      distanceKm: feature.properties.summary.distance / 1000,
      feature, // response kept for its surface/way-type info (feature.properties.extras)
    };
    // Cut out dead-end spurs (see brouter.js), before the distance is checked against the target.
    return BRouter.removeSpurs(route);
  }

  // One loop whose real distance is as close to the target as we can get.
  // If ORS returns a loop that's too long, ask again with a proportionally shorter
  // length (and vice versa). Keeps the closest result.
  async function fetchLoopNearTarget(start, goals, seed) {
    const targetM = goals.distanceKm * 1000;
    const missM = (route) => Math.abs(route.distanceKm * 1000 - targetM);
    let requestM = targetM;
    let best = null;

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let route;
      try {
        route = await fetchLoop(start, goals, seed, requestM);
      } catch (err) {
        if (best) break; // a correction failed; keep what we have
        throw err;
      }

      if (!best || missM(route) < missM(best)) best = route;
      if (missM(best) / targetM <= DISTANCE_TOLERANCE) break;

      requestM = Math.max(200, requestM * (targetM / (route.distanceKm * 1000)));
    }
    return best;
  }

  // Loops for a list of seeds, fetched in parallel. Failed ones are left out.
  async function fetchBatch(start, goals, seeds) {
    const results = await Promise.allSettled(seeds.map((s) => fetchLoopNearTarget(start, goals, s)));
    return {
      routes: results.filter((r) => r.status === 'fulfilled').map((r) => r.value),
      firstError: (results.find((r) => r.status === 'rejected') || {}).reason,
    };
  }

  // Several different loops from the same start point, from BRouter (see brouter.js).
  // BRouter avoids major roads while building loops and needs no key. If it fails
  // (its public server is volunteer-run), fall back to OpenRouteService.
  //
  // options.isAcceptable(route): optional check (e.g. "avoids major roads").
  // options.wanted: how many loops we'd like to end up with.
  async function findLoopRoutes(start, goals, options = {}) {
    let brouterError = null;
    try {
      return await BRouter.findLoops(start, goals, ROUTE_COUNT);
    } catch (err) {
      brouterError = err;
      console.warn('BRouter failed; falling back to OpenRouteService.', err);
    }

    if (!hasOrsKey()) {
      throw new Error(`Couldn't find routes (${brouterError.message}). ${MISSING_KEY_MESSAGE}`);
    }
    return findOrsLoopRoutes(start, goals, options);
  }

  // OpenRouteService version (the fallback). Its loops can run along major roads, so
  // any that fail options.isAcceptable are topped up with extra requests.
  async function findOrsLoopRoutes(start, goals, options = {}) {
    const isAcceptable = options.isAcceptable || (() => true);
    const wanted = options.wanted || 3;

    const firstSeeds = Array.from({ length: ROUTE_COUNT }, (_, i) => i + 1);
    const first = await fetchBatch(start, goals, firstSeeds);
    if (first.routes.length === 0) {
      throw first.firstError; // every request failed; show the first error
    }

    // Top up only when too few loops pass the check. Ask for a spare per missing loop,
    // since extra loops can fail the check too.
    const missing = wanted - first.routes.filter(isAcceptable).length;
    if (missing <= 0) return first.routes;

    const extraCount = Math.min(EXTRA_ROUTE_COUNT, missing * 2);
    const extraSeeds = Array.from({ length: extraCount }, (_, i) => ROUTE_COUNT + i + 1);
    const extra = await fetchBatch(start, goals, extraSeeds); // errors here (e.g. rate limit) are ignored
    return first.routes.concat(extra.routes);
  }

  return { findLoopRoutes };
})();
