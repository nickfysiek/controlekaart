// Haalt plaatsnamen uit een geplakt bericht (bv. van een Facebookpagina) en raadt het soort controle.
const STOP = new Set(['Politie', 'Facebook', 'Opgelet', 'Vandaag', 'Morgen', 'Gisteren', 'Let', 'Pas', 'Controle', 'Flitscontrole',
  'Alcoholcontrole', 'Snelheidscontrole', 'Friends', 'Gargamel', 'Ma', 'Di', 'Wo', 'Do', 'Vr', 'Za', 'Zo', 'Maandag', 'Dinsdag',
  'Woensdag', 'Donderdag', 'Vrijdag', 'Zaterdag', 'Zondag', 'Hou', 'Ter', 'Op', 'In', 'Te', 'De', 'Het', 'Een', 'Mobiele', 'Camera',
  'Richting', 'Bij', 'Nabij', 'Aan', 'Veel', 'Groeten', 'Rijd', 'Goede', 'Fijne', 'Ja', 'Nee']);
const STREET = /(straat|laan|weg|steenweg|baan|dreef|plein|lei|dijk|singel|ring|kaai|markt|pad|tunnel|brug|viaduct)$/i;
const CAP = /[A-ZÀ-Ý][\p{L}'’-]+(?:\s+(?:van|de|der|den|het|ten|ter|aan)\s+[A-ZÀ-Ý][\p{L}'’-]+|\s+[A-ZÀ-Ý][\p{L}'’-]+)*/gu;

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
