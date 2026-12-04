#!/data/data/com.termux/files/usr/bin/bash
if ! curl -fs -m 5 http://127.0.0.1:8080/health >/dev/null; then
  echo "$(date) health failed, restarting" >> ~/hosting/logs/watchdog.log
  pgrep -f "nginx: master" >/dev/null || nginx
  pm2 describe healthcheck >/dev/null 2>&1 || pm2 resurrect
  pm2 restart healthcheck >/dev/null 2>&1
fi
pm2 describe ngrok 2>/dev/null | grep -q online || pm2 restart ngrok >/dev/null 2>&1
