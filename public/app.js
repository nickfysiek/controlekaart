import { haversine, bearing, angleDiff, prepareRoute, project, fmtDist, fmtDuration, instruction } from './geo.js';

const $ = id => document.getElementById(id);
const API = new URLSearchParams(location.search).get('api') || '';   // leeg = zelfde server
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* privémodus */ } }
};

// ---------- Kaart (MapLibre: vectorkaart met 3D) ----------
// Coördinaten: de app werkt intern met [lat, lng]; MapLibre wil [lng, lat]. Omzetten gebeurt enkel hier.
const STYLE_DAY = 'https://tiles.openfreemap.org/styles/liberty';
const STYLE_NIGHT = 'https://tiles.openfreemap.org/styles/dark';

// Zonnestand (benadering, ±1°) om automatisch naar de nachtkaart te gaan
function sunAltitude(date, lat, lng) {
  const r = Math.PI / 180, d = date / 86400000 - 10957.5;
  const g = (357.529 + 0.98560028 * d) * r, q = 280.459 + 0.98564736 * d;
  const L = (q + 1.915 * Math.sin(g) + 0.020 * Math.sin(2 * g)) * r, e = (23.439 - 0.00000036 * d) * r;
  const ra = Math.atan2(Math.cos(e) * Math.sin(L), Math.cos(L)), dec = Math.asin(Math.sin(e) * Math.sin(L));
  const gmst = ((18.697374558 + 24.06570982441908 * d) % 24) * 15;
  const ha = (gmst + lng) * r - ra;
  return Math.asin(Math.sin(lat * r) * Math.sin(dec) + Math.cos(lat * r) * Math.cos(dec) * Math.cos(ha)) / r;
}
const isNight = (lat = 51.2, lng = 2.9) => sunAltitude(Date.now(), lat, lng) < -4;
let night = isNight();
const STYLE_URL = night ? STYLE_NIGHT : STYLE_DAY;
const RASTER_STYLE = {   // reserve als de vectorkaart niet laadt
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }]
};
const ll = ([lat, lng]) => [lng, lat];
const map = new maplibregl.Map({
  container: 'map', style: STYLE_URL, center: [3.72, 51.05], zoom: 12,
  attributionControl: { compact: true }, pitchWithRotate: true, maxPitch: 80
});
let styleFailed = false;
map.on('error', e => {
  if (!styleFailed && !map.isStyleLoaded() && /style|fetch|Failed/i.test(String(e?.error?.message || ''))) {
    styleFailed = true; map.setStyle(RASTER_STYLE);
  }
});

// Bounds in [lat, lng]-stijl, met marge
function viewBounds(pad = 0) {
  const b = map.getBounds();
  const dLat = (b.getNorth() - b.getSouth()) * pad, dLng = (b.getEast() - b.getWest()) * pad;
  return makeBounds(b.getSouth() - dLat, b.getWest() - dLng, b.getNorth() + dLat, b.getEast() + dLng);
}
function makeBounds(s, w, n, e) {
  return { getSouth: () => s, getWest: () => w, getNorth: () => n, getEast: () => e,
    contains: ([lat, lng]) => lat >= s && lat <= n && lng >= w && lng <= e };
}

