// Hulpfuncties: afstanden, positie op een route en Nederlandse routeaanwijzingen.
// Geen DOM-afhankelijkheden zodat dit ook in Node getest kan worden (npm test).

const R = 6371000;
const rad = d => d * Math.PI / 180;

export function haversine(a, b) {            // a, b = [lat, lng]
  const dLat = rad(b[0] - a[0]), dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

export function bearing(a, b) {              // graden, 0 = noord
  const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
  const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}

export function angleDiff(a, b) {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// Route voorbereiden: coords = [[lng, lat], ...] (GeoJSON). Geeft cumulatieve afstand per punt.
export function prepareRoute(coords) {
  const cum = [0];
  for (let i = 1; i < coords.length; i++) {
    cum.push(cum[i - 1] + haversine([coords[i - 1][1], coords[i - 1][0]], [coords[i][1], coords[i][0]]));
  }
  return { coords, cum, length: cum[cum.length - 1] };
}

// Dichtstbijzijnde punt op de route. Geeft { dist (m), along (m vanaf start) }.
// from = zoek vanaf dit segment (versnelt het zoeken tijdens navigatie).
export function project(route, p, from = 0) {
  const { coords, cum } = route;
  const lat0 = p[0], k = Math.cos(rad(lat0));
  const X = lng => (lng - p[1]) * k * 111320;
  const Y = lat => (lat - p[0]) * 110540;
  let best = { dist: Infinity, along: 0, index: 0 };
  for (let i = Math.max(0, from); i < coords.length - 1; i++) {
    const ax = X(coords[i][0]), ay = Y(coords[i][1]);
    const bx = X(coords[i + 1][0]), by = Y(coords[i + 1][1]);
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 ? -(ax * dx + ay * dy) / len2 : 0;      // p is de oorsprong
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.dist) best = { dist: d, along: cum[i] + t * (cum[i + 1] - cum[i]), index: i };
  }
  return best;
}

export function fmtDist(m) {
  if (m < 1000) return `${Math.max(10, Math.round(m / 10) * 10)} m`;
  return `${(m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',')} km`;
}

export function fmtDuration(s) {
  const min = Math.max(1, Math.round(s / 60));
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} u ${String(min % 60).padStart(2, '0')}`;
}

const MOD = {
  left: 'Sla linksaf', right: 'Sla rechtsaf', 'slight left': 'Houd links', 'slight right': 'Houd rechts',
  'sharp left': 'Draai scherp naar links', 'sharp right': 'Draai scherp naar rechts', straight: 'Ga rechtdoor', uturn: 'Keer om'
};

export function instruction(step) {
  const m = step.maneuver || {};
  const name = step.name ? step.name : '';
  const on = name ? ` op ${name}` : '';
  const to = name ? ` naar ${name}` : '';
  switch (m.type) {
    case 'depart': return `Vertrek${to}`;
    case 'arrive': return 'Je bent op je bestemming';
    case 'roundabout': case 'rotary': case 'roundabout turn': case 'exit roundabout': case 'exit rotary':
      return m.exit ? `Neem op de rotonde de ${m.exit}e afslag${to}` : `Neem de rotonde${to}`;
    case 'on ramp': return `Neem de oprit${to}`;
    case 'off ramp': return `Neem de afrit${to}`;
    case 'merge': return `Voeg in${on}`;
    case 'fork': return `${m.modifier?.includes('left') ? 'Houd links' : 'Houd rechts'} bij de splitsing${to}`;
    case 'end of road': return `${MOD[m.modifier] || 'Ga verder'} aan het einde van de weg${to}`;
    case 'continue': case 'new name':
      return m.modifier && m.modifier !== 'straight' ? `${MOD[m.modifier]}${to}` : `Ga verder${on}`;
    default: return `${MOD[m.modifier] || 'Ga verder'}${to}`;
  }
}
