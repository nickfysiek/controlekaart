import { haversine, bearing, angleDiff, prepareRoute, project, fmtDist, fmtDuration, instruction } from './geo.js';

const $ = id => document.getElementById(id);
const API = new URLSearchParams(location.search).get('api') || '';   // leeg = zelfde server
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* privémodus */ } }
};

// ---------- Kaart (MapLibre: vectorkaart met 3D) ----------
// Coördinaten: de app werkt intern met [lat, lng]; MapLibre wil [lng, lat]. Omzetten gebeurt enkel hier.
const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const RASTER_STYLE = {   // reserve als de vectorkaart niet laadt
  version: 8,
  sources: { osm: { type: 'raster', tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], tileSize: 256, maxzoom: 19, attribution: '© OpenStreetMap' } },
  layers: [{ id: 'osm', type: 'raster', source: 'osm' }]
};
const ll = ([lat, lng]) => [lng, lat];
const map = new maplibregl.Map({
  container: 'map', style: STYLE_URL, center: [3.72, 51.05], zoom: 12,
  attributionControl: { compact: true }, pitchWithRotate: true, maxPitch: 70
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
  const hasExtrusion = style.layers.some(l => l.type === 'fill-extrusion');
  const vec = Object.entries(style.sources).find(([, src]) => src.type === 'vector');
  if (!hasExtrusion && vec) {
    try {
      map.addLayer({ id: 'buildings-3d', type: 'fill-extrusion', source: vec[0], 'source-layer': 'building', minzoom: 14,
        paint: { 'fill-extrusion-color': '#d9d4cc', 'fill-extrusion-opacity': 0.8,
          'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 8],
          'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0] } }, 'route-casing');
    } catch { /* geen gebouwlaag in deze kaart */ }
  }
}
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
  if (state.nav) { navTick(); navCamera(); }
  else if (state.follow) map.easeTo({ center: [lng, lat], duration: 500 });
  meMarker.setRotation(state.nav ? state.camBearing : (state.pos.heading ?? 0));
  meMarker.getElement().classList.toggle('dir', state.nav || state.pos.heading !== null);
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

function navCamera() {
  if (!state.pos || Date.now() < state.pausedUntil) return;
  const moving = (state.pos.speed ?? 0) > 2 && state.pos.heading !== null;
  const target = moving ? state.pos.heading : routeBearing();
  // Kleine schommelingen van het kompas niet volgen
  if (angleDiff(target, state.camBearing) > 4) state.camBearing = target;
  const h = map.getContainer().clientHeight;
  map.easeTo({
    center: [state.pos.lng, state.pos.lat], bearing: state.camBearing, pitch: state.pitch3d ? 60 : 0,
    zoom: speedZoom(state.pos.speed, state.nextTurn ?? null),
    padding: { top: Math.round(h * 0.42), bottom: 0, left: 0, right: 0 },   // je positie in het onderste derde
    duration: 900, easing: t => t
  });
}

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
  if (state.nav) { state.pausedUntil = 0; navCamera(); return; }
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
  state.camBearing = routeBearing(); state.pausedUntil = 0;
  if (state.pos) { navTick(); navCamera(); checkAlerts(); }
}
function stopNav() {
  state.nav = false;
  document.body.classList.remove('navigating');
  $('navbar').hidden = true;
  try { state.wake?.release(); } catch { /* al vrijgegeven */ }
  speechSynthesis?.cancel?.();
  map.easeTo({ pitch: 0, bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 }, duration: 700 });
  meMarker?.setRotation(state.pos?.heading ?? 0);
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
  if (state.nav) { state.pausedUntil = 0; navCamera(); } else map.easeTo({ pitch: state.pitch3d ? 50 : 0 });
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