// Route, bestemming en 3D-gebouwen (opnieuw toevoegen na elke stijlwissel)
let routeCoords = [];
function addOverlays() {
  if (!map.getSource('route')) {
    map.addSource('route', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: routeCoords } } });
    map.addLayer({ id: 'route-casing', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#0b3f8a', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 6, 17, 16] } });
    map.addLayer({ id: 'route', type: 'line', source: 'route', layout: { 'line-join': 'round', 'line-cap': 'round' },
      paint: { 'line-color': '#1d6fdc', 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 4, 17, 11] } });
  }
  // 3D-gebouwen: de stijl heeft ze meestal al; anders zelf toevoegen
  const style = map.getStyle();
  const vec = Object.entries(style.sources).find(([, src]) => src.type === 'vector');
  if (!style.layers.some(l => l.type === 'fill-extrusion') && vec) {
    try {
      map.addLayer({ id: 'buildings-3d', type: 'fill-extrusion', source: vec[0], 'source-layer': 'building', minzoom: 14,
        paint: { 'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0] } }, 'route-casing');
    } catch { /* geen gebouwlaag in deze kaart */ }
  }
  // Gebouwen: kleur volgens hoogte, lichte verloop van onder naar boven, zon schuin van opzij
  for (const l of map.getStyle().layers.filter(l => l.type === 'fill-extrusion')) {
    try {
      map.setPaintProperty(l.id, 'fill-extrusion-color', night
        ? ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, '#2b3242', 30, '#3a4357', 80, '#4b5670']
        : ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 8], 0, '#e4ded4', 30, '#d6cfc4', 80, '#c3bdb6']);
      map.setPaintProperty(l.id, 'fill-extrusion-opacity', 0.92);
      map.setPaintProperty(l.id, 'fill-extrusion-vertical-gradient', true);
    } catch { /* oudere stijl */ }
  }
  try { map.setLight({ anchor: 'map', position: [1.3, 225, 35], intensity: night ? 0.25 : 0.45, color: night ? '#a8b4d8' : '#fff6e8' }); } catch { /* geen licht */ }
  // Lucht, horizon en nevel in de verte
  try {
    map.setSky(night
      ? { 'sky-color': '#0b1426', 'horizon-color': '#22314f', 'fog-color': '#1a2338', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.6, 'fog-ground-blend': 0.75, 'atmosphere-blend': 0.6 }
      : { 'sky-color': '#7fb6ea', 'horizon-color': '#dfeaf5', 'fog-color': '#e8eef4', 'sky-horizon-blend': 0.5, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.8, 'atmosphere-blend': 0.7 });
  } catch { /* lucht niet ondersteund */ }
  // De auto: schaduw + carrosserie + cabine, als 3D-blokken op de weg
  if (!map.getSource('car')) {
    map.addSource('car', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer({ id: 'car-shadow', type: 'fill', source: 'car', filter: ['==', ['get', 'part'], 'shadow'],
      paint: { 'fill-color': '#000', 'fill-opacity': 0.35 } });
    map.addLayer({ id: 'car', type: 'fill-extrusion', source: 'car', filter: ['!=', ['get', 'part'], 'shadow'],
      paint: { 'fill-extrusion-color': ['get', 'color'], 'fill-extrusion-base': ['get', 'base'],
        'fill-extrusion-height': ['get', 'height'], 'fill-extrusion-opacity': 1, 'fill-extrusion-vertical-gradient': true } });
  }
}

// Auto-vorm in meter rond (0,0), neus naar het noorden; schaal volgens zoom zodat hij altijd ~44 px lang is
function carFeatures(lat, lng, bearingDeg, zoom) {
  const mpp = 78271.517 * Math.cos(lat * Math.PI / 180) / 2 ** zoom;   // meter per pixel (512-tegels)
  const Ln = 64 * mpp, W = Ln * 0.46;
  const rad = bearingDeg * Math.PI / 180, cs = Math.cos(rad), sn = Math.sin(rad);
  const toLL = ([x, y]) => {   // x naar rechts, y vooruit (meter) -> lng/lat
    const e = x * cs + y * sn, n = -x * sn + y * cs;
    return [lng + e / (111320 * Math.cos(lat * Math.PI / 180)), lat + n / 110540];
  };
  const poly = pts => ({ type: 'Polygon', coordinates: [[...pts, pts[0]].map(toLL)] });
  const rr = (w, l, y0, c) => [[-w / 2, y0], [-w / 2 + c, y0 - c], [w / 2 - c, y0 - c], [w / 2, y0], [w / 2, y0 + l], [w / 2 - c, y0 + l + c * 0.6], [-w / 2 + c, y0 + l + c * 0.6], [-w / 2, y0 + l]];
  const H = Ln * 0.2;
  return [
    { type: 'Feature', properties: { part: 'shadow' }, geometry: poly(rr(W * 1.15, Ln * 0.95, -Ln * 0.5, W * 0.15).map(([x, y]) => [x + W * 0.12, y - Ln * 0.05])) },
    { type: 'Feature', properties: { part: 'body', base: H * 0.18, height: H, color: '#f4f6fa' }, geometry: poly(rr(W, Ln * 0.84, -Ln * 0.44, W * 0.12)) },
    { type: 'Feature', properties: { part: 'cabin', base: H, height: H * 1.55, color: night ? '#0e1a30' : '#1b2a44' }, geometry: poly(rr(W * 0.82, Ln * 0.42, -Ln * 0.2, W * 0.1)) },
    { type: 'Feature', properties: { part: 'roof', base: H * 1.55, height: H * 1.62, color: '#e8ecf3' }, geometry: poly(rr(W * 0.7, Ln * 0.3, -Ln * 0.13, W * 0.08)) }
  ];
}
function setCar(show) {
  const src = map.getSource('car');
  if (!src) return;
  if (!show || !state.disp) { src.setData({ type: 'FeatureCollection', features: [] }); return; }
  src.setData({ type: 'FeatureCollection', features: carFeatures(state.disp.lat, state.disp.lng, state.disp.bearing, map.getZoom()) });
}

