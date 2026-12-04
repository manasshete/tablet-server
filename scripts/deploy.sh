#!/data/data/com.termux/files/usr/bin/bash
# Usage: deploy.sh <app-name> [entry-file-or-npm-start]
# Pulls latest git changes, installs deps, (re)starts the PM2 process.
set -euo pipefail
APP="${1:?usage: deploy.sh <app-name> [entry-file]}"
DIR="$HOME/hosting/apps/$APP"
LOGS="$HOME/hosting/logs"
[ -d "$DIR" ] || { echo "No such app dir: $DIR"; exit 1; }
cd "$DIR"
if git rev-parse --is-inside-work-tree >/dev/null 2>&1; then echo "==> git pull"; git pull --ff-only; else echo "==> not a git repo, skipping pull"; fi
if [ -f package.json ]; then echo "==> npm install"; npm install --omit=dev
elif [ -f requirements.txt ]; then
  echo "==> pip install"; [ -d venv ] || python -m venv venv; ./venv/bin/pip install -r requirements.txt
fi
if [ -f "$HOME/hosting/ecosystem/$APP.config.cjs" ]; then CMD=(start "$HOME/hosting/ecosystem/$APP.config.cjs")
elif [ -f ecosystem.config.js ]; then CMD=(start ecosystem.config.js)
elif [ -f package.json ] && [ -z "${2:-}" ]; then
  if node -e 'process.exit(require("./package.json").scripts?.start?0:1)'; then CMD=(start npm --name "$APP" -- start)
  else CMD=(start "${2:-server.js}" --name "$APP"); fi
elif [ -f requirements.txt ] || [[ "${2:-}" == *.py ]]; then CMD=(start "${2:-app.py}" --name "$APP" --interpreter "$DIR/venv/bin/python")
else CMD=(start "${2:-server.js}" --name "$APP"); fi
if pm2 describe "$APP" >/dev/null 2>&1; then echo "==> pm2 restart"; pm2 restart "$APP" --update-env
else echo "==> pm2 start"; pm2 "${CMD[@]}" -o "$LOGS/$APP.out.log" -e "$LOGS/$APP.err.log"; fi
pm2 save
echo "==> done: $APP"
