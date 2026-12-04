#!/data/data/com.termux/files/usr/bin/bash
# Run ngrok under PM2 for a static domain, wrapped in termux-chroot (Termux has no /etc/resolv.conf,
# without the wrapper ngrok loops on "Reconnecting").
# Usage: start-ngrok.sh <your-static-domain.ngrok-free.dev> [local-port=8080]
set -e
DOMAIN="${1:?usage: start-ngrok.sh <static-domain> [port]}"
PORT="${2:-8080}"
command -v ngrok >/dev/null || { echo "ngrok not installed (see README section 6)"; exit 1; }
pm2 delete ngrok >/dev/null 2>&1 || true
pm2 start termux-chroot --name ngrok --interpreter none \
  -o "$HOME/hosting/logs/ngrok.out.log" -e "$HOME/hosting/logs/ngrok.err.log" -- \
  ngrok http --url="https://$DOMAIN" "$PORT" --log=stdout
pm2 save
sleep 8
echo "Public check: curl https://$DOMAIN/health"
