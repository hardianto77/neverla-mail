#!/bin/sh
# Aries Router client auto-connect installer
set -e
if ! command -v tailscale >/dev/null 2>&1; then
  echo "[Aries] Installing Tailscale..."
  curl -fsSL https://tailscale.com/install.sh | sh
fi
HOST="aries-client-VM2455ubuntu-415bc566"
echo "[Aries] Connecting to Aries Router tailnet as  ..."
sudo tailscale up --authkey=tskey-auth-kTdFDQx7sf11CNTRL-y5aBCrrKgZQzY7mKcYTkZQj9XCkvphmT1 --hostname=""
IP=100.100.95.119
echo ""
echo "[Aries] Connected! This client IP: "
echo "[Aries] Aries Router dashboard: http://100.100.95.119:21008"
