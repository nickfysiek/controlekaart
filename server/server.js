import http from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGeocoder } from './geocode.js';
import { Reports } from './reports.js';
import { buildQueries, guessType } from './extract.js';
import { createCameras } from './sources/cameras.js';
import { createAnnouncements } from './sources/announcements.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const env = process.env;
const PORT = +env.PORT || 8080;
const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
const PUBLIC_DIR = path.join(ROOT, 'public');
const OSRM_URLS = (env.OSRM_URL || 'https://router.project-osrm.org/route/v1/driving,https://routing.openstreetmap.de/routed-car/route/v1/driving').split(',').map(u => u.trim()).filter(Boolean);
const NOMINATIM_URL = env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org';
const OVERPASS_URL = env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter,https://overpass.private.coffee/api/interpreter,https://overpass.kumi.systems/api/interpreter';
const REPORT_TOKEN = env.REPORT_TOKEN || '';          // optioneel: deel dit enkel met familie/collega's
// Voorkeursgebied voor plaatsen in geplakte berichten: west,noord,oost,zuid (standaard Oostende-Middelkerke)
const LOCAL_BOX = env.LOCAL_BOX || '2.68,51.27,3.03,51.10';
const CONTACT = env.CONTACT || 'zet-hier-je-mailadres';
const USER_AGENT = `controlekaart/0.1 (${CONTACT})`;
// Alleen meldingen binnen dit gebied (België + rand) om misbruik te beperken
const AREA = { s: 49.4, w: 2.5, n: 51.6, e: 6.5 };

await mkdir(DATA_DIR, { recursive: true });
const geocoder = createGeocoder({ baseUrl: NOMINATIM_URL, userAgent: USER_AGENT, dataDir: DATA_DIR });
const reports = new Reports(path.join(DATA_DIR, 'reports.json'));
await reports.load();
const cameras = createCameras({ overpassUrl: OVERPASS_URL, userAgent: USER_AGENT, dataDir: DATA_DIR });
const announcements = createAnnouncements({ dataDir: DATA_DIR, geocoder, userAgent: USER_AGENT });
if (!env.NO_SOURCES) { cameras.init(); announcements.init(); }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml', '.png': 'image/png'
};

function send(res, status, body, headers = {}) {
  const isObj = typeof body === 'object' && !Buffer.isBuffer(body);
  res.writeHead(status, {
    'Content-Type': isObj ? 'application/json; charset=utf-8' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers
  });
  res.end(isObj ? JSON.stringify(body) : body);
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 10_000) throw new Error('Body te groot'); chunks.push(c); }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

// Eenvoudige rate limiter per IP en bucket
const hits = new Map();
function limited(ip, bucket, max, windowMs) {
  const key = bucket + ip, now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr); return false;
}
setInterval(() => hits.clear(), 3600e3).unref();

function parseBbox(s) {
  const b = String(s || '').split(',').map(Number);
  if (b.length !== 4 || b.some(Number.isNaN)) return null;
  return b;
}
const inArea = (lat, lng) => lat >= AREA.s && lat <= AREA.n && lng >= AREA.w && lng <= AREA.e;
const clientIp = req => req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress || '?';

