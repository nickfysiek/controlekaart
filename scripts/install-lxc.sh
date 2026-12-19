#!/usr/bin/env bash
# Installeert Controlekaart in een nieuwe Debian-LXC op Proxmox. Uitvoeren als root op de Proxmox-host:
#   bash -c "$(curl -fsSL https://raw.githubusercontent.com/nickfysiek/controlekaart/main/scripts/install-lxc.sh)"
# Optionele variabelen: CTID, CT_NAME, STORAGE, BRIDGE, CT_IP (bv. 192.168.0.40/24), CT_GW, REPO, CONTACT
set -euo pipefail

REPO=${REPO:-https://github.com/nickfysiek/controlekaart}
CONTACT=${CONTACT:-$REPO}
CT_NAME=${CT_NAME:-controlekaart}
BRIDGE=${BRIDGE:-vmbr0}
CTID=${CTID:-$(pvesh get /cluster/nextid)}
STORAGE=${STORAGE:-$(pvesm status --content rootdir | awk 'NR>1 {print $1; exit}')}
TPL_STORAGE=${TPL_STORAGE:-$(pvesm status --content vztmpl | awk 'NR>1 {print $1; exit}')}
NET="name=eth0,bridge=${BRIDGE},ip=dhcp"
[ -n "${CT_IP:-}" ] && NET="name=eth0,bridge=${BRIDGE},ip=${CT_IP},gw=${CT_GW:-192.168.0.1}"

echo "==> Container $CTID ($CT_NAME) op opslag $STORAGE, template-opslag $TPL_STORAGE"
pveam update >/dev/null
TPL=$(pveam available --section system | awk '/debian-12-standard/ {print $2}' | sort -V | tail -1)
[ -n "$TPL" ] || { echo "Geen Debian 12-template gevonden"; exit 1; }
pveam list "$TPL_STORAGE" | grep -q "$TPL" || pveam download "$TPL_STORAGE" "$TPL"

pct create "$CTID" "${TPL_STORAGE}:vztmpl/${TPL}" \
  --hostname "$CT_NAME" --cores 1 --memory 512 --swap 256 \
  --rootfs "${STORAGE}:4" --net0 "$NET" \
  --unprivileged 1 --features nesting=1 --onboot 1 --start 1

echo "==> Wachten op netwerk"
for i in $(seq 1 30); do
  pct exec "$CTID" -- getent hosts deb.debian.org >/dev/null 2>&1 && break
  sleep 2
done

pct exec "$CTID" -- env REPO="$REPO" CONTACT="$CONTACT" bash -s <<'INNER'
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl git ca-certificates >/dev/null
curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
apt-get install -y -qq nodejs >/dev/null

id ck >/dev/null 2>&1 || useradd -r -m -d /opt/controlekaart -s /usr/sbin/nologin ck
install -d -o ck -g ck /var/lib/controlekaart
su -s /bin/bash ck -c "git clone --depth 1 $REPO /opt/controlekaart/app"

cat > /etc/systemd/system/controlekaart.service <<UNIT
[Unit]
Description=Controlekaart
After=network-online.target
Wants=network-online.target

[Service]
User=ck
WorkingDirectory=/opt/controlekaart/app
Environment=PORT=8080
Environment=DATA_DIR=/var/lib/controlekaart
Environment=CONTACT=$CONTACT
ExecStart=/usr/bin/node server/server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/controlekaart
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

cat > /usr/local/bin/controlekaart-update <<'UPD'
#!/bin/sh
set -e
su -s /bin/sh ck -c "cd /opt/controlekaart/app && git pull --ff-only"
systemctl restart controlekaart
echo "Controlekaart bijgewerkt"
UPD
chmod +x /usr/local/bin/controlekaart-update

systemctl daemon-reload
systemctl enable --now controlekaart
INNER

sleep 3
IP=$(pct exec "$CTID" -- hostname -I | awk '{print $1}')
echo
echo "==> Klaar. Gezondheidscheck:"
pct exec "$CTID" -- curl -fsS http://localhost:8080/api/health || echo "(app start nog op)"
echo
echo "Open http://${IP}:8080  (container $CTID)"
echo "Bijwerken later: pct exec $CTID -- /usr/local/bin/controlekaart-update"
