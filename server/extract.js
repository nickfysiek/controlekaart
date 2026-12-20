// Haalt plaatsnamen uit een geplakt bericht (bv. van een Facebookpagina) en raadt het soort controle.
const STOP = new Set(['Politie', 'Facebook', 'Opgelet', 'Vandaag', 'Morgen', 'Gisteren', 'Let', 'Pas', 'Controle', 'Flitscontrole',
  'Alcoholcontrole', 'Snelheidscontrole', 'Friends', 'Gargamel', 'Ma', 'Di', 'Wo', 'Do', 'Vr', 'Za', 'Zo', 'Maandag', 'Dinsdag',
  'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag', 'Hou', 'Ter', 'Op', 'In', 'Te', 'De', 'Het', 'Een', 'Mobiele', 'Camera',
  'Richting', 'Bij', 'Flitser', 'Flitsers', 'Combi', 'Anoniem', 'Anonieme', 'Wagen', 'Nabij', 'Aan', 'Veel', 'Groeten', 'Rijd', 'Goede', 'Fijne', 'Ja', 'Nee']);
const STREET = /(straat|laan|weg|steenweg|baan|dreef|plein|lei|dijk|singel|ring|kaai|markt|pad|tunnel|brug|viaduct)$/i;
const CAP = /[A-ZÀ-Ý][\p{L}'’-]+(?:\s+(?:van|de|der|den|het|ten|ter|aan)\s+[A-ZÀ-Ý][\p{L}'’-]+|\s+[A-ZÀ-Ý][\p{L}'’-]+)*/gu;

// Gemeenten en deelgemeenten met voorrang (kust rond Oostende en Middelkerke)
export const LOCAL_PLACES = ['Oostende', 'Mariakerke', 'Stene', 'Zandvoorde', 'Raversijde', 'Konterdam', 'Middelkerke',
  'Westende', 'Lombardsijde', 'Leffinge', 'Wilskerke', 'Mannekensvere', 'Schore', 'Sint-Pieters-Kapelle', 'Slijpe',
  'Bredene', 'De Haan', 'Gistel', 'Oudenburg', 'Nieuwpoort'];

// Zoektermen in volgorde van zekerheid: straat + gemeente, dan straat, dan gemeente
export function buildQueries(text) {
  const places = extractPlaces(text);
  const towns = LOCAL_PLACES.filter(t => new RegExp(`\\b${t}\\b`, 'i').test(text));
  const streets = findStreets(text);
  const out = [];
  for (const st of streets) {
    for (const t of towns) out.push({ q: `${st}, ${t}`, strong: true });
    out.push({ q: st, strong: false });
  }
  for (const t of towns) out.push({ q: t, strong: false, townOnly: true });
  // Losse woordgroepen alleen als er geen straat of gemeente gevonden werd (anders enkel ruis)
  if (!out.length) for (const p of places) out.push({ q: p, strong: false });
  const seen = new Set();
  return out.filter(o => !seen.has(o.q.toLowerCase()) && seen.add(o.q.toLowerCase())).slice(0, 6);
}

// Straatnamen: een woord dat eindigt op straat/laan/weg/...; een los 'Baan' of 'Weg' krijgt het woord ervoor mee
export function findStreets(text) {
  const out = [];
  for (const m of text.matchAll(/\b([EARN]\d{1,3})\b/g)) out.push(m[1]);
  const words = text.split(/[^\p{L}'’-]+/u).filter(Boolean);
  words.forEach((w, i) => {
    if (!/^[A-ZÀ-Ý]/.test(w) || !STREET.test(w)) return;
    const prev = words[i - 1];
    const short = w.length <= 6 || /^(Grote|Kleine|Oude|Nieuwe|Koninklijke|Lange|Korte)$/.test(prev || '');
    out.push(short && prev && /^[A-ZÀ-Ý]/.test(prev) ? `${prev} ${w}` : w);
  });
  return [...new Set(out)];
}

export function extractPlaces(text) {
  const out = [];
  for (const m of text.matchAll(/\b([EARN]\d{1,3})\b/g)) out.push({ q: m[1], score: 3 });
  for (const m of text.matchAll(CAP)) {
    let phrase = m[0].trim();
    const words = phrase.split(/\s+/).filter(w => !STOP.has(w));
    phrase = words.join(' ');
    if (phrase.length < 3) continue;
    out.push({ q: phrase, score: STREET.test(words[words.length - 1] || '') ? 2 : 1 });
  }
  const seen = new Set();
  return out.sort((a, b) => b.score - a.score)
    .filter(x => !seen.has(x.q.toLowerCase()) && seen.add(x.q.toLowerCase()))
    .map(x => x.q).slice(0, 4);
}

export function guessType(text) {
  if (/alcohol|drugs|blaas|ademtest|speeksel/i.test(text)) return 'alcohol';
  if (/flits|snelheid|laser|radar|camera|mobiele|trajectcontrole/i.test(text)) return 'speed';
  return 'other';
}
