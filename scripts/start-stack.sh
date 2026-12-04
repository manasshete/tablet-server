#!/data/data/com.termux/files/usr/bin/bash
# Idempotent: brings up sshd, nginx and all saved PM2 apps (incl. ngrok).
# Termux:Boot starts scripts with a minimal env (no /usr/bin/env), so set it up
# explicitly and call pm2 via node directly instead of its env-shebang.
export PREFIX=/data/data/com.termux/files/usr
export HOME=/data/data/com.termux/files/home
export PATH=$PREFIX/bin:$PATH
export TMPDIR=$PREFIX/tmp
export LD_PRELOAD=$PREFIX/lib/libtermux-exec-ld-preload.so
PM2="$PREFIX/bin/node $PREFIX/lib/node_modules/pm2/bin/pm2"
LOG=$HOME/hosting/logs/boot.log
echo "=== $(date) start-stack ===" >> $LOG
$PREFIX/bin/termux-wake-lock 2>/dev/null
pgrep -x sshd >/dev/null || $PREFIX/bin/sshd
pgrep -f "nginx: master" >/dev/null || $PREFIX/bin/nginx 2>>$LOG
$PM2 ping >/dev/null 2>&1
sleep 5
for i in 1 2 3 4; do
  $PM2 describe healthcheck 2>/dev/null | grep -q online && break
  $PM2 resurrect >>$LOG 2>&1
  sleep 10
done
$PM2 describe ngrok 2>/dev/null | grep -q online || $PM2 restart ngrok >>$LOG 2>&1
echo "=== done ===" >> $LOG