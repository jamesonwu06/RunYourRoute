// difficulty.js — scores each route and picks the ones that best fit the runner's goals.
//
// The score is "effort km": how long the run feels compared with flat pavement.
// All the tuning knobs are here at the top.

const Difficulty = (() => {
  // Every 100 m of climbing feels like this many extra flat km.
  const KM_PER_100M_CLIMB = 1;

  // Extra effort for softer or rougher ground, as a fraction (0.2 = 20% harder).
  const SURFACE_PENALTY = { paved: 0, gravel: 0.1, trail: 0.2, unknown: 0.05 };

  // Effort-km cutoffs for each label.
  const EASY_MAX_KM = 6;
  const MODERATE_MAX_KM = 13;

  // If the route averages this much climbing per km, bump it up one level.
  const STEEP_M_PER_KM = 25;

  // Routes with more than this many meters along major roads (expressways,
  // highways, primary roads) are left out. A little is allowed for crossing them.
  const MAX_MAJOR_ROAD_M = 100;

  const LEVELS = [
    { key: 'easy',     label: 'Easy',     color: '#16a34a' },
    { key: 'moderate', label: 'Moderate', color: '#d97706' },
    { key: 'hard',     label: 'Hard',     color: '#dc2626' },
  ];

  // Needs route.distanceKm, route.elevation (from Elevation.stats) and
  // route.surface (from Surface.breakdown).
  function rate(route) {
    const km = route.distanceKm;
    const climbM = route.elevation.ascentM;
    const s = route.surface;

    const flatEquivalentKm = km + (climbM / 100) * KM_PER_100M_CLIMB;
    const surfaceFactor = 1 + Object.keys(SURFACE_PENALTY)
      .reduce((sum, key) => sum + (s[key] / 100) * SURFACE_PENALTY[key], 0);
    const effortKm = flatEquivalentKm * surfaceFactor;

    let level = effortKm <= EASY_MAX_KM ? 0 : effortKm <= MODERATE_MAX_KM ? 1 : 2;
    const climbPerKm = km > 0 ? climbM / km : 0;
    const steep = climbPerKm >= STEEP_M_PER_KM;
    if (steep && level < 2) level += 1;

    return {
      ...LEVELS[level],
      level,
      effortKm: Math.round(effortKm * 10) / 10,
      climbPerKm: Math.round(climbPerKm),
      steep,
    };
  }

  // Sort candidate routes by how well they fit the goals and keep the best `count`.
  // Routes that run along major roads are dropped first (needs route.majorRoadM).
  // Then, in order of priority: matching difficulty, preferred surface, closeness to target distance.
  function choose(routes, goals, count = 3) {
    const notes = [];

    let pool = routes.filter(avoidsMajorRoads);
    if (pool.length === 0) {
      // Every loop uses a major road; show the ones that use the least.
      pool = [...routes].sort((a, b) => a.majorRoadM - b.majorRoadM).slice(0, count);
      notes.push('Every loop found here runs along a major road for part of the way. These use the least; try moving the start point.');
    }

    const wantedLevel = LEVELS.findIndex((l) => l.key === goals.difficulty); // -1 for "any"

    const difficultyMiss = (r) => (wantedLevel < 0 ? 0 : Math.abs(r.difficulty.level - wantedLevel));
    const surfaceShare = (r) => (goals.surface === 'any' ? 0 : r.surface[goals.surface]);
    const distanceMiss = (r) => Math.abs(r.distanceKm - goals.distanceKm);

    const sorted = [...pool].sort((a, b) =>
      difficultyMiss(a) - difficultyMiss(b) ||
      surfaceShare(b) - surfaceShare(a) ||
      distanceMiss(a) - distanceMiss(b));

    const picked = sorted.slice(0, count);

    if (wantedLevel >= 0 && picked.every((r) => difficultyMiss(r) > 0)) {
      notes.push(`No ${LEVELS[wantedLevel].label.toLowerCase()} loops found at this distance, so these are the closest matches.`);
    }
    if (goals.surface !== 'any' && picked.every((r) => surfaceShare(r) === 0)) {
      notes.push(`None of these loops use ${goals.surface} surfaces.`);
    }

    return { routes: picked, note: notes.join(' ') };
  }

  // Does this route stay off major roads (apart from short crossings)?
  function avoidsMajorRoads(route) {
    return route.majorRoadM <= MAX_MAJOR_ROAD_M;
  }

  return { LEVELS, rate, choose, avoidsMajorRoads };
})();
