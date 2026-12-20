#!/usr/bin/env bash
# Zet HTTPS aan voor Controlekaart via Tailscale Serve. Uitvoeren als root op de Proxmox-host:
#   curl -sL raw.githubusercontent.com/nickfysiek/controlekaart/main/t|bash
# Optioneel: CTID (standaard de container met hostname controlekaart)
set -euo pipefail
CTID=${CTID:-$(pct list | awk '$NF=="controlekaart" {print $1; exit}')}
[ -n "$CTID" ] || { echo "Geen container 'controlekaart' gevonden"; exit 1; }
echo "==> Container $CTID: app bijwerken"
pct exec "$CTID" -- /usr/local/bin/controlekaart-update

echo "==> Tailscale installeren"
pct exec "$CTID" -- bash -c 'command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh >/dev/null'
# Een onbevoorrechte container heeft geen /dev/net/tun: userspace-modus volstaat voor Serve
pct exec "$CTID" -- bash -c 'mkdir -p /etc/systemd/system/tailscaled.service.d && cat > /etc/systemd/system/tailscaled.service.d/userspace.conf <<C
[Service]
ExecStart=
ExecStart=/usr/sbin/tailscaled --state=/var/lib/tailscale/tailscaled.state --socket=/run/tailscale/tailscaled.sock --tun=userspace-networking
C
systemctl daemon-reload && systemctl enable tailscaled >/dev/null 2>&1; systemctl restart tailscaled; sleep 2'

if ! pct exec "$CTID" -- tailscale status >/dev/null 2>&1; then
  echo
  echo "==> Open de link hieronder en log in met je Tailscale-account:"
  pct exec "$CTID" -- tailscale up --hostname=controlekaart --timeout=300s
fi

echo "==> HTTPS aanzetten (vraagt Tailscale om een link te openen, doe dat en wacht)"
if ! pct exec "$CTID" -- tailscale serve --bg 8080; then
  echo
  echo "!! Zet in het Tailscale-beheer MagicDNS en HTTPS Certificates aan (DNS-pagina) en voer dit script opnieuw uit."
  exit 1
fi
NAME=$(pct exec "$CTID" -- tailscale status --json | grep -m1 '"DNSName"' | sed 's/.*"DNSName": *"\([^"]*\)\.".*/\1/')
echo
echo "==> Klaar: open https://${NAME}  (eerste keer laden kan ~30 s duren: certificaat wordt aangemaakt)"
