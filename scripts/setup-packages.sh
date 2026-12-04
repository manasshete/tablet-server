#!/data/data/com.termux/files/usr/bin/bash
# Install everything the stack needs inside Termux. Run once, in the tablet's shell.
set -e
export DEBIAN_FRONTEND=noninteractive
pkg update -y
pkg upgrade -y -o Dpkg::Options="--force-confold"
pkg install -y git nodejs python nginx openssh proot resolv-conf
npm install -g pm2
mkdir -p ~/hosting/apps ~/hosting/logs
termux-wake-lock || true
echo "node $(node -v) | npm $(npm -v) | pm2 $(pm2 -v) | $(nginx -v 2>&1)"
