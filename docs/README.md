# Extra notes

- **Battery/uptime:** keep the tablet plugged in. If it has a charge limit (80%) feature, enable it for 24/7 use.
- **Fixed IP for SSH over Wi-Fi:** reserve an address for the tablet in your router (DHCP reservation), then
  `ssh -p 8022 <termux-user>@<tablet-ip>` works without the USB cable on the same network.
- **Sending a file to the tablet from Windows without BOM problems:** write the script to a file with
  UTF-8 *without* BOM and `scp -P 8022 file user@127.0.0.1:` — don't pipe scripts through PowerShell.
- **Checking what the browser really sends:** Nginx's access log (`~/hosting/logs/nginx.access.log`) shows every
  request that gets past the tunnel. If a request is missing there, it never reached the tablet (e.g. the ngrok
  interstitial, DNS, or a CORS preflight failing in the browser).
- **Updating an app:** `~/hosting/deploy.sh <name>` (pull → install → restart). Dashboard-managed apps can also be
  redeployed by uploading a new zip with the same name (env vars are kept if you leave the box empty).