// Elke 5 minuten nagaan of het dag of nacht is
setInterval(() => {
  const n = isNight(state?.pos?.lat, state?.pos?.lng);
  if (n !== night && !styleFailed) { night = n; map.setStyle(n ? STYLE_NIGHT : STYLE_DAY); }
}, 5 * 60_000);
map.on('style.load', addOverlays);
function setRouteLine(coords) {
  routeCoords = coords;
  map.getSource('route')?.setData({ type: 'Feature', geometry: { type: 'LineString', coordinates: coords } });
}
const destMarker = new maplibregl.Marker({ color: '#d62828' });
let meMarker = null;
let openPopup = null;

const state = {
  pos: null, follow: false, nav: false, voice: store.get('voice', '1') === '1',
  route: null, dest: null, steps: [], stepAlong: [], announced: new Set(),
  lastIdx: 0, offCount: 0, lastReroute: 0,
  controls: new Map(), markers: new Map(), alerted: new Map(),
  needsToken: false, wake: null,
  showCameras: store.get('cameras', '0') === '1',
  pausedUntil: 0, camBearing: 0
};
const visible = c => c.source !== 'osm' || state.showCameras;

// ---------- Hulpjes ----------
function toast(msg, ms = 2800) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => { t.hidden = true; }, ms);
}
async function api(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  const token = store.get('token', '');
  if (token) headers['X-Token'] = token;
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, { ...opts, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Fout ${res.status}`);
  return data;
}
function spoken(m) {
  return m < 1000 ? `${Math.max(10, Math.round(m / 10) * 10)} meter` : `${(m / 1000).toFixed(1).replace('.', ',')} kilometer`;
}
function say(text) {
  if (!state.voice || !('speechSynthesis' in window)) return;
  try {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = 'nl-BE'; u.rate = 1.05;
    speechSynthesis.speak(u);
  } catch { /* spraak niet beschikbaar */ }
}

// ---------- Controles tonen ----------
const ICON = { osm: '📷', police: '👮', user: '🚨' };

async function loadBbox(b) {
  const bbox = [b.getSouth(), b.getWest(), b.getNorth(), b.getEast()].map(n => n.toFixed(5)).join(',');
  const data = await api(`/api/controls?bbox=${bbox}`);
  if (data.tooWide) return;
  const fresh = new Set(data.controls.map(c => c.id));
  // Wat in dit gebied niet meer geleverd wordt (verlopen of weg gestemd) verdwijnt
  for (const [id, c] of state.controls) {
    if (!fresh.has(id) && b.contains([c.lat, c.lng])) state.controls.delete(id);
  }
  for (const c of data.controls) state.controls.set(c.id, c);
  syncMarkers();
}

function popupFor(c) {
  const el = document.createElement('div');
  el.className = 'popup';
  const h = document.createElement('strong'); h.textContent = c.label; el.append(h);
  if (c.info) { const p = document.createElement('div'); p.textContent = c.info; el.append(p); }
  const src = { osm: 'OpenStreetMap', police: 'Politie (aangekondigd)', user: 'Gemeld door gebruiker' }[c.source];
  const s = document.createElement('small');
  s.textContent = src + (c.created ? ` · ${Math.max(1, Math.round((Date.now() - c.created) / 60000))} min geleden` : '');
  el.append(document.createElement('br'), s);
  if (c.source === 'user') {
    for (const [v, label] of [['still', '👍 Nog steeds'], ['gone', '👎 Is weg']]) {
      const b = document.createElement('button'); b.textContent = label;
      b.onclick = async () => {
        try { await api(`/api/reports/${c.id}/vote`, { method: 'POST', body: JSON.stringify({ vote: v }) }); toast('Bedankt'); openPopup?.remove(); refresh(); }
        catch (e) { toast(e.message); }
      };
      el.append(document.createElement('br'), b);
    }
  }
  return el;
}

function syncMarkers() {
  for (const [id, m] of state.markers) {
    const c = state.controls.get(id);
    if (!c || !visible(c)) { m.remove(); state.markers.delete(id); }
  }
  const view = viewBounds(0.5);
  for (const [id, c] of state.controls) {
    if (state.markers.has(id) || !visible(c) || !view.contains([c.lat, c.lng])) continue;
    const el = document.createElement('div');
    el.className = `pin ${c.source}`; el.textContent = ICON[c.source];
    const popup = new maplibregl.Popup({ offset: 20, closeButton: true, maxWidth: '260px' });
    popup.on('open', () => { popup.setDOMContent(popupFor(c)); openPopup = popup; });
    state.markers.set(id, new maplibregl.Marker({ element: el }).setLngLat([c.lng, c.lat]).setPopup(popup).addTo(map));
  }
}

let refreshTimer;
function refresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => loadBbox(viewBounds(0.2)).catch(e => toast(e.message)), 500);
}
map.on('moveend', refresh);
setInterval(() => { if (!document.hidden) refresh(); }, 60_000);

// Controles langs de hele route vooraf laden (om de ~15 km een blok)
async function loadAlongRoute(route) {
  const last = [];
  for (let i = 0; i < route.coords.length; i++) {
    const [lng, lat] = route.coords[i];
    if (last.length && haversine(last[last.length - 1], [lat, lng]) < 12000 && i < route.coords.length - 1) continue;
    last.push([lat, lng]);
  }
  for (const [lat, lng] of last) {
    try { await loadBbox(makeBounds(lat - 0.08, lng - 0.12, lat + 0.08, lng + 0.12)); } catch { /* volgende blok */ }
  }
}

// ---------- Locatie ----------
function onPosition(p) {
  const { latitude: lat, longitude: lng, heading, speed, accuracy } = p.coords;
  state.pos = { lat, lng, heading: Number.isFinite(heading) ? heading : null, speed: Number.isFinite(speed) ? speed : null, accuracy };
  if (!meMarker) {
    const el = document.createElement('div'); el.className = 'me';
    el.innerHTML = '<svg viewBox="0 0 40 40" width="40" height="40"><circle cx="20" cy="20" r="11" fill="#1d6fdc" stroke="#fff" stroke-width="3"/><path d="M20 4 L27 17 L20 14 L13 17 Z" fill="#1d6fdc" stroke="#fff" stroke-width="1.5"/></svg>';
    meMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'viewport' }).setLngLat([lng, lat]).addTo(map);
  } else meMarker.setLngLat([lng, lat]);
  state.fix = { lat, lng, speed: state.pos.speed, heading: state.pos.heading, t: performance.now() };
  if (state.nav) navTick();
  else if (state.follow) map.easeTo({ center: [lng, lat], duration: 500 });
  meMarker.setRotation(state.pos.heading ?? 0);
  meMarker.getElement().classList.toggle('dir', state.pos.heading !== null);
  checkAlerts();
}

// Zoom volgens snelheid: dichtbij in de stad, verder weg op de autosnelweg, extra dichtbij vlak voor een afslag
function speedZoom(speed, nextTurn) {
  const kmh = (speed ?? 0) * 3.6;
  let z = kmh < 30 ? 17.2 : kmh < 55 ? 16.6 : kmh < 85 ? 15.9 : kmh < 105 ? 15.3 : 14.8;
  if (nextTurn !== null && nextTurn < 180) z = Math.max(z, 17);
  return z;
}

// Richting: GPS-koers als je rijdt, anders de richting van de route op die plek
function routeBearing() {
  const c = state.route?.coords, i = state.lastIdx;
  if (!c || i >= c.length - 1) return state.camBearing;
  return bearing([c[i][1], c[i][0]], [c[i + 1][1], c[i + 1][0]]);
}


// Vloeiende navigatie: tussen twee GPS-posities rekent de app de beweging zelf door (60 beelden/s)
let lastFrame = 0;
const lerpAngle = (a, b, k) => { const d = ((b - a + 540) % 360) - 180; return (a + d * k + 360) % 360; };
function frame(now) {
  requestAnimationFrame(frame);
  if (!state.nav || !state.fix) { lastFrame = now; return; }
  const dt = Math.min(0.1, (now - lastFrame) / 1000 || 0.016); lastFrame = now;
  const f = state.fix;
  // Voorspelde positie: laatste fix + snelheid × verstreken tijd in de rijrichting (max 1,5 s vooruit)
  let pLat = f.lat, pLng = f.lng;
  const moving = (f.speed ?? 0) > 1.5 && f.heading !== null;
  if (moving) {
    const ahead = Math.min(1.5, (now - f.t) / 1000) * f.speed, r = f.heading * Math.PI / 180;
    pLat += (ahead * Math.cos(r)) / 110540;
    pLng += (ahead * Math.sin(r)) / (111320 * Math.cos(f.lat * Math.PI / 180));
  }
  const target = moving ? f.heading : routeBearing();
  if (!state.disp) state.disp = { lat: pLat, lng: pLng, bearing: target, zoom: map.getZoom(), pitch: map.getPitch() };
  const d = state.disp;
  const k = 1 - Math.exp(-dt / 0.3);              // positie volgt in ~0,3 s
  // Grote sprong (bv. eerste fix of herberekening): meteen erheen
  if (Math.abs(pLat - d.lat) + Math.abs(pLng - d.lng) > 0.003) { d.lat = pLat; d.lng = pLng; }
  d.lat += (pLat - d.lat) * k; d.lng += (pLng - d.lng) * k;
  if (angleDiff(target, d.bearing) > 2) d.bearing = lerpAngle(d.bearing, target, 1 - Math.exp(-dt / 0.6));
  d.zoom += (speedZoom(f.speed, state.nextTurn ?? null) - d.zoom) * (1 - Math.exp(-dt / 1.5));
  d.pitch += ((state.pitch3d ? 65 : 0) - d.pitch) * (1 - Math.exp(-dt / 0.8));
  state.camBearing = d.bearing;
  setCar(true);
  if (Date.now() < state.pausedUntil) return;     // gebruiker kijkt zelf rond
  const h = map.getContainer().clientHeight;
  map.jumpTo({ center: [d.lng, d.lat], bearing: d.bearing, pitch: d.pitch, zoom: d.zoom,
    padding: { top: Math.round(h * 0.45), bottom: 0, left: 0, right: 0 } });
}
requestAnimationFrame(frame);

let watchId = null;
function startWatch() {
  if (watchId !== null || !('geolocation' in navigator)) return;
  watchId = navigator.geolocation.watchPosition(onPosition, err => {
    // Een tijdelijke hapering (geen nieuwe fix) negeren zolang we al een positie hebben
    if (err.code === 1) toast('Locatie geweigerd: sta locatie toe voor deze site in Safari (aA-menu > Websiteinstellingen)', 6000);
    else if (!state.pos) toast('Locatie zoeken…', 3000);
  },
    { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}

$('locate').onclick = () => {
  startWatch();
  if (state.nav) { state.pausedUntil = 0; return; }
  state.follow = true;
  if (state.pos) map.easeTo({ center: [state.pos.lng, state.pos.lat], zoom: Math.max(map.getZoom(), 15), bearing: 0, pitch: 0 });
  else toast('Locatie zoeken…');
};
// Zelf de kaart verschuiven tijdens navigatie: 10 s pauze, daarna terug volgen
map.on('dragstart', () => { if (state.nav) state.pausedUntil = Date.now() + 10_000; else state.follow = false; });

// ---------- Waarschuwingen ----------
function checkAlerts() {
  if (!state.pos) return;
  const me = [state.pos.lat, state.pos.lng];
  const now = Date.now();
  let best = null;
  for (const c of state.controls.values()) {
    if (!visible(c)) continue;
    const d = haversine(me, [c.lat, c.lng]);
    if (d > 700) continue;
    let ahead = false;
    if (state.nav && state.route) {
      const pr = project(state.route, [c.lat, c.lng]);
      const mine = project(state.route, me, state.lastIdx);
      ahead = pr.dist < 60 && pr.along - mine.along > -20 && pr.along - mine.along < 700;
    } else if (state.pos.heading !== null && (state.pos.speed ?? 0) > 2) {
      ahead = d < 500 && angleDiff(bearing(me, [c.lat, c.lng]), state.pos.heading) < 45;
    }
    if (!ahead) continue;
    if (!best || d < best.d) best = { c, d };
  }
  const banner = $('banner');
  if (!best) { banner.hidden = true; return; }
  const { c, d } = best;
  banner.innerHTML = '';
  banner.append(`${ICON[c.source]} ${c.label} over ${fmtDist(d)}`);
  const sm = document.createElement('small'); sm.textContent = c.info || ''; banner.append(sm);
  banner.hidden = false;
  if (!state.alerted.has(c.id) || now - state.alerted.get(c.id) > 10 * 60_000) {
    state.alerted.set(c.id, now);
    say(`${c.label} over ${spoken(d)}`);
    try { navigator.vibrate?.([200, 100, 200]); } catch { /* niet ondersteund */ }
  }
}

// ---------- Zoeken ----------
$('searchForm').onsubmit = async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (q.length < 3) return;
  const ul = $('results'); ul.innerHTML = '<li>Zoeken…</li>'; ul.hidden = false;
  try {
    const { results } = await api('/api/geocode?q=' + encodeURIComponent(q));
    ul.innerHTML = '';
    if (!results.length) { ul.innerHTML = '<li>Niets gevonden</li>'; return; }
    for (const r of results) {
      const li = document.createElement('li');
      li.textContent = r.name;
      li.onclick = () => { ul.hidden = true; $('q').value = r.name.split(',').slice(0, 2).join(','); planRoute(r); };
      ul.append(li);
    }
  } catch (err) { ul.innerHTML = ''; const li = document.createElement('li'); li.textContent = err.message; ul.append(li); }
};
map.on('click', () => { $('results').hidden = true; });

// ---------- Route ----------
async function planRoute(dest, fromPos) {
  startWatch();
  const from = fromPos || (state.pos ? [state.pos.lat, state.pos.lng] : null);
  if (!from) {
    // Zonder GPS: wacht even op de eerste positie
    toast('Eerst je locatie bepalen…');
    state.pendingDest = dest;
    return;
  }
  try {
    const data = await api(`/api/route?from=${from[0]},${from[1]}&to=${dest.lat},${dest.lng}`);
    const r = data.routes?.[0];
    if (!r) throw new Error('Geen route gevonden');
    state.dest = dest;
    state.route = prepareRoute(r.geometry.coordinates);
    state.duration = r.duration;
    state.steps = r.legs.flatMap(l => l.steps);
    state.stepAlong = state.steps.map(s => project(state.route, [s.maneuver.location[1], s.maneuver.location[0]]).along);
    state.announced = new Set(); state.lastIdx = 0; state.offCount = 0;
    setRouteLine(r.geometry.coordinates);
    destMarker.setLngLat([dest.lng, dest.lat]).addTo(map);
    $('routeInfo').innerHTML = '';
    $('routeInfo').append(`${fmtDuration(r.duration)} · ${fmtDist(r.distance)}`);
    const sm = document.createElement('small'); sm.textContent = dest.name.split(',').slice(0, 2).join(','); $('routeInfo').append(sm);
    $('routeCard').hidden = false;
    if (!state.nav) {
      const lngs = r.geometry.coordinates.map(c => c[0]), lats = r.geometry.coordinates.map(c => c[1]);
      map.fitBounds([[Math.min(...lngs), Math.min(...lats)], [Math.max(...lngs), Math.max(...lats)]],
        { padding: { top: 90, bottom: 110, left: 40, right: 70 }, bearing: 0, pitch: 0, duration: 800 });
    }
    loadAlongRoute(state.route);
  } catch (e) { toast(e.message, 4000); }
}

$('cancelRoute').onclick = () => {
  stopNav(); state.route = null; state.dest = null;
  setRouteLine([]); destMarker.remove(); $('routeCard').hidden = true;
};

// ---------- Navigatie ----------
async function startNav() {
  if (!state.route) return;
  startWatch();
  state.nav = true; state.follow = true;
  document.body.classList.add('navigating');
  openPopup?.remove();
  $('results').hidden = true;
  $('navbar').hidden = false; $('routeCard').hidden = true;
  if (state.voice) { try { speechSynthesis.speak(new SpeechSynthesisUtterance(' ')); } catch { /* iOS ontgrendelen */ } }
  try { state.wake = await navigator.wakeLock?.request('screen'); } catch { /* scherm kan uitgaan */ }
  say('Navigatie gestart');
  state.camBearing = routeBearing(); state.pausedUntil = 0; state.disp = null;
  if (meMarker) meMarker.getElement().style.display = 'none';
  if (state.pos) { navTick(); checkAlerts(); }
}
function stopNav() {
  state.nav = false;
  document.body.classList.remove('navigating');
  $('navbar').hidden = true;
  try { state.wake?.release(); } catch { /* al vrijgegeven */ }
  speechSynthesis?.cancel?.();
  map.easeTo({ pitch: 0, bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 700 });
  setCar(false); state.disp = null;
  if (meMarker) { meMarker.getElement().style.display = ''; meMarker.setRotation(state.pos?.heading ?? 0); }
}
$('startNav').onclick = startNav;
$('stopNav').onclick = () => { stopNav(); if (state.route) $('routeCard').hidden = false; };

function navTick() {
  if (!state.route || !state.pos) return;
  const me = [state.pos.lat, state.pos.lng];
  const pr = project(state.route, me, Math.max(0, state.lastIdx - 3));
  state.lastIdx = pr.index;

  // Van de route af?
  if (pr.dist > Math.max(70, state.pos.accuracy || 0)) state.offCount++; else state.offCount = 0;
  if (state.offCount >= 3 && Date.now() - state.lastReroute > 15_000) {
    state.lastReroute = Date.now(); state.offCount = 0;
    say('Route wordt herberekend');
    planRoute(state.dest, me);
    return;
  }

  const remaining = state.route.length - pr.along;
  if (remaining < 30) { say('Je bent aangekomen'); toast('Aangekomen 🎉', 5000); stopNav(); return; }

  // Volgende manoeuvre = eerste stap waarvan het punt nog voor ons ligt
  let i = state.stepAlong.findIndex((a, idx) => idx > 0 && a > pr.along - 10);
  if (i < 0) i = state.steps.length - 1;
  const step = state.steps[i];
  const dist = Math.max(0, state.stepAlong[i] - pr.along);
  state.nextTurn = step.maneuver?.type === 'arrive' ? null : dist;
  $('navDist').textContent = fmtDist(dist);
  $('navText').textContent = instruction(step);
  const eta = new Date(Date.now() + (remaining / state.route.length) * state.duration * 1000);
  $('navSub').textContent = `${fmtDist(remaining)} te gaan · aankomst ± ${eta.toLocaleTimeString('nl-BE', { hour: '2-digit', minute: '2-digit' })}`;

  for (const [limit, tag] of [[600, 'far'], [150, 'near']]) {
    const key = `${i}-${tag}`;
    if (dist < limit && dist > 20 && !state.announced.has(key)) {
      state.announced.add(key);
      if (tag === 'far' && state.stepAlong[i] - (state.stepAlong[i - 1] ?? 0) < 700) continue;  // korte stap: enkel "near"
      say(`Over ${spoken(dist)}, ${instruction(step)}`);
    }
  }
}

// ---------- Melden ----------
$('report').onclick = () => { $('sheet').hidden = false; };
$('sheetCancel').onclick = () => { $('sheet').hidden = true; };
$('sheet').querySelectorAll('button[data-type]').forEach(b => {
  b.onclick = async () => {
    $('sheet').hidden = true;
    const at = state.pos ? { lat: state.pos.lat, lng: state.pos.lng } : map.getCenter();   // LngLat heeft ook .lat/.lng
    if (!state.pos) toast('Geen GPS: melding op het midden van de kaart');
    try {
      if (state.needsToken && !store.get('token', '')) {
        const t = prompt('Toegangscode voor meldingen:');
        if (!t) return;
        store.set('token', t.trim());
      }
      await api('/api/reports', { method: 'POST', body: JSON.stringify({ lat: at.lat, lng: at.lng, type: b.dataset.type }) });
      toast('Melding geplaatst, bedankt');
      loadBbox(viewBounds(0.2)).catch(() => {});
    } catch (e) { toast(e.message, 4000); }
  };
});


// ---------- Bericht plakken (bv. Friends of Gargamel) ----------
$('importBtn').onclick = () => { $('sheet').hidden = true; $('importSheet').hidden = false; };
$('importCancel').onclick = () => { $('importSheet').hidden = true; };
$('importGo').onclick = async () => {
  const text = $('importText').value.trim();
  const ul = $('importResults');
  if (text.length < 5) return;
  ul.innerHTML = '';
  const wait = document.createElement('li'); wait.textContent = 'Zoeken…'; ul.append(wait);
  try {
    if (state.needsToken && !store.get('token', '')) {
      const t = prompt('Toegangscode voor meldingen:');
      if (!t) { ul.innerHTML = ''; return; }
      store.set('token', t.trim());
    }
    const { type, candidates } = await api('/api/import', { method: 'POST', body: JSON.stringify({ text }) });
    ul.innerHTML = '';
    if (!candidates.length) { const li = document.createElement('li'); li.textContent = 'Geen plaats gevonden. Zet de melding met de knop "Melden" op de kaart.'; ul.append(li); return; }
    for (const c of candidates) {
      const li = document.createElement('li');
      li.textContent = `Zet op: ${c.name.split(',').slice(0, 3).join(',')}`;
      li.onclick = async () => {
        try {
          const label = ($('importLabel').value.trim() || 'Bericht').slice(0, 60);
          await api('/api/reports', { method: 'POST', body: JSON.stringify({ lat: c.lat, lng: c.lng, type, note: `Bron: ${label}` }) });
          toast('Controle toegevoegd');
          $('importSheet').hidden = true; $('importText').value = '';
          map.easeTo({ center: [c.lng, c.lat], zoom: 14 });
          loadBbox(viewBounds(0.2)).catch(() => {});
        } catch (e) { toast(e.message, 4000); }
      };
      ul.append(li);
    }
  } catch (e) { ul.innerHTML = ''; const li = document.createElement('li'); li.textContent = e.message; ul.append(li); }
};

// ---------- Overig ----------
state.pitch3d = store.get('3d', '1') === '1';
$('view3d').textContent = state.pitch3d ? '3D' : '2D';
$('view3d').onclick = () => {
  state.pitch3d = !state.pitch3d; store.set('3d', state.pitch3d ? '1' : '0');
  $('view3d').textContent = state.pitch3d ? '3D' : '2D';
  if (state.nav) state.pausedUntil = 0; else map.easeTo({ pitch: state.pitch3d ? 50 : 0 });
  toast(state.pitch3d ? '3D-weergave tijdens navigatie' : 'Platte weergave');
};
$('cams').setAttribute('aria-pressed', String(state.showCameras));
$('cams').onclick = () => {
  state.showCameras = !state.showCameras; store.set('cameras', state.showCameras ? '1' : '0');
  $('cams').setAttribute('aria-pressed', String(state.showCameras));
  syncMarkers(); checkAlerts();
  toast(state.showCameras ? 'Flitspalen zichtbaar' : 'Flitspalen verborgen');
};
$('voice').setAttribute('aria-pressed', String(state.voice));
$('voice').onclick = () => {
  state.voice = !state.voice; store.set('voice', state.voice ? '1' : '0');
  $('voice').setAttribute('aria-pressed', String(state.voice));
  toast(state.voice ? 'Stem aan' : 'Stem uit');
};

// Wacht-bestemming afhandelen zodra de eerste GPS-fix er is
setInterval(() => { if (state.pendingDest && state.pos) { const d = state.pendingDest; state.pendingDest = null; planRoute(d); } }, 800);

if (store.get('intro', '') !== '1') {
  $('intro').hidden = false;
  $('introOk').onclick = () => { store.set('intro', '1'); $('intro').hidden = true; $('locate').click(); };
} else {
  $('locate').click();
}
// Geopend vanuit de iPhone-opdracht: bericht staat klaar om een plaats te kiezen
{
  const qs = new URLSearchParams(location.search);
  if (qs.get('import')) {
    store.set('intro', '1'); $('intro').hidden = true;
    $('importText').value = qs.get('import');
    if (qs.get('source')) $('importLabel').value = qs.get('source');
    $('importSheet').hidden = false;
    history.replaceState(null, '', location.pathname);
    setTimeout(() => $('importGo').click(), 300);
  }
}
api('/api/config').then(c => { state.needsToken = c.reportsNeedToken; }).catch(() => {});
refresh();
