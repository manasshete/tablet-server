'use strict';
// Tiny .env parser/serializer shared by the dashboard and generated PM2 ecosystem files.

function parseEnv(text) {
  const out = {};
  const lines = String(text).split(/\r?\n/);
  for (let n = 0; n < lines.length; n++) {
    let line = lines[n].trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const i = line.indexOf('=');
    if (i < 1) throw new Error(`Invalid env line ${n + 1}: expected KEY=VALUE`);
    const k = line.slice(0, i).trim();
    let v = line.slice(i + 1).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`Invalid env key on line ${n + 1}`);
    if (v.length >= 2 && ((v[0] === '"' && v.endsWith('"')) || (v[0] === "'" && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

function serializeEnv(obj) {
  const lines = [];
  for (const [k, v0] of Object.entries(obj)) {
    const v = String(v0);
    const needsQuote = v !== v.trim() || /[#"'`\s]/.test(v);
    let s = v;
    if (needsQuote) {
      if (!v.includes("'")) s = `'${v}'`;
      else if (!v.includes('"')) s = `"${v}"`;
    }
    lines.push(`${k}=${s}`);
  }
  return lines.join('\n') + '\n';
}

module.exports = { parseEnv, serializeEnv };
