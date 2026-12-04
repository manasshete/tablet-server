# Tablet Server — turn an Android tablet into a self-hosted backend

Run real Node.js / Python backends from an old Android tablet — no VPS, no cloud bill.
Everything runs inside **Termux** (no root), is routed by **Nginx**, kept alive by **PM2**,
exposed to the internet through **ngrok**, and managed from a small **Render-style dashboard**.

```
                       Internet
                          │  https://<YOUR_NGROK_DOMAIN>
                    ┌─────▼─────┐
                    │   ngrok   │  (PM2, wrapped in termux-chroot for DNS)
                    └─────┬─────┘
                          │ :8080
                    ┌─────▼─────┐   /dashboard/   → dashboard   :3000
                    │   Nginx   │   /apps/<name>/ → your apps   :3002, :3003, …
                    └─────┬─────┘   /health, /    → healthcheck :3001
                          │
        ┌─────────────────┼──────────────────┐
   ┌────▼────┐       ┌────▼────┐        ┌────▼────┐
   │ app #1  │       │ app #2  │  …     │dashboard│     all managed by PM2
   └─────────┘       └─────────┘        └─────────┘
```

Tested on a 2.8 GB RAM, aarch64 tablet. It is a fine place for demos, side projects and small
APIs — **not** for anything that needs guaranteed uptime (see [Limits](#limits)).

---

## Contents
1. [What you need](#1-what-you-need)
2. [Connect your laptop to the tablet](#2-connect-your-laptop-to-the-tablet)
3. [Install the stack in Termux](#3-install-the-stack-in-termux)
4. [Workspace, PM2 and a health-check app](#4-workspace-pm2-and-a-health-check-app)
5. [Nginx reverse proxy](#5-nginx-reverse-proxy)
6. [Go public with ngrok](#6-go-public-with-ngrok)
7. [Survive reboots](#7-survive-reboots)
8. [Deploy your own app](#8-deploy-your-own-app)
9. [The dashboard](#9-the-dashboard)
10. [Watchdog and log rotation](#10-watchdog-and-log-rotation)
11. [Pitfalls we hit (and the fixes)](#11-pitfalls-we-hit-and-the-fixes)
12. [Security checklist](#12-security-checklist)
13. [Limits](#limits)
14. [Repo layout](#14-repo-layout)

---

## 1. What you need

| Thing | Notes |
|---|---|
| Android tablet/phone | Android 7+, ~3 GB free storage, keep it **on a charger** |
| **Termux from F-Droid** | The Play Store build is outdated and its package repos are broken. Install F-Droid, then Termux and **Termux:Boot** from it |
| A laptop | Windows/macOS/Linux with `adb` (Android platform-tools) and an SSH client |
| Wi-Fi | The tablet must stay on Wi-Fi |
| An ngrok account | Free. Gives you one **static domain** and an authtoken |
| (Optional) MongoDB Atlas | Free M0 cluster if your app needs a database |

Termux limits worth knowing: **no `sudo`/`apt`/`systemctl`**, use `pkg`; config lives under
`$PREFIX/etc/` (not `/etc/`); ports **below 1024 cannot be bound**, so Nginx uses **8080**.

## 2. Connect your laptop to the tablet

Typing on a tablet is painful; do everything over SSH.

1. **Tablet:** Settings → About → tap *Build number* 7× → Developer options → enable **USB debugging**.
   Plug in the USB cable, choose *File transfer* mode, and tap **Allow** on the "Allow USB debugging?" prompt.
2. **Laptop:** `adb devices` must list the device as `device` (not `unauthorized`).
3. **Tablet (Termux):**
   ```sh
   pkg install -y openssh
   passwd            # optional, only if you want password login
   sshd              # listens on port 8022
   whoami            # note the username, e.g. u0_a217
   ```
4. **Laptop:** create a key and authorize it:
   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/id_ed25519 -N ""
   cat ~/.ssh/id_ed25519.pub        # paste this line into Termux:
   #   mkdir -p ~/.ssh && echo "<paste>" >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys
   adb forward tcp:8022 tcp:8022
   ssh -p 8022 <termux-user>@127.0.0.1
   ```
   Use **`127.0.0.1`, not `localhost`** — `localhost` resolves to IPv6 first and the forward only speaks IPv4.
   The forward only exists while the USB cable is plugged in. For cable-free access, give the tablet a
   fixed LAN IP and use `ssh -p 8022 <user>@<tablet-ip>` from the same Wi-Fi.

From here on, every command is run **in the tablet's shell over SSH**.

## 3. Install the stack in Termux

```sh
termux-wake-lock                       # keep the CPU awake
pkg update -y && pkg upgrade -y
pkg install -y git nodejs python nginx openssh proot resolv-conf
npm install -g pm2
```
(`scripts/setup-packages.sh` does the same.) Check: `node -v`, `pm2 -v`, `nginx -v`.

## 4. Workspace, PM2 and a health-check app

```sh
mkdir -p ~/hosting/apps/healthcheck ~/hosting/logs
```
Copy `apps/healthcheck/*` from this repo into `~/hosting/apps/healthcheck/`, then:
```sh
cd ~/hosting/apps/healthcheck
pm2 start server.js --name healthcheck -o ~/hosting/logs/healthcheck.out.log -e ~/hosting/logs/healthcheck.err.log
pm2 save
curl http://127.0.0.1:3001      # {"status":"ok","uptime":...}
```
Install the helper scripts: copy `scripts/*.sh` to `~/hosting/` and `chmod +x ~/hosting/*.sh`.

## 5. Nginx reverse proxy

Copy the files from `nginx/` into Termux's Nginx config directory:
```sh
N=$PREFIX/etc/nginx
mkdir -p $N/sites-available $N/sites-enabled $N/apps.d
cp nginx/nginx.conf nginx/proxy_params.conf $N/
cp nginx/healthcheck.conf $N/sites-available/
ln -sf $N/sites-available/healthcheck.conf $N/sites-enabled/healthcheck.conf
nginx -t && nginx
curl http://127.0.0.1:8080/health
```
How it is organised:
- `nginx.conf` includes `sites-enabled/*.conf` and writes logs to `~/hosting/logs/`.
- `healthcheck.conf` is the **single server block on :8080** with path-based routing:
  `/dashboard/`, `/apps/<name>/` (via `include apps.d/*.conf`), and `/` → health-check.
- Each deployed app gets one small file in `apps.d/` (the dashboard writes these for you):
  ```nginx
  location /apps/myapp/ {
      proxy_pass http://127.0.0.1:3002/;   # trailing slash strips the /apps/myapp/ prefix
      include /data/data/com.termux/files/usr/etc/nginx/proxy_params.conf;
  }
  ```
- Reload after changes: `nginx -t && nginx -s reload`.

## 6. Go public with ngrok

1. In the ngrok dashboard, copy your **authtoken** and note your free **static domain**
   (`something.ngrok-free.dev`).
2. Install the agent (v3, arm64) and add the token:
   ```sh
   cd $TMPDIR
   curl -fsSLO https://bin.equinox.io/c/bNyj1mQVY4c/ngrok-v3-stable-linux-arm64.tgz
   tar -xzf ngrok-v3-stable-linux-arm64.tgz && mv ngrok $PREFIX/bin/ && rm ngrok-v3-stable-linux-arm64.tgz
   ngrok config add-authtoken <YOUR_NGROK_AUTHTOKEN>
   ```
3. **DNS fix for Termux.** Run it once by hand: `ngrok http --url=https://<YOUR_NGROK_DOMAIN> 8080`.
   If it loops on *Reconnecting* with `lookup … on [::1]:53: connection refused`, Termux has no
   `/etc/resolv.conf`. Wrap ngrok in `termux-chroot` (that is why we installed `proot` + `resolv-conf`):
   ```sh
   termux-chroot ngrok http --url=https://<YOUR_NGROK_DOMAIN> 8080
   ```
4. Run it under PM2 (`scripts/start-ngrok.sh <YOUR_NGROK_DOMAIN>` does this):
   ```sh
   pm2 start termux-chroot --name ngrok --interpreter none \
     -o ~/hosting/logs/ngrok.out.log -e ~/hosting/logs/ngrok.err.log -- \
     ngrok http --url=https://<YOUR_NGROK_DOMAIN> 8080
   pm2 save
   ```
5. Check from another machine: `curl https://<YOUR_NGROK_DOMAIN>/health`.

> **Free-tier gotcha.** ngrok answers *browser* `GET` requests with an HTML warning page
> (`ERR_NGROK_6024`) and never forwards them. `curl` and `POST`s work, so it looks like your frontend
> is "half broken". If a browser frontend calls your API through ngrok, send the header
> `ngrok-skip-browser-warning: true` on every request **and** allow it in your server's CORS
> `allowedHeaders`. (Adding the header at the tunnel with a traffic policy does *not* work.)

## 7. Survive reboots

Three things must be true: Termux isn't killed, Termux:Boot runs your script, and the script works in
Termux:Boot's **minimal environment**.

1. Install **Termux:Boot** (F-Droid) and **open it once**.
2. Tablet settings → Apps → Termux (and Termux:Boot) → Battery → **Unrestricted**. Also *Display over
   other apps* → allow for Termux. From the laptop you can set the battery exemption with:
   ```sh
   adb shell dumpsys deviceidle whitelist +com.termux
   adb shell dumpsys deviceidle whitelist +com.termux.boot
   ```
3. Install the start script and the boot hook:
   ```sh
   cp scripts/start-stack.sh ~/hosting/ && chmod +x ~/hosting/start-stack.sh
   mkdir -p ~/.termux/boot
   printf '#!/data/data/com.termux/files/usr/bin/bash\nexec ~/hosting/start-stack.sh\n' > ~/.termux/boot/start-hosting.sh
   chmod +x ~/.termux/boot/start-hosting.sh
   ```
   `start-stack.sh` starts `sshd`, Nginx and `pm2 resurrect`, with retries. Read its header comment —
   it works around two boot-only problems (see [Pitfalls](#11-pitfalls-we-hit-and-the-fixes)).
4. **Test it:** reboot the tablet and wait 2–3 minutes. `curl https://<YOUR_NGROK_DOMAIN>/health`
   should answer without you opening Termux. If the tablet has a lock-screen PIN, Android may wait for
   the first unlock before running boot scripts.

## 8. Deploy your own app

Your app must **listen on the `PORT` environment variable** and bind `127.0.0.1` (or `0.0.0.0`).

**Manual way (`deploy.sh`):**
```sh
cd ~/hosting/apps && git clone https://github.com/you/your-api.git myapp
echo "PORT=3002" > myapp/.env             # plus your secrets
~/hosting/deploy.sh myapp                  # git pull → npm install → pm2 start/restart → pm2 save
cat > $PREFIX/etc/nginx/apps.d/myapp.conf <<EOF
location /apps/myapp/ {
    proxy_pass http://127.0.0.1:3002/;
    include $PREFIX/etc/nginx/proxy_params.conf;
}
EOF
nginx -t && nginx -s reload
# live at https://<YOUR_NGROK_DOMAIN>/apps/myapp/
```
**Repo with a `server/` subfolder** (monorepo) — check out only the backend:
```sh
cd ~/hosting/repos
git clone --filter=blob:none --sparse https://github.com/you/monorepo.git
cd monorepo && git sparse-checkout set server
ln -s ~/hosting/repos/monorepo/server ~/hosting/apps/myapp
```
`deploy.sh` works inside a sub-folder of a git repo, and picks up `~/hosting/ecosystem/<app>.config.cjs`
if you need a custom PM2 config.

**Or use the dashboard** (next section) and skip the manual steps entirely.

## 9. The dashboard

A small Express app (`dashboard/`, ~50 MB RAM, vanilla HTML/JS — no build step): upload a `.zip` or
give a Git URL, set env vars, then it assigns a port, installs dependencies, starts the app in PM2 and
writes the Nginx route. It also shows status, logs, restart, edit-env and delete.

```sh
mkdir -p ~/hosting/dashboard
# copy the contents of dashboard/ from this repo into ~/hosting/dashboard/
cd ~/hosting/dashboard && npm install --omit=dev
bash ~/hosting/dashboard-init.sh          # generates .env (password hash + session secret) and PRINTS the password once
pm2 start server.js --name dashboard --max-memory-restart 200M \
  -o ~/hosting/logs/dashboard.out.log -e ~/hosting/logs/dashboard.err.log
pm2 save && nginx -s reload
```
Open `https://<YOUR_NGROK_DOMAIN>/dashboard/` and sign in with the printed password.

Security model: login required for everything (signed `HttpOnly`/`SameSite=Strict` cookie, bcrypt hash,
login throttling); app names restricted to `^[a-z0-9][a-z0-9-]*$`; zip extraction rejects path traversal
and has size/entry limits; git URLs must be `https://`; only one deploy runs at a time; the server
listens on `127.0.0.1` only. It **runs arbitrary code by design** — keep the password strong and secret.

Apps deployed by the dashboard live in `~/hosting/apps/<name>/`, with their route in
`$PREFIX/etc/nginx/apps.d/<name>.conf` and a generated PM2 file in `dashboard/ecosystem/`.

## 10. Watchdog and log rotation

```sh
pm2 install pm2-logrotate && pm2 set pm2-logrotate:max_size 5M && pm2 set pm2-logrotate:retain 3
cp scripts/watchdog.sh ~/hosting/ && chmod +x ~/hosting/watchdog.sh
pm2 start ~/hosting/watchdog.sh --name watchdog --interpreter bash --cron-restart "*/2 * * * *" --no-autorestart
pm2 save
```
The watchdog checks `/health` every 2 minutes and restarts the health-check app / Nginx / ngrok if needed.
(It shows as `stopped` between runs — that is normal.)

## 11. Pitfalls we hit (and the fixes)

| Symptom | Cause | Fix |
|---|---|---|
| `ssh localhost -p 8022` → connection refused/closed | `localhost` → IPv6 `::1` | use `127.0.0.1` |
| `adb devices` empty / `unauthorized` | charge-only cable mode, debugging off, prompt not accepted | file-transfer mode, enable USB debugging, tap *Allow*; try `Revoke USB debugging authorizations` |
| `sshd` not reachable although "started" | OpenSSH not installed / not started | `pkg install openssh && sshd` |
| Scripts piped from PowerShell fail on line 1 (`set: command not found`) | a UTF-8 **BOM** is prepended | write the script to a file **without BOM** and `scp` it, don't pipe it |
| `pgrep -x nginx` never matches | process title is `nginx: master process` | `pgrep -f "nginx: master"` |
| Nginx `bind() … Address already in use` after reload | stale master process | `kill` the old PIDs, start once |
| ngrok loops on *Reconnecting*, `lookup … [::1]:53` | no `/etc/resolv.conf` in Termux | wrap with `termux-chroot` (`proot` + `resolv-conf`) |
| Browser `GET`s fail, `POST`s work, server never sees the GET | ngrok free-tier interstitial `ERR_NGROK_6024` | send `ngrok-skip-browser-warning: true` + allow in CORS |
| Stack doesn't come back after reboot; `pm2 resurrect` does nothing | Termux:Boot env has **no `/usr/bin/env`** → `pm2`'s `#!/usr/bin/env node` fails (`bad interpreter`) | call `node $PREFIX/lib/node_modules/pm2/bin/pm2 …` directly (done in `start-stack.sh`) |
| `pm2 resurrect` right after daemon start restores nothing | race with daemon/module start | wait + retry loop (done in `start-stack.sh`) |
| Stopping a PM2 app leaves the old process holding the port | `bash -c "npm start"` leaves an orphaned child | start apps with `exec <cmd>` (the dashboard does) |
| `MongooseError: buffering timed out`, login hangs 10 s then 500 | database unreachable (here: Atlas cluster **deleted**; check `nslookup` of the host) | fix `MONGO_URL`; allow `0.0.0.0/0` in Atlas network access |
| CORS error calling `https://your-…onrender.com/…` | frontend built with a **placeholder** `VITE_API_URL` | set `VITE_API_URL` on the host and **redeploy** (build-time variable) |
| socket.io connects but nothing arrives under `/apps/x/` | `socket.io-client` treats a URL path as a *namespace* | proxy `/socket.io/` at the domain root to the app |
| `nginx` can't listen on 80 | no privileged ports in Termux | use 8080 |

## 12. Security checklist

- Treat **anything you paste into a chat or commit** as exposed — rotate passwords, tokens and DB credentials.
- Use a long random dashboard password; don't reuse it. Never commit `.env`, `apps.json`, `ecosystem/`.
- ngrok URLs are public: put auth in front of anything private; the free domain is open to anyone who has it.
- Atlas `0.0.0.0/0` is convenient (your tablet's IP changes) but weak — use a strong DB password and a
  user limited to one database.
- Keep Termux packages updated: `pkg upgrade -y`. Only run code you trust — the dashboard executes uploads.

## Limits

- Single device, single Wi-Fi link, single power cable: **no HA**. If the tablet loses power or Wi-Fi, you are offline.
- 2–3 GB RAM → a handful of small apps. Use `max_memory_restart` in PM2.
- Free ngrok: one static domain, interstitial for browsers, bandwidth/request limits, URL is not yours.
- Some Python/Node packages that need native compilation may fail to build on Termux.

## 14. Repo layout

```
apps/healthcheck/        tiny Node app returning {"status":"ok","uptime":…} on :3001
dashboard/               the Mini-Render dashboard (server.js, lib/, public/)
nginx/                   nginx.conf, proxy_params.conf, healthcheck.conf (path-based routing)
scripts/
  setup-packages.sh      pkg installs + PM2
  start-ngrok.sh         run ngrok under PM2 with the termux-chroot DNS workaround
  start-stack.sh         idempotent boot script (sshd, nginx, pm2 resurrect) for Termux:Boot
  watchdog.sh            health watchdog run by PM2 every 2 minutes
  deploy.sh              pull → install → (re)start an app under PM2
  dashboard-init.sh      generate the dashboard's .env (bcrypt hash + session secret)
docs/                    extra notes
```

Placeholders to replace: `<YOUR_NGROK_DOMAIN>`, `<YOUR_NGROK_AUTHTOKEN>`, `<termux-user>`.
