// Vaste flitspalen en trajectcontroles uit OpenStreetMap (Overpass API).
// Eén keer per dag ophalen voor heel België; bij een fout blijft de oude cache gebruikt.
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const QUERY = `[out:json][timeout:120];
area["ISO3166-1"="BE"][admin_level=2]->.be;
(
  node["highway"="speed_camera"](area.be);
  node["enforcement"="maxspeed"]["highway"!="speed_camera"](area.be);
);
out body;`;

export function createCameras({ overpassUrl, userAgent, dataDir }) {
  const file = path.join(dataDir, 'cameras.json');
  let items = [];
  let fetchedAt = 0;
  let status = 'nog niet geladen';

  async function init() {
    try {
      const j = JSON.parse(await readFile(file, 'utf8'));
      items = j.items; fetchedAt = j.fetchedAt; status = `cache van ${new Date(fetchedAt).toISOString()}`;
    } catch { /* geen cache */ }
    refreshIfStale();
    setInterval(refreshIfStale, 6 * 3600e3).unref();
  }

  async function refreshIfStale() {
    if (Date.now() - fetchedAt < 24 * 3600e3) return;
    try {
      const res = await fetch(overpassUrl, {
        method: 'POST',
        headers: { 'User-Agent': userAgent, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(QUERY),
        signal: AbortSignal.timeout(150000)
      });
      if (!res.ok) throw new Error(`Overpass ${res.status}`);
      const data = await res.json();
      items = data.elements.filter(e => e.type === 'node').map(e => ({
        id: 'osm-' + e.id,
        source: 'osm',
        kind: 'camera',
        lat: e.lat, lng: e.lon,
        label: 'Vaste flitspaal',
        info: e.tags?.maxspeed ? `Limiet ${e.tags.maxspeed} km/u` : (e.tags?.enforcement === 'average_speed' ? 'Trajectcontrole' : '')
      }));
      fetchedAt = Date.now();
      status = `${items.length} camera's, ververst ${new Date(fetchedAt).toISOString()}`;
      await writeFile(file, JSON.stringify({ fetchedAt, items }));
      console.log('[cameras]', status);
    } catch (err) {
      status = `fout bij verversen: ${err.message}` + (items.length ? ' (oude cache in gebruik)' : '');
      console.warn('[cameras]', status);
    }
  }

  function list([s, w, n, e]) {
    return items.filter(c => c.lat >= s && c.lat <= n && c.lng >= w && c.lng <= e);
  }

  return { init, list, get status() { return status; } };
}
