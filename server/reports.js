// Meldingen door gebruikers: verlopen na 2 uur, "nog steeds" verlengt, "weg" verwijdert.
import { readFile, writeFile } from 'node:fs/promises';
import crypto from 'node:crypto';

const TTL_MS = 2 * 3600e3;
const EXTEND_MS = 3600e3;
const MAX_LIFETIME_MS = 6 * 3600e3;
const TYPES = new Set(['speed', 'alcohol', 'other']);

export class Reports {
  constructor(file) {
    this.file = file;
    this.items = [];
    this.timer = null;
  }

  async load() {
    try { this.items = JSON.parse(await readFile(this.file, 'utf8')); } catch { this.items = []; }
    this.prune();
  }

  prune() {
    const now = Date.now();
    this.items = this.items.filter(r => r.expires > now && r.gone < 2);
  }

  save() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => writeFile(this.file, JSON.stringify(this.items)).catch(() => {}), 1000);
  }

  list(bbox) {
    this.prune();
    const [s, w, n, e] = bbox;
    return this.items
      .filter(r => r.lat >= s && r.lat <= n && r.lng >= w && r.lng <= e)
      .map(({ ip, ...r }) => r);
  }

  add({ lat, lng, type, note, ip }) {
    if (!TYPES.has(type)) throw new Error('Ongeldig type');
    const now = Date.now();
    // Dubbele melding op bijna dezelfde plek => bestaande verlengen in plaats van dupliceren
    const dup = this.items.find(r => r.type === type && Math.hypot((r.lat - lat) * 111000, (r.lng - lng) * 70000) < 150);
    if (dup) { this.vote(dup.id, 'still'); return dup; }
    const r = {
      id: crypto.randomUUID(), lat, lng, type,
      note: String(note || '').slice(0, 140),
      created: now, expires: now + TTL_MS, still: 1, gone: 0, ip
    };
    this.items.push(r);
    this.save();
    return r;
  }

  vote(id, v) {
    const r = this.items.find(x => x.id === id);
    if (!r) return null;
    if (v === 'still') {
      r.still++;
      r.expires = Math.min(r.expires + EXTEND_MS, r.created + MAX_LIFETIME_MS);
    } else if (v === 'gone') {
      r.gone++;
    } else throw new Error('Ongeldige stem');
    this.prune();
    this.save();
    return r;
  }
}
