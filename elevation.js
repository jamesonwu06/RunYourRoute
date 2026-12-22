// elevation.js — climb/descent stats and the elevation chart.
//
// Coordinates everywhere are [lat, lng, elevationMeters], as routing.js produces them.

const Elevation = (() => {
  // Elevation data is noisy. Ignore wiggles smaller than this when totalling climb.
  const NOISE_M = 3;
  // Never stretch the chart's vertical axis over less than this many meters,
  // so a flat route looks flat instead of looking like a mountain range.
  const MIN_CHART_RANGE_M = 20;

  function haversineKm([lat1, lng1], [lat2, lng2]) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(a));
  }

  // Each point with its distance from the start: [{ d (km), e (m), lat, lng }]
  function profile(coords) {
    let d = 0;
    return coords.map((c, i) => {
      if (i > 0) d += haversineKm(coords[i - 1], c);
      return { d, e: c[2], lat: c[0], lng: c[1] };
    });
  }

  function stats(coords) {
    const elevs = coords.map((c) => c[2]).filter((e) => typeof e === 'number');
    if (elevs.length === 0) {
      return { hasData: false, ascentM: 0, descentM: 0, minM: null, maxM: null };
    }

    // Only count a change once it moves NOISE_M away from the last counted point.
    let ascent = 0;
    let descent = 0;
    let ref = elevs[0];
    for (const e of elevs) {
      const diff = e - ref;
      if (diff >= NOISE_M) { ascent += diff; ref = e; }
      else if (diff <= -NOISE_M) { descent -= diff; ref = e; }
    }

    return {
      hasData: true,
      ascentM: Math.round(ascent),
      descentM: Math.round(descent),
      minM: Math.round(Math.min(...elevs)),
      maxM: Math.round(Math.max(...elevs)),
    };
  }

  // Draws an SVG elevation profile into `container`.
  // opts.color: line color; opts.width / opts.height: size in pixels;
  // opts.units: 'imperial' for miles/feet labels (default km/m);
  // opts.onHover(point) / opts.onLeave(): for syncing a map marker.
  function renderChart(container, coords, opts = {}) {
    // Labels only; all the math below stays in km and meters.
    const imperial = opts.units === 'imperial';
    const fmtDist = (km, digits) => imperial ? `${(km / 1.609344).toFixed(digits)} mi` : `${km.toFixed(digits)} km`;
    const fmtElev = (m) => imperial ? `${Math.round(m * 3.28084)} ft` : `${Math.round(m)} m`;

    container.innerHTML = '';
    const pts = profile(coords).filter((p) => typeof p.e === 'number');
    if (pts.length < 2) {
      container.textContent = 'No elevation data for this route.';
      return;
    }

    const W = opts.width || 280, H = opts.height || 140;
    const PAD_L = 40, PAD_R = 8, PAD_T = 16, PAD_B = 22;
    const base = H - PAD_B;
    const totalKm = pts[pts.length - 1].d || 1;

    let minE = Math.min(...pts.map((p) => p.e));
    let maxE = Math.max(...pts.map((p) => p.e));
    if (maxE - minE < MIN_CHART_RANGE_M) {
      const mid = (maxE + minE) / 2;
      minE = mid - MIN_CHART_RANGE_M / 2;
      maxE = mid + MIN_CHART_RANGE_M / 2;
    }

    const x = (d) => PAD_L + (d / totalKm) * (W - PAD_L - PAD_R);
    const y = (e) => PAD_T + (1 - (e - minE) / (maxE - minE)) * (base - PAD_T);

    const line = pts.map((p, i) => `${i ? 'L' : 'M'}${x(p.d).toFixed(1)} ${y(p.e).toFixed(1)}`).join(' ');
    const area = `${line} L${x(totalKm).toFixed(1)} ${base} L${x(0).toFixed(1)} ${base} Z`;
    const color = opts.color || '#fc5200';

    container.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" style="display:block;overflow:visible;cursor:crosshair">
        <path d="${area}" fill="${color}" fill-opacity="0.15"></path>
        <path d="${line}" fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round"></path>
        <line x1="${PAD_L}" x2="${W - PAD_R}" y1="${base}" y2="${base}" stroke="#cbd2d9"></line>
        <text class="ax" x="${PAD_L - 4}" y="${PAD_T + 4}" text-anchor="end">${fmtElev(maxE)}</text>
        <text class="ax" x="${PAD_L - 4}" y="${base}" text-anchor="end">${fmtElev(minE)}</text>
        <text class="ax" x="${PAD_L}" y="${H - 6}">0</text>
        <text class="ax" x="${W - PAD_R}" y="${H - 6}" text-anchor="end">${fmtDist(totalKm, 1)}</text>
        <g class="hover" visibility="hidden">
          <line class="hover-line" y1="${PAD_T}" y2="${base}" stroke="#1f2933" stroke-dasharray="2 2"></line>
          <circle class="hover-dot" r="3.5" fill="#fff" stroke="#1f2933" stroke-width="1.5"></circle>
          <text class="ax hover-text" y="${PAD_T - 5}" text-anchor="middle"></text>
        </g>
        <rect x="${PAD_L}" y="${PAD_T}" width="${W - PAD_L - PAD_R}" height="${base - PAD_T}" fill="transparent"></rect>
      </svg>`;

    const svg = container.querySelector('svg');
    const hover = svg.querySelector('.hover');
    const hoverLine = svg.querySelector('.hover-line');
    const hoverDot = svg.querySelector('.hover-dot');
    const hoverText = svg.querySelector('.hover-text');

    // Closest profile point to distance d (binary search; distances are sorted).
    function nearest(d) {
      let lo = 0, hi = pts.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >> 1;
        if (pts[mid].d < d) lo = mid; else hi = mid;
      }
      return d - pts[lo].d < pts[hi].d - d ? pts[lo] : pts[hi];
    }

    svg.addEventListener('mousemove', (ev) => {
      const rect = svg.getBoundingClientRect();
      const px = ((ev.clientX - rect.left) / rect.width) * W;
      const d = Math.max(0, Math.min(totalKm, ((px - PAD_L) / (W - PAD_L - PAD_R)) * totalKm));
      const p = nearest(d);
      const cx = x(p.d), cy = y(p.e);

      hoverLine.setAttribute('x1', cx);
      hoverLine.setAttribute('x2', cx);
      hoverDot.setAttribute('cx', cx);
      hoverDot.setAttribute('cy', cy);
      hoverText.setAttribute('x', Math.max(PAD_L + 40, Math.min(W - PAD_R - 40, cx)));
      hoverText.textContent = `${fmtDist(p.d, 2)} · ${fmtElev(p.e)}`;
      hover.setAttribute('visibility', 'visible');
      if (opts.onHover) opts.onHover(p);
    });

    svg.addEventListener('mouseleave', () => {
      hover.setAttribute('visibility', 'hidden');
      if (opts.onLeave) opts.onLeave();
    });
  }

  // ---------- Elevation from terrain tiles ----------
  // For drawn routes: the same free terrain tiles the 3D map uses. Each tile is a PNG
  // whose pixel colors encode height (the "terrarium" format).
  const TERRAIN_TILES = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
  const TERRAIN_ZOOM = 14; // about 7 m per pixel on Long Island
  const tileCache = new Map(); // "x/y" -> Promise of pixel data (or null if it failed)

  function loadTile(x, y) {
    const key = `${x}/${y}`;
    if (!tileCache.has(key)) {
      tileCache.set(key, new Promise((resolve) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 256;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          resolve(ctx.getImageData(0, 0, 256, 256).data);
        };
        img.onerror = () => { tileCache.delete(key); resolve(null); }; // retry next time
        img.src = TERRAIN_TILES.replace('{z}', TERRAIN_ZOOM).replace('{x}', x).replace('{y}', y);
      }));
    }
    return tileCache.get(key);
  }

  // Heights in meters for a list of [lat, lng] points (null where a tile failed to load).
  function sampleTerrain(latlngs) {
    const n = 2 ** TERRAIN_ZOOM;
    return Promise.all(latlngs.map(async ([lat, lng]) => {
      const latR = (lat * Math.PI) / 180;
      const xf = ((lng + 180) / 360) * n;
      const yf = ((1 - Math.log(Math.tan(latR) + 1 / Math.cos(latR)) / Math.PI) / 2) * n;
      const tx = Math.floor(xf), ty = Math.floor(yf);
      const data = await loadTile(tx, ty);
      if (!data) return null;
      const px = Math.min(255, Math.floor((xf - tx) * 256));
      const py = Math.min(255, Math.floor((yf - ty) * 256));
      const i = (py * 256 + px) * 4;
      return data[i] * 256 + data[i + 1] + data[i + 2] / 256 - 32768;
    }));
  }

  return { stats, profile, renderChart, sampleTerrain, haversineKm, TERRAIN_TILES };
})();
