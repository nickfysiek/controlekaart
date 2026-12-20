# Controlekaart

Navigatie-webapp (PWA) met controles op de kaart uit drie bronnen:

| Bron | Wat | Hoe |
|---|---|---|
| 📷 OpenStreetMap | vaste flitspalen en trajectcontroles in België | Overpass API, 1x per dag, cache in `data/cameras.json` |
| 👮 Politie | aangekondigde controles | `data/announcements.json` (handmatig) en/of `data/sources.json` (webpagina's die ontleed worden) |
| 🚨 Gebruikers | meldingen met 👍/👎 | opgeslagen in `data/reports.json`, verlopen na 2 u (👍 verlengt, 2x 👎 verwijdert) |

Navigatie: vectorkaart met 3D-weergave (MapLibre + OpenFreeMap), kaart draait mee en zoomt volgens snelheid,
zoeken (Nominatim), route (OSRM), stap-voor-stap Nederlandse aanwijzingen met stem,
automatisch herberekenen, en een waarschuwing (banner, stem, trilling) als er een controle op je route ligt.

## Starten

```bash
node server/server.js            # Node 18+, geen npm install nodig
# of
docker build -t controlekaart . && docker run -d -p 8080:8080 -v $PWD/data:/app/data \
  -e CONTACT=jij@voorbeeld.be controlekaart
```

Open `http://localhost:8080`. Voor GPS op je telefoon is **HTTPS verplicht**: zet er een reverse proxy
(Caddy, Nginx Proxy Manager) of een Cloudflare Tunnel voor.

Omgevingsvariabelen: `PORT`, `DATA_DIR`, `CONTACT` (mailadres in de User-Agent, vereist door Nominatim/Overpass),
`REPORT_TOKEN` (optioneel: meldingen enkel met toegangscode), `OSRM_URL`, `NOMINATIM_URL`, `OVERPASS_URL`.

Test: `npm test` (geen internet nodig).

## Berichten van een Facebookpagina (bv. Friends of Gargamel)

Facebook-berichten worden niet automatisch uitgelezen: Facebook staat scrapen niet toe en geeft de berichten van
een publieke pagina niet vrij via een API. In de app: **Melden** > **Bericht plakken**. Kopieer de tekst van een
bericht, plak hem, kies de gevonden plaats en de melding staat 2 uur op de kaart met de bronnaam (het bericht zelf
wordt niet bewaard). Heeft de pagina ook een website, RSS-feed of Telegramkanaal, dan kan daar wel een automatische
bron van gemaakt worden.

## Politie-aankondigingen aansluiten

Er is geen centrale open API; elke politiezone of gouverneur publiceert anders. Twee manieren:

1. **Handmatig/script**: zet items in `data/announcements.json` (zie `data/announcements.example.json`).
2. **Webpagina ontleden**: voeg een bron toe in `data/sources.json` (zie `data/sources.example.json`) met een
   `lineRegex` die per regel `street` (en eventueel `day`, `month`, `municipality`) vangt. Pagina's in PDF worden niet
   ontleed; zet die om of voeg ze handmatig toe. Controleer na het starten `GET /api/health` om te zien hoeveel
   aankondigingen gevonden en gegeocodeerd zijn.

## Let op

- **Publieke diensten**: de demo-servers van OSRM en Nominatim zijn bedoeld voor licht, persoonlijk gebruik.
  Voor meer verkeer: eigen OSRM op je Proxmox (`OSRM_URL`). Geocoding wordt gecachet en beperkt tot 1 aanvraag/seconde.
- **Veiligheid**: de app mag niet bediend worden tijdens het rijden; laat een passagier meldingen doen.
- **Wetgeving**: regels over waarschuwingen voor controles verschillen per land. Controleer wat in jouw regio mag
  voor je de app met anderen deelt.
- **Misbruik**: meldingen zijn anoniem. Zet `REPORT_TOKEN` als je de app enkel met bekenden deelt.
