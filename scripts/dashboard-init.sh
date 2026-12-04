#!/data/data/com.termux/files/usr/bin/bash
# Generate ~/hosting/dashboard/.env with a random admin password (stored only as a bcrypt hash)
# and a session secret. The password is PRINTED ONCE — save it in a password manager.
# Run from anywhere after `npm install --omit=dev` inside ~/hosting/dashboard.
set -e
cd "$HOME/hosting/dashboard"
[ -f .env ] && { echo ".env already exists — delete it first if you really want a new password"; exit 1; }
umask 077
node -e '
const crypto = require("crypto"), bcrypt = require("bcryptjs"), fs = require("fs");
const pw = crypto.randomBytes(15).toString("base64url");
fs.writeFileSync(".env",
  "PORT=3000\n" +
  "ADMIN_PASSWORD_HASH=\x27" + bcrypt.hashSync(pw, 12) + "\x27\n" +
  "SESSION_SECRET=" + crypto.randomBytes(48).toString("hex") + "\n", { mode: 0o600 });
console.log("\nDashboard admin password (shown once): " + pw + "\n");
'