async function api(req, res, url) {
  const ip = clientIp(req);

  if (url.pathname === '/api/health') {
    return send(res, 200, { ok: true, cameras: cameras.status, announcements: announcements.status });
  }

  if (url.pathname === '/api/config') {
    return send(res, 200, { reportsNeedToken: !!REPORT_TOKEN });
  }

  if (url.pathname === '/api/controls' && req.method === 'GET') {
    const bbox = parseBbox(url.searchParams.get('bbox'));
    if (!bbox) return send(res, 400, { error: 'bbox=zuid,west,noord,oost vereist' });
    // Beperk de grootte van het gebied zodat een uitgezoomde kaart niet alles terugstuurt
    if ((bbox[2] - bbox[0]) > 1.5 || (bbox[3] - bbox[1]) > 2.5) return send(res, 200, { controls: [], tooWide: true });
    const userReports = reports.list(bbox).map(r => ({
      id: r.id, source: 'user', kind: r.type, lat: r.lat, lng: r.lng,
      label: { speed: 'Gemelde snelheidscontrole', alcohol: 'Gemelde alcoholcontrole', other: 'Gemelde controle' }[r.type],
      info: r.note || '', created: r.created, until: new Date(r.expires).toISOString(), votes: { still: r.still, gone: r.gone }
    }));
    return send(res, 200, { controls: [...cameras.list(bbox), ...announcements.list(bbox), ...userReports] });
  }

  if (url.pathname === '/api/geocode' && req.method === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    if (q.length < 3 || q.length > 120) return send(res, 400, { error: 'Zoekterm van 3 tot 120 tekens' });
    if (limited(ip, 'geo', 30, 60_000)) return send(res, 429, { error: 'Te veel zoekopdrachten' });
    try { return send(res, 200, { results: await geocoder.search(q) }); }
    catch (e) { return send(res, 502, { error: 'Zoekdienst niet bereikbaar: ' + e.message }); }
  }

  if (url.pathname === '/api/route' && req.method === 'GET') {
    const from = (url.searchParams.get('from') || '').split(',').map(Number);
    const to = (url.searchParams.get('to') || '').split(',').map(Number);
    if (from.length !== 2 || to.length !== 2 || [...from, ...to].some(Number.isNaN)) return send(res, 400, { error: 'from=lat,lng&to=lat,lng' });
    if (limited(ip, 'route', 60, 60_000)) return send(res, 429, { error: 'Te veel routeaanvragen' });
    // Meerdere routeservers: bij een fout of drukte de volgende proberen
    let lastErr = 'onbekende fout';
    for (const base of OSRM_URLS) {
      const target = `${base}/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson&steps=true`;
      try {
        const r = await fetch(target, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
        const j = await r.json().catch(() => null);
        if (r.ok && j?.code === 'Ok') return send(res, 200, j);
        if (j?.code === 'NoRoute') return send(res, 404, { error: 'Geen route gevonden tussen deze punten' });
        lastErr = `${new URL(base).host} gaf ${r.status}${j?.message ? ' (' + j.message + ')' : ''}`;
      } catch (e) { lastErr = `${new URL(base).host}: ${e.message}`; }
      console.warn('[route]', lastErr);
    }
    return send(res, 502, { error: 'Routeservice tijdelijk niet bereikbaar, probeer zo opnieuw (' + lastErr + ')' });
  }

  // Plaatsen zoeken in een bericht: eerst in het voorkeursgebied, dan in heel België
  async function findCandidates(text) {
    const found = [];
    for (const { q, strong, townOnly } of buildQueries(text)) {
      let rows = [];
      try { rows = await geocoder.search(q, LOCAL_BOX); } catch { /* zoekdienst even weg */ }
      let local = rows.length > 0;
      if (!rows.length && !townOnly) {
        try { rows = await geocoder.search(`${q}, België`); } catch { /* idem */ }
      }
      for (const r of rows.slice(0, strong ? 4 : 2)) {
        if (inArea(r.lat, r.lng) && !found.some(f => Math.abs(f.lat - r.lat) + Math.abs(f.lng - r.lng) < 0.002)) {
          found.push({ query: q, name: r.name, lat: r.lat, lng: r.lng, strong, local, townOnly: !!townOnly, hits: rows.length });
        }
      }
      if (found.length >= 5) break;
    }
    return found;
  }

  if (url.pathname === '/api/import' && req.method === 'POST') {
    if (REPORT_TOKEN && req.headers['x-token'] !== REPORT_TOKEN) return send(res, 401, { error: 'Token vereist' });
    if (limited(ip, 'imp', 10, 60_000)) return send(res, 429, { error: 'Te veel aanvragen' });
    const b = await readBody(req);
    const text = String(b.text || '').slice(0, 3000);
    return send(res, 200, { type: guessType(text), candidates: await findCandidates(text) });
  }

  // Voor de iPhone-opdracht: tekst in, melding meteen geplaatst als de plaats zeker is
  if (url.pathname === '/api/share' && req.method === 'POST') {
    if (REPORT_TOKEN && req.headers['x-token'] !== REPORT_TOKEN) return send(res, 401, { error: 'Token vereist' });
    if (limited(ip, 'imp', 10, 60_000)) return send(res, 429, { message: 'Te veel aanvragen, probeer zo meteen opnieuw' });
    const b = await readBody(req);
    const text = String(b.text || '').trim().slice(0, 3000);
    const source = String(b.source || 'Gedeeld bericht').slice(0, 60);
    const openUrl = `http://${req.headers.host}/?import=${encodeURIComponent(text.slice(0, 1500))}&source=${encodeURIComponent(source)}`;
    if (text.length < 5 || /^https?:\/\/\S+$/.test(text)) {
      return send(res, 200, { status: 'empty', message: 'Geen tekst gevonden. Kopieer de tekst van het bericht en probeer opnieuw.', open: '' });
    }
    const type = guessType(text);
    const c = await findCandidates(text);
    const best = c[0];
    // Lange straten komen terug in stukken; liggen die ver uit elkaar, dan is de plek niet zeker
    const spread = best ? Math.max(0, ...c.filter(x => x.query === best.query)
      .map(x => Math.hypot((x.lat - best.lat) * 111000, (x.lng - best.lng) * 70000))) : 0;
    // Zeker = straat (+ gemeente) met treffers binnen 600 m van elkaar
    const sure = best && !best.townOnly && (best.strong || (best.local && best.hits === 1)) && spread < 600;
    if (!sure) {
      return send(res, 200, { status: 'choose', message: c.length ? 'Kies de juiste plaats in de app' : 'Geen plaats gevonden, zet hem zelf op de kaart', open: openUrl });
    }
    const r = reports.add({ lat: best.lat, lng: best.lng, type, note: `Bron: ${source}`, ip });
    const kort = best.name.split(',').slice(0, 2).join(',');
    return send(res, 201, { status: 'added', id: r.id, message: `Toegevoegd: ${kort}`, open: '' });
  }

  if (url.pathname === '/api/reports' && req.method === 'POST') {
    if (REPORT_TOKEN && req.headers['x-token'] !== REPORT_TOKEN) return send(res, 401, { error: 'Token vereist' });
    if (limited(ip, 'rep', 10, 3600e3)) return send(res, 429, { error: 'Te veel meldingen, probeer later opnieuw' });
    const b = await readBody(req);
    if (typeof b.lat !== 'number' || typeof b.lng !== 'number' || !inArea(b.lat, b.lng)) return send(res, 400, { error: 'Ongeldige locatie' });
    try { const r = reports.add({ lat: b.lat, lng: b.lng, type: b.type, note: b.note, ip }); return send(res, 201, { id: r.id }); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }

  const vote = url.pathname.match(/^\/api\/reports\/([\w-]+)\/vote$/);
  if (vote && req.method === 'POST') {
    if (REPORT_TOKEN && req.headers['x-token'] !== REPORT_TOKEN) return send(res, 401, { error: 'Token vereist' });
    if (limited(ip, 'vote', 60, 3600e3)) return send(res, 429, { error: 'Te veel stemmen' });
    const b = await readBody(req);
    try { const r = reports.vote(vote[1], b.vote); return send(res, r ? 200 : 404, r ? { ok: true } : { error: 'Niet gevonden of al verlopen' }); }
    catch (e) { return send(res, 400, { error: e.message }); }
  }

  return send(res, 404, { error: 'Onbekend endpoint' });
}

async function serveStatic(res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) return send(res, 403, 'Verboden');
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff' });
    res.end(data);
  } catch { send(res, 404, 'Niet gevonden'); }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  try {
    if (url.pathname.startsWith('/api/')) await api(req, res, url);
    else if (req.method === 'GET' || req.method === 'HEAD') await serveStatic(res, decodeURIComponent(url.pathname));
    else send(res, 405, 'Methode niet toegestaan');
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Serverfout' });
  }
});

server.listen(PORT, () => console.log(`Controlekaart draait op http://localhost:${PORT}`));
