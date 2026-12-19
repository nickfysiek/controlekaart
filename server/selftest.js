// Snelle zelftest: node server/selftest.js  (geen netwerk nodig)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { haversine, prepareRoute, project, fmtDist, fmtDuration, instruction } from '../public/geo.js';

// --- geo ---
assert.ok(Math.abs(haversine([51, 3], [51, 4]) - 69980) < 300);
const r = prepareRoute([[3, 51], [3.01, 51], [3.02, 51.01]]);
const p = project(r, [51.0005, 3.005]);
assert.ok(p.dist < 60 && p.dist > 40, 'afstand tot route ' + p.dist);
assert.ok(p.along > 300 && p.along < 400, 'along ' + p.along);
assert.equal(fmtDist(240), '240 m'); assert.equal(fmtDist(1450), '1,4 km'.replace('1,4', '1,4'));
assert.equal(fmtDuration(3900), '1 u 05');
assert.equal(instruction({ name: 'Kerkstraat', maneuver: { type: 'turn', modifier: 'left' } }), 'Sla linksaf naar Kerkstraat');
assert.equal(instruction({ name: '', maneuver: { type: 'roundabout', exit: 2 } }), 'Neem op de rotonde de 2e afslag');

// --- extract ---
import { extractPlaces, guessType, buildQueries } from './extract.js';
const bq = buildQueries('Flitser Torhoutsesteenweg Oostende richting centrum');
assert.equal(bq[0].q, 'Torhoutsesteenweg, Oostende'); assert.equal(bq[0].strong, true);
assert.equal(buildQueries('Controle op de Koninklijke Baan in Westende')[0].q, 'Koninklijke Baan, Westende');
assert.ok(buildQueries('Controle in Westende').some(q => q.q === 'Westende' && q.townOnly));
const pl = extractPlaces('Opgelet! Flitscontrole vandaag in de Gentsesteenweg te Lokeren richting Gent, ook op de E40');
assert.ok(pl.includes('Gentsesteenweg') && pl.includes('Lokeren') && pl.includes('E40'), 'plaatsen: ' + pl);
assert.equal(guessType('Alcoholcontrole aan het station'), 'alcohol');
assert.equal(guessType('Mobiele flitscamera'), 'speed');

// --- server ---
const dir = await mkdtemp(path.join(os.tmpdir(), 'ck-'));
const now = new Date(), end = new Date(Date.now() + 3600e3);
const port = 18080 + Math.floor(Math.random() * 500);
const srv = spawn('node', ['server/server.js'], { env: { ...process.env, PORT: port, DATA_DIR: dir, NO_SOURCES: '1' }, stdio: 'pipe' });
await new Promise(res => srv.stdout.on('data', d => String(d).includes('draait') && res()));
const base = `http://localhost:${port}`;
const j = async (url, opts) => { const x = await fetch(base + url, opts); return { status: x.status, body: await x.json().catch(() => ({})) }; };
const post = (url, body) => j(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
try {
  assert.equal((await j('/api/health')).status, 200);
  assert.equal((await post('/api/reports', { lat: 0, lng: 0, type: 'speed' })).status, 400, 'buiten gebied');
  assert.equal((await post('/api/reports', { lat: 51.05, lng: 3.72, type: 'bom' })).status, 400, 'ongeldig type');
  const a = await post('/api/reports', { lat: 51.05, lng: 3.72, type: 'speed', note: '<img src=x onerror=alert(1)>' });
  assert.equal(a.status, 201);
  const dup = await post('/api/reports', { lat: 51.0501, lng: 3.7201, type: 'speed' });
  assert.equal(dup.body.id, a.body.id, 'duplicaat samengevoegd');
  const list = await j('/api/controls?bbox=51,3.6,51.1,3.8');
  assert.equal(list.body.controls.length, 1);
  assert.equal(list.body.controls[0].source, 'user');
  assert.equal((await j('/api/controls?bbox=40,0,60,10')).body.tooWide, true);
  assert.equal((await j('/api/controls?bbox=abc')).status, 400);
  await post(`/api/reports/${a.body.id}/vote`, { vote: 'gone' });
  assert.equal((await post(`/api/reports/${a.body.id}/vote`, { vote: 'gone' })).status, 200);
  assert.equal((await j('/api/controls?bbox=51,3.6,51.1,3.8')).body.controls.length, 0, 'twee keer "weg" verwijdert');
  assert.equal((await j('/../server/server.js')).status, 404);
  assert.ok([403, 404].includes((await fetch(base + '/%2e%2e/server/server.js')).status), 'path traversal geblokkeerd');
  const sh = await post('/api/share', { text: 'https://facebook.com/x' });
  assert.equal(sh.body.status, 'empty');
  console.log('Alle tests geslaagd');
} finally { srv.kill(); }
