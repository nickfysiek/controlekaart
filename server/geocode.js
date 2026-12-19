// Geocoding via Nominatim, met cache op schijf en maximaal 1 aanvraag per seconde
// (vereiste van het publieke Nominatim-gebruiksbeleid).
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function createGeocoder({ baseUrl, userAgent, dataDir }) {
  const cacheFile = path.join(dataDir, 'geocode-cache.json');
  let cache = {};
  let loaded = false;
  let chain = Promise.resolve();
  let last = 0;

  async function load() {
    if (loaded) return;
    loaded = true;
    try { cache = JSON.parse(await readFile(cacheFile, 'utf8')); } catch { cache = {}; }
  }

  function throttled(fn) {
    const run = chain.then(async () => {
      const wait = Math.max(0, last + 1100 - Date.now());
      if (wait) await new Promise(r => setTimeout(r, wait));
      try { return await fn(); } finally { last = Date.now(); }
    });
    chain = run.catch(() => {});
    return run;
  }

  async function fetchJson(params) {
    const url = `${baseUrl}/search?${new URLSearchParams({ format: 'jsonv2', addressdetails: '0', ...params })}`;
    const res = await fetch(url, { headers: { 'User-Agent': userAgent, 'Accept-Language': 'nl' }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Nominatim ${res.status}`);
    return res.json();
  }

  // Zoekopdracht van een gebruiker (meerdere resultaten)
  // viewbox = 'west,noord,oost,zuid'; met bounded zoekt hij alleen daarbinnen
  async function search(q, viewbox) {
    await load();
    const key = (viewbox ? 'b:' + viewbox + ':' : 'q:') + q.trim().toLowerCase();
    if (cache[key]) return cache[key];
    const params = { q, limit: '6', countrycodes: 'be,nl,lu,fr,de' };
    if (viewbox) Object.assign(params, { viewbox, bounded: '1' });
    const rows = await throttled(() => fetchJson(params));
    const out = rows.map(r => ({ name: r.display_name, lat: +r.lat, lng: +r.lon }));
    cache[key] = out;
    save();
    return out;
  }

  // Eén adres -> één punt (voor aankondigingen)
  async function point(query) {
    const r = await search(query);
    return r[0] || null;
  }

  let timer = null;
  function save() {
    clearTimeout(timer);
    timer = setTimeout(() => writeFile(cacheFile, JSON.stringify(cache)).catch(() => {}), 2000);
  }

  return { search, point };
}
