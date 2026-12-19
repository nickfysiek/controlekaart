// Aangekondigde politiecontroles.
//
// Er bestaat geen centrale open API: elke politiezone en elke gouverneur publiceert op een eigen manier.
// Daarom twee ingangen, allebei geocodeerd naar een punt op de kaart:
//   1. data/announcements.json  - handmatige lijst (of door jou geautomatiseerd ingevuld)
//   2. data/sources.json        - webpagina's die periodiek worden opgehaald en per regel worden ontleed
//
// Formaat announcements.json:
//   [{ "street": "Noordlaan", "municipality": "Lokeren", "from": "2026-12-19T06:00", "to": "2026-12-19T18:00",
//      "type": "speed", "note": "Snelheidscontrole" }]
//
// Formaat sources.json:
//   [{ "id": "pz-voorbeeld", "name": "PZ Voorbeeld", "url": "https://...", "municipality": "Lokeren",
//      "lineRegex": "(?<day>\\d{1,2})/(?<month>\\d{1,2})\\s+(?<street>[A-Za-zÀ-ÿ' .-]+?)\\s+\\d{2,3}\\s*$",
//      "type": "speed", "enabled": true }]
//   Benoemde groepen: street (verplicht), day + month (optioneel), municipality (optioneel).
import { readFile } from 'node:fs/promises';
import path from 'node:path';

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|li|tr|h\d|br)>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
    .replace(/[ \t]+/g, ' ');
}

const KINDS = { speed: 'Snelheidscontrole', alcohol: 'Alcoholcontrole', other: 'Controle' };

export function createAnnouncements({ dataDir, geocoder, userAgent }) {
  let items = [];
  let status = 'nog niet geladen';

  async function readJson(name) {
    try { return JSON.parse(await readFile(path.join(dataDir, name), 'utf8')); } catch { return []; }
  }

  async function fromSource(src) {
    const res = await fetch(src.url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`${src.id}: HTTP ${res.status}`);
    const text = stripHtml(await res.text());
    const re = new RegExp(src.lineRegex, 'i');
    const year = new Date().getFullYear();
    const out = [];
    for (const line of text.split('\n')) {
      const m = line.trim().match(re);
      if (!m?.groups?.street) continue;
      const g = m.groups;
      let from, to;
      if (g.day && g.month) {
        from = new Date(year, +g.month - 1, +g.day, 0, 0);
        to = new Date(year, +g.month - 1, +g.day, 23, 59);
      } else {
        from = new Date(); to = new Date(Date.now() + 24 * 3600e3);
      }
      out.push({
        street: g.street.trim(), municipality: (g.municipality || src.municipality || '').trim(),
        from: from.toISOString(), to: to.toISOString(), type: src.type || 'speed',
        note: src.name, sourceName: src.name
      });
    }
    return out;
  }

  async function refresh() {
    const raw = [];
    const errors = [];
    for (const a of await readJson('announcements.json')) raw.push({ ...a, sourceName: 'Handmatig' });
    for (const src of await readJson('sources.json')) {
      if (src.enabled === false) continue;
      try { raw.push(...await fromSource(src)); } catch (e) { errors.push(e.message); }
    }
    const now = Date.now();
    const active = raw.filter(a => new Date(a.to).getTime() > now - 3600e3);
    const out = [];
    for (const a of active) {
      try {
        const q = [a.street, a.municipality, 'België'].filter(Boolean).join(', ');
        const p = await geocoder.point(q);
        if (!p) { errors.push(`niet gevonden: ${q}`); continue; }
        out.push({
          id: 'pol-' + Buffer.from(q + a.from).toString('base64url').slice(0, 24),
          source: 'police', kind: a.type || 'speed', lat: p.lat, lng: p.lng,
          label: `${KINDS[a.type] || 'Controle'} (aangekondigd)`,
          info: `${a.street}${a.municipality ? ', ' + a.municipality : ''} · ${a.sourceName}`,
          from: a.from, until: a.to
        });
      } catch (e) { errors.push(e.message); }
    }
    items = out;
    status = `${items.length} aankondigingen` + (errors.length ? `, ${errors.length} fout(en): ${errors.slice(0, 3).join(' | ')}` : '');
    console.log('[aankondigingen]', status);
  }

  async function init() {
    refresh().catch(e => { status = 'fout: ' + e.message; });
    setInterval(() => refresh().catch(() => {}), 3600e3).unref();
  }

  function list([s, w, n, e]) {
    const now = Date.now();
    return items.filter(c => c.lat >= s && c.lat <= n && c.lng >= w && c.lng <= e
      && new Date(c.until).getTime() > now && new Date(c.from).getTime() < now + 12 * 3600e3);
  }

  return { init, list, refresh, get status() { return status; } };
}
