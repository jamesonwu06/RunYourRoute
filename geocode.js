// geocode.js — address and place search for picking a start point.
// Uses OpenRouteService's search service (Pelias) with the same key (from config.js).

const Geocode = (() => {
  const URL = 'https://api.heigit.org/pelias/v1/autocomplete';

  // Places matching `text`, ranked toward `near` ({ lat, lng }) when given.
  // Returns [{ label, lat, lng }].
  async function search(text, near) {
    if (!hasOrsKey()) throw new Error(MISSING_KEY_MESSAGE);
    const params = new URLSearchParams({ text, size: '6' });
    if (near) {
      params.set('focus.point.lat', near.lat.toFixed(5));
      params.set('focus.point.lon', near.lng.toFixed(5));
    }
    const res = await fetch(`${URL}?${params}`, { headers: { Authorization: ORS_API_KEY } });
    if (!res.ok) throw new Error(`Search error ${res.status}`);
    const data = await res.json();
    return (data.features || []).map((f) => ({
      label: f.properties.label,
      lng: f.geometry.coordinates[0],
      lat: f.geometry.coordinates[1],
    }));
  }

  // Wires a text input to a dropdown of results.
  // onPick({ label, lat, lng }) is called when the user chooses one.
  // getNear() returns the point to rank results around (e.g. the map center).
  function attach(input, list, { onPick, getNear }) {
    let results = [];
    let active = -1;
    let timer = null;
    let latestQuery = 0;

    function render() {
      list.innerHTML = '';
      list.hidden = results.length === 0;
      results.forEach((r, i) => {
        const item = document.createElement('li');
        item.textContent = r.label;
        item.className = i === active ? 'active' : '';
        item.addEventListener('mousedown', (e) => { e.preventDefault(); pick(i); });
        list.appendChild(item);
      });
    }

    function pick(i) {
      const r = results[i];
      if (!r) return;
      input.value = r.label;
      results = [];
      render();
      onPick(r);
    }

    input.addEventListener('input', () => {
      clearTimeout(timer);
      const text = input.value.trim();
      if (text.length < 3) { results = []; render(); return; }
      timer = setTimeout(async () => {
        const query = ++latestQuery;
        try {
          const found = await search(text, getNear && getNear());
          if (query !== latestQuery) return; // a newer search already started
          results = found;
          active = -1;
          render();
        } catch (_) {
          results = [];
          render();
        }
      }, 300);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' && results.length) { active = (active + 1) % results.length; render(); e.preventDefault(); }
      else if (e.key === 'ArrowUp' && results.length) { active = (active - 1 + results.length) % results.length; render(); e.preventDefault(); }
      else if (e.key === 'Enter') { pick(active >= 0 ? active : 0); e.preventDefault(); }
      else if (e.key === 'Escape') { results = []; render(); }
    });

    input.addEventListener('blur', () => { results = []; render(); });
  }

  return { search, attach };
})();
