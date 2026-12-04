'use strict';
const express = require('express');
const multer = require('multer');
const AdmZip = require('adm-zip');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { parseEnv, serializeEnv } = require('./lib/env');

// ── Paths / config ──────────────────────────────────────────────────────────
const HOME = process.env.HOME || '/data/data/com.termux/files/home';
const PREFIX = process.env.PREFIX || '/data/data/com.termux/files/usr';
const ROOT = path.join(HOME, 'hosting');
const DASH = __dirname;
const APPS_DIR = path.join(ROOT, 'apps');
const LOGS_DIR = path.join(ROOT, 'logs');
const ECO_DIR = path.join(DASH, 'ecosystem');
const APPS_JSON = path.join(DASH, 'apps.json');
const NGINX_APPS = path.join(PREFIX, 'etc', 'nginx', 'apps.d');
const PROXY_PARAMS = path.join(PREFIX, 'etc', 'nginx', 'proxy_params.conf');
const PM2_BIN = path.join(PREFIX, 'lib', 'node_modules', 'pm2', 'bin', 'pm2');
const BASH = path.join(PREFIX, 'bin', 'bash');
const NGINX = path.join(PREFIX, 'bin', 'nginx');

let cfg = {};
try { cfg = parseEnv(fs.readFileSync(path.join(DASH, '.env'), 'utf8')); } catch { /* handled below */ }
const PORT = parseInt(cfg.PORT || '3000', 10);
const ADMIN_HASH = cfg.ADMIN_PASSWORD_HASH;
const SECRET = cfg.SESSION_SECRET;
if (!ADMIN_HASH || !SECRET || SECRET.length < 32) {
  console.error('Missing ADMIN_PASSWORD_HASH / SESSION_SECRET in .env — refusing to start.');
  process.exit(1);
}

const NAME_RE = /^[a-z0-9][a-z0-9-]{0,38}$/;
const RESERVED_NAMES = new Set(['dashboard', 'healthcheck', 'ngrok', 'watchdog', 'cloudflared', 'pm2-logrotate', 'nginx', 'api', 'apps']);
const RESERVED_PORTS = new Set([3000, 3001, 8022, 8080, 4040]);
const MAX_ZIP_BYTES = 100 * 1024 * 1024;
const MAX_UNZIPPED_BYTES = 400 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20000;

fs.mkdirSync(APPS_DIR, { recursive: true });
fs.mkdirSync(LOGS_DIR, { recursive: true });
fs.mkdirSync(ECO_DIR, { recursive: true, mode: 0o700 });
fs.mkdirSync(NGINX_APPS, { recursive: true });

// ── Small helpers ───────────────────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function httpErr(status, message) { const e = new Error(message); e.status = status; return e; }
const appDir = (name) => path.join(APPS_DIR, name);
const logFiles = (name) => ({ out: path.join(LOGS_DIR, `${name}.out.log`), err: path.join(LOGS_DIR, `${name}.err.log`) });
function maskUrl(u) { return String(u || '').replace(/\/\/[^/@\s]*@/, '//***@'); }
function validName(n) { return typeof n === 'string' && NAME_RE.test(n) && !RESERVED_NAMES.has(n); }

function loadApps() {
  try { return JSON.parse(fs.readFileSync(APPS_JSON, 'utf8')); } catch { return {}; }
}
function saveApps(apps) {
  const tmp = APPS_JSON + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(apps, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, APPS_JSON);
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => s.close(() => resolve(true)));
    s.listen(port, '0.0.0.0');
  });
}
async function allocPort(apps) {
  const used = new Set(Object.values(apps).map((a) => a.port));
  for (let p = 3002; p < 3200; p++) {
    if (used.has(p) || RESERVED_PORTS.has(p)) continue;
    if (await isPortFree(p)) return p;
  }
  throw httpErr(507, 'No free port available');
}

function execp(file, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 60000, maxBuffer: 10 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; return reject(err); }
      resolve({ stdout, stderr });
    });
  });
}
const pm2 = (args) => execp(process.execPath, [PM2_BIN, ...args]);

async function pm2List() {
  try {
    const { stdout } = await pm2(['jlist']);
    const line = stdout.split('\n').find((l) => l.startsWith('[{') || l.trim() === '[]');
    return line ? JSON.parse(line) : [];
  } catch { return []; }
}

// Run a command, streaming output lines into job.log
function run(job, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    job.log(`$ ${[cmd, ...args].map(maskUrl).join(' ')}`);
    const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { child.kill('SIGKILL'); job.log('!! timed out'); }, opts.timeoutMs || 15 * 60 * 1000);
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { job.log('  ' + maskUrl(buf.slice(0, i))); buf = buf.slice(i + 1); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (buf) job.log('  ' + maskUrl(buf));
      code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited with code ${code}`));
    });
  });
}

// ── Auth (stateless signed cookie) ──────────────────────────────────────────
const COOKIE = 'mr_sid';
const SESSION_MS = 12 * 3600 * 1000;
const sign = (p) => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
function makeToken() {
  const p = Buffer.from(JSON.stringify({ exp: Date.now() + SESSION_MS, n: crypto.randomBytes(8).toString('hex') })).toString('base64url');
  return `${p}.${sign(p)}`;
}
function verifyToken(t) {
  if (!t || typeof t !== 'string') return false;
  const [p, s] = t.split('.');
  if (!p || !s) return false;
  const a = Buffer.from(s), b = Buffer.from(sign(p));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
  try { return JSON.parse(Buffer.from(p, 'base64url').toString()).exp > Date.now(); } catch { return false; }
}
function getCookie(req, name) {
  const h = req.headers.cookie || '';
  for (const part of h.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
function cookiePath(req) {
  const p = req.headers['x-forwarded-prefix'];
  return typeof p === 'string' && /^\/[a-z0-9-]*$/.test(p) ? (p === '' ? '/' : p) : '/';
}
function setSessionCookie(req, res, value, maxAgeSec) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=${cookiePath(req)}; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`);
}

// login throttling: per-IP and global (so a spoofed X-Forwarded-For can't bypass it)
const WINDOW = 15 * 60 * 1000;
const fails = new Map();
let globalFails = [];
function pruneFails() {
  const now = Date.now();
  globalFails = globalFails.filter((t) => now - t < WINDOW);
  for (const [ip, arr] of fails) {
    const f = arr.filter((t) => now - t < WINDOW);
    f.length ? fails.set(ip, f) : fails.delete(ip);
  }
}
const blocked = (ip) => { pruneFails(); return (fails.get(ip) || []).length >= 5 || globalFails.length >= 25; };
function recordFail(ip) { const a = fails.get(ip) || []; a.push(Date.now()); fails.set(ip, a); globalFails.push(Date.now()); }

// ── Static files (kept in memory; tiny) ─────────────────────────────────────
const pub = (f) => fs.readFileSync(path.join(DASH, 'public', f));
const files = {
  index: pub('index.html'), login: pub('login.html'),
  appjs: pub('app.js'), loginjs: pub('login.js'), css: pub('style.css'),
};

// ── Express app ─────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy',
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  next();
});

// CSRF defence in depth (cookie is SameSite=Strict as well): mutating requests need a custom header
app.use((req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'mini-render') {
    return res.status(403).json({ error: 'Missing X-Requested-With header' });
  }
  next();
});
app.use(express.json({ limit: '200kb' }));

app.get('/assets/style.css', (req, res) => res.type('css').send(files.css));
app.get('/assets/login.js', (req, res) => res.type('js').send(files.loginjs));

app.post('/api/login', async (req, res) => {
  const ip = req.ip;
  if (blocked(ip)) return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
  const pw = req.body && req.body.password;
  const ok = typeof pw === 'string' && pw.length > 0 && pw.length <= 256 && (await bcrypt.compare(pw, ADMIN_HASH));
  if (!ok) { recordFail(ip); await sleep(400); return res.status(401).json({ error: 'Invalid password' }); }
  setSessionCookie(req, res, makeToken(), SESSION_MS / 1000);
  res.json({ ok: true });
});
app.post('/api/logout', (req, res) => { setSessionCookie(req, res, '', 0); res.json({ ok: true }); });

// everything below requires a valid session
app.use((req, res, next) => {
  if (verifyToken(getCookie(req, COOKIE))) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Unauthorized' });
  if (req.method === 'GET' && req.path === '/') return res.status(200).type('html').send(files.login);
  return res.status(401).type('text').send('Unauthorized');
});

app.get('/', (req, res) => res.type('html').send(files.index));
app.get('/assets/app.js', (req, res) => res.type('js').send(files.appjs));

// ── Busy lock: one mutating operation at a time (RAM is tight) ──────────────
let busy = false;
async function exclusive(fn) {
  if (busy) throw httpErr(409, 'Another operation is in progress. Try again shortly.');
  busy = true;
  try { return await fn(); } finally { busy = false; }
}

// ── PM2 ecosystem + start/stop ──────────────────────────────────────────────
function wrapExec(cmd) {
  // `exec` so the app is the PM2 child itself (clean stop, no orphaned grandchildren).
  // Compound commands can't be exec'd; leave them as-is.
  return /[;&|()`]/.test(cmd) ? cmd : `exec ${cmd}`;
}
async function writeEco(name, a) {
  const f = logFiles(name);
  const body = `// generated by Mini-Render — do not edit
const { parseEnv } = require(${JSON.stringify(path.join(DASH, 'lib', 'env.js'))});
const fs = require('fs');
let env = {};
try { env = parseEnv(fs.readFileSync(${JSON.stringify(path.join(appDir(name), '.env'))}, 'utf8')); } catch (e) {}
module.exports = { apps: [{
  name: ${JSON.stringify(name)},
  cwd: ${JSON.stringify(appDir(name))},
  script: ${JSON.stringify(BASH)},
  args: ${JSON.stringify(['-c', wrapExec(a.startCommand)])},
  interpreter: 'none',
  exec_mode: 'fork',
  autorestart: true,
  min_uptime: '10s',
  max_restarts: 10,
  max_memory_restart: '300M',
  merge_logs: true,
  out_file: ${JSON.stringify(f.out)},
  error_file: ${JSON.stringify(f.err)},
  env: Object.assign({ NODE_ENV: 'production' }, env, { PORT: ${JSON.stringify(String(a.port))} }),
}] };
`;
  const p = path.join(ECO_DIR, `${name}.config.cjs`);
  await fsp.writeFile(p, body, { mode: 0o600 });
  return p;
}
const ecoPath = (name) => path.join(ECO_DIR, `${name}.config.cjs`);

async function pm2Has(name) { return (await pm2List()).some((p) => p.name === name); }
async function startFresh(name, a) {
  const eco = await writeEco(name, a);
  try { await pm2(['delete', name]); } catch { /* not running */ }
  await pm2(['start', eco]);
  await pm2(['save']);
}

// ── Nginx ───────────────────────────────────────────────────────────────────
function nginxConf(name, port) {
  return `# generated by Mini-Render — do not edit
location = /apps/${name} { return 301 /apps/${name}/; }
location /apps/${name}/ {
    proxy_pass http://127.0.0.1:${port}/;
    include ${PROXY_PARAMS};
    proxy_set_header X-Forwarded-Prefix /apps/${name};
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    client_max_body_size 50m;
}
`;
}
async function nginxApply() {
  try { await execp(NGINX, ['-t']); }
  catch (e) { throw new Error('nginx -t failed: ' + String(e.stderr || e.message).trim().split('\n').slice(-3).join(' | ')); }
  try { await execp(NGINX, ['-s', 'reload']); }
  catch { await execp(NGINX, []); } // not running → start it
}
async function writeNginxConf(name, port) {
  const f = path.join(NGINX_APPS, `${name}.conf`);
  let prev = null;
  try { prev = await fsp.readFile(f, 'utf8'); } catch { /* new */ }
  const next = nginxConf(name, port);
  if (prev === next) return false;
  await fsp.writeFile(f, next);
  try { await nginxApply(); }
  catch (e) {
    if (prev === null) await fsp.rm(f, { force: true }); else await fsp.writeFile(f, prev);
    throw e;
  }
  return true;
}
async function removeNginxConf(name) {
  const f = path.join(NGINX_APPS, `${name}.conf`);
  if (!fs.existsSync(f)) return;
  await fsp.rm(f, { force: true });
  await nginxApply();
}

// ── Source handling ─────────────────────────────────────────────────────────
const KEEP = new Set(['node_modules', 'venv', '.env']);
async function cleanDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
  for (const n of await fsp.readdir(dir)) {
    if (!KEEP.has(n)) await fsp.rm(path.join(dir, n), { recursive: true, force: true });
  }
}

async function extractZip(zipPath, dir, job) {
  const zip = new AdmZip(zipPath);
  const entries = zip.getEntries().filter((e) => {
    const n = e.entryName.replace(/\\/g, '/');
    return !n.startsWith('__MACOSX/') && !n.endsWith('.DS_Store');
  });
  if (entries.length > MAX_ZIP_ENTRIES) throw new Error('Zip has too many files');
  let total = 0;
  for (const e of entries) total += e.header.size;
  if (total > MAX_UNZIPPED_BYTES) throw new Error('Zip is too large when extracted');

  const names = entries.map((e) => e.entryName.replace(/\\/g, '/'));
  // strip a single wrapping folder (e.g. "my-app/…")
  const tops = new Set(names.map((n) => n.split('/')[0]));
  let strip = '';
  if (tops.size === 1) {
    const top = [...tops][0];
    if (names.every((n) => n === top + '/' || n.startsWith(top + '/'))) strip = top + '/';
  }

  const base = path.resolve(dir) + path.sep;
  let count = 0;
  for (const e of entries) {
    if (e.isDirectory) continue;
    let rel = e.entryName.replace(/\\/g, '/');
    if (strip) rel = rel.slice(strip.length);
    if (!rel) continue;
    if (rel.includes('\0')) throw new Error('Illegal path in zip');
    rel = path.posix.normalize(rel);
    if (rel.startsWith('../') || rel === '..' || path.posix.isAbsolute(rel)) throw new Error('Illegal path in zip: ' + rel.slice(0, 80));
    const top = rel.split('/')[0];
    if (KEEP.has(top)) continue; // env is managed by the dashboard; deps are installed fresh
    const dest = path.resolve(dir, rel);
    if (!dest.startsWith(base)) throw new Error('Illegal path in zip: ' + rel.slice(0, 80));
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, e.getData(), { mode: 0o644 });
    count++;
  }
  job.log(`  extracted ${count} files`);
  if (count === 0) throw new Error('Zip contained no files');
}

const GIT_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' };

// ── Deploy jobs ─────────────────────────────────────────────────────────────
const jobs = new Map();
function newJob(name) {
  const job = { id: crypto.randomBytes(6).toString('hex'), app: name, status: 'running', lines: [], error: null, url: null, startedAt: Date.now() };
  job.log = (m) => { job.lines.push(String(m).slice(0, 500)); if (job.lines.length > 600) job.lines.splice(0, 100); };
  jobs.set(job.id, job);
  if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
  return job;
}

function validateDeploy(body, file) {
  const name = String(body.appName || '').trim();
  if (!validName(name)) throw httpErr(400, 'Invalid app name: use lowercase letters, digits and hyphens (max 39, must not start with a hyphen)');
  const runtime = String(body.runtime || '');
  if (!['node', 'python'].includes(runtime)) throw httpErr(400, 'runtime must be "node" or "python"');
  let startCommand = String(body.startCommand || '').trim();
  if (startCommand.length > 300 || /[\0\r\n]/.test(startCommand)) throw httpErr(400, 'Invalid start command');
  let env;
  try { env = parseEnv(body.envVars || ''); } catch (e) { throw httpErr(400, e.message); }
  if (Object.keys(env).length > 100) throw httpErr(400, 'Too many environment variables');
  for (const v of Object.values(env)) if (v.length > 4000) throw httpErr(400, 'Environment value too long');
  delete env.PORT; // assigned by the dashboard
  const gitUrl = String(body.gitUrl || '').trim();
  if (gitUrl && !/^https:\/\/[^\s'"`\\]{3,300}$/.test(gitUrl)) throw httpErr(400, 'Git URL must be an https:// URL');
  if (file && gitUrl) throw httpErr(400, 'Provide either a .zip or a Git URL, not both');
  return { name, runtime, startCommand, env, hasEnvText: String(body.envVars || '').trim().length > 0, gitUrl, zipPath: file ? file.path : null };
}

async function runDeploy(job, p) {
  const existing = loadApps()[p.name];
  const dir = appDir(p.name);
  let created = false; // true only once THIS run has started writing a brand-new app dir
  try {
    const apps = loadApps();

    if (!existing) {
      if (fs.existsSync(dir) || (await pm2Has(p.name))) throw new Error(`"${p.name}" already exists outside the dashboard; choose another name`);
      if (!p.zipPath && !p.gitUrl) throw new Error('Provide a .zip file or a Git URL');
    }
    const source = p.zipPath ? 'zip' : 'git';
    const gitUrl = p.gitUrl || (existing && existing.gitUrl) || '';
    if (existing && existing.source && existing.source !== source && (p.zipPath || p.gitUrl)) {
      throw new Error(`"${p.name}" was deployed from ${existing.source}; delete it first to switch source type`);
    }
    if (!p.zipPath && !gitUrl) throw new Error('Provide a .zip file or a Git URL');

    const port = existing ? existing.port : await allocPort(apps);
    job.log(`Assigned port ${port}`);

    // 1. source
    if (!existing) created = true; // the existence check above guarantees `dir` didn't exist
    if (p.zipPath) {
      job.log('Extracting zip…');
      await cleanDir(dir);
      await extractZip(p.zipPath, dir, job);
    } else if (existing && fs.existsSync(path.join(dir, '.git'))) {
      job.log('Updating from git…');
      const { stdout } = await execp('git', ['-C', dir, 'remote', 'get-url', 'origin'], { env: GIT_ENV });
      if (p.gitUrl && stdout.trim() !== p.gitUrl) throw new Error('Existing checkout uses a different repository; delete the app first');
      await run(job, 'git', ['-C', dir, 'pull', '--ff-only'], { env: GIT_ENV });
    } else {
      job.log('Cloning repository…');
      await fsp.mkdir(APPS_DIR, { recursive: true });
      await run(job, 'git', ['clone', '--depth', '1', '--', gitUrl, dir], { env: GIT_ENV });
    }

    // 2. env
    let env = p.env;
    if (existing && !p.hasEnvText) {
      try { env = parseEnv(await fsp.readFile(path.join(dir, '.env'), 'utf8')); delete env.PORT; } catch { env = {}; }
      job.log('Keeping existing environment variables');
    }
    await fsp.writeFile(path.join(dir, '.env'), serializeEnv({ ...env, PORT: port }), { mode: 0o600 });
    job.log(`Wrote .env (${Object.keys(env).length} variables + PORT)`);

    // 3. dependencies
    const buildEnv = { ...process.env };
    if (p.runtime === 'node') {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        job.log('Installing dependencies (npm)…');
        await run(job, 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: dir, env: buildEnv });
      } else job.log('No package.json — skipping npm install');
    } else {
      if (!fs.existsSync(path.join(dir, 'venv'))) {
        job.log('Creating virtualenv…');
        await run(job, 'python', ['-m', 'venv', 'venv'], { cwd: dir, env: buildEnv });
      }
      if (fs.existsSync(path.join(dir, 'requirements.txt'))) {
        job.log('Installing dependencies (pip)…');
        await run(job, path.join(dir, 'venv', 'bin', 'pip'), ['install', '-r', 'requirements.txt', '--no-input'], { cwd: dir, env: buildEnv });
      } else job.log('No requirements.txt — skipping pip install');
    }

    // 4. start command
    let cmd = p.startCommand || (existing && existing.startCommand) || '';
    if (!cmd) {
      if (p.runtime === 'node') {
        let hasStart = false;
        try { hasStart = !!JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts.start; } catch { /* no */ }
        cmd = hasStart ? 'npm start' : 'node server.js';
      } else cmd = './venv/bin/python app.py';
    }
    if (p.runtime === 'python') cmd = cmd.replace(/^python3?\s/, './venv/bin/python ');
    job.log(`Start command: ${cmd}`);

    const rec = {
      runtime: p.runtime, port, startCommand: cmd, source, gitUrl,
      createdAt: existing ? existing.createdAt : new Date().toISOString(), updatedAt: new Date().toISOString(),
    };
    const all = loadApps(); all[p.name] = rec; saveApps(all);

    // 5. PM2
    job.log('Starting in PM2…');
    await startFresh(p.name, rec);
    await sleep(4000);
    const proc = (await pm2List()).find((x) => x.name === p.name);
    const status = proc ? proc.pm2_env.status : 'missing';
    job.log(`Process status: ${status}`);

    // 6. Nginx
    job.log('Configuring Nginx route…');
    await writeNginxConf(p.name, port);
    job.url = `/apps/${p.name}/`;
    job.log(`Route ready: ${job.url}`);

    if (status !== 'online') throw new Error(`App is "${status}" — check its logs (the route has been created)`);
    job.status = 'done';
    job.log('✔ Deployed');
  } catch (e) {
    job.status = 'failed';
    job.error = e.message;
    job.log('✖ ' + e.message);
    // a failed first deploy must not leave a half-built app behind (it would block a retry)
    if (created && !loadApps()[p.name]) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(ecoPath(p.name), { force: true }).catch(() => {});
    }
  } finally {
    if (p.zipPath) fsp.rm(p.zipPath, { force: true }).catch(() => {});
    busy = false;
  }
}

const upload = multer({
  dest: path.join(os.tmpdir(), 'mini-render-uploads'),
  limits: { fileSize: MAX_ZIP_BYTES, files: 1, fields: 20, fieldSize: 200 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /\.zip$/i.test(file.originalname || '')),
});

app.post('/api/deploy', upload.single('zip'), async (req, res) => {
  let p;
  try {
    p = validateDeploy(req.body || {}, req.file);
    if (busy) throw httpErr(409, 'Another operation is in progress. Try again shortly.');
  } catch (e) {
    if (req.file) fsp.rm(req.file.path, { force: true }).catch(() => {});
    throw e;
  }
  busy = true;
  const job = newJob(p.name);
  runDeploy(job, p); // releases `busy` itself
  res.status(202).json({ jobId: job.id });
});

app.get('/api/jobs/:id', (req, res) => {
  const j = jobs.get(req.params.id);
  if (!j) throw httpErr(404, 'Unknown job');
  const from = Math.max(0, parseInt(req.query.from || '0', 10) || 0);
  res.json({ id: j.id, app: j.app, status: j.status, error: j.error, url: j.url, lines: j.lines.slice(from), next: j.lines.length });
});

// ── App management API ──────────────────────────────────────────────────────
function getApp(name) {
  if (!validName(name)) throw httpErr(400, 'Invalid app name');
  const a = loadApps()[name];
  if (!a) throw httpErr(404, 'No such app');
  return a;
}

app.get('/api/apps', async (req, res) => {
  const apps = loadApps();
  const list = await pm2List();
  const out = Object.entries(apps).map(([name, a]) => {
    const p = list.find((x) => x.name === name);
    return {
      name, runtime: a.runtime, port: a.port, startCommand: a.startCommand, source: a.source,
      gitUrl: maskUrl(a.gitUrl), createdAt: a.createdAt, updatedAt: a.updatedAt,
      status: p ? p.pm2_env.status : 'stopped', restarts: p ? p.pm2_env.restart_time : 0,
      memory: p && p.monit ? p.monit.memory : 0,
      uptime: p && p.pm2_env.status === 'online' ? Date.now() - p.pm2_env.pm_uptime : 0,
      url: `/apps/${name}/`,
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  res.json({ apps: out });
});

async function tailFile(f, lines = 100) {
  try {
    const st = await fsp.stat(f);
    const size = Math.min(st.size, 128 * 1024);
    const fh = await fsp.open(f, 'r');
    const buf = Buffer.alloc(size);
    await fh.read(buf, 0, size, st.size - size);
    await fh.close();
    const arr = buf.toString('utf8').split('\n');
    if (st.size > size) arr.shift();
    while (arr.length && arr[arr.length - 1] === '') arr.pop();
    return arr.slice(-lines).join('\n');
  } catch { return ''; }
}
app.get('/api/apps/:name/logs', async (req, res) => {
  getApp(req.params.name);
  const n = req.params.name;
  const f = logFiles(n);
  const pmLogs = path.join(HOME, '.pm2', 'logs');
  const out = (await tailFile(f.out)) || (await tailFile(path.join(pmLogs, `${n}-out.log`)));
  const err = (await tailFile(f.err)) || (await tailFile(path.join(pmLogs, `${n}-error.log`)));
  res.json({ out, err });
});

app.get('/api/apps/:name/env', async (req, res) => {
  getApp(req.params.name);
  let env = {};
  try { env = parseEnv(await fsp.readFile(path.join(appDir(req.params.name), '.env'), 'utf8')); } catch { /* none */ }
  delete env.PORT;
  res.json({ envVars: serializeEnv(env).trimEnd() });
});

app.post('/api/apps/:name/env', async (req, res) => {
  const a = getApp(req.params.name);
  let env;
  try { env = parseEnv((req.body && req.body.envVars) || ''); } catch (e) { throw httpErr(400, e.message); }
  if (Object.keys(env).length > 100) throw httpErr(400, 'Too many environment variables');
  delete env.PORT;
  await exclusive(async () => {
    await fsp.writeFile(path.join(appDir(req.params.name), '.env'), serializeEnv({ ...env, PORT: a.port }), { mode: 0o600 });
    await startFresh(req.params.name, a);
  });
  res.json({ ok: true });
});

app.post('/api/apps/:name/restart', async (req, res) => {
  const a = getApp(req.params.name);
  const name = req.params.name;
  await exclusive(async () => {
    if (await pm2Has(name)) { await pm2(['restart', name]); await pm2(['save']); }
    else await startFresh(name, a);
  });
  res.json({ ok: true });
});

app.delete('/api/apps/:name', async (req, res) => {
  getApp(req.params.name);
  const name = req.params.name;
  await exclusive(async () => {
    try { await pm2(['delete', name]); } catch { /* not running */ }
    await pm2(['save']);
    await removeNginxConf(name);
    const dir = appDir(name);
    const st = await fsp.lstat(dir).catch(() => null);
    if (st) { st.isSymbolicLink() ? await fsp.unlink(dir) : await fsp.rm(dir, { recursive: true, force: true }); }
    await fsp.rm(ecoPath(name), { force: true });
    const f = logFiles(name);
    await fsp.rm(f.out, { force: true }); await fsp.rm(f.err, { force: true });
    const all = loadApps(); delete all[name]; saveApps(all);
  });
  res.json({ ok: true });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));
app.use((req, res) => res.status(404).type('text').send('Not found'));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : err.name === 'MulterError' ? 400 : 500);
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 ? 'Internal error: ' + err.message : err.message });
});

// Make sure every registered app has its Nginx route (e.g. after the config was reset)
async function syncNginx() {
  let changed = false;
  for (const [name, a] of Object.entries(loadApps())) {
    const f = path.join(NGINX_APPS, `${name}.conf`);
    const want = nginxConf(name, a.port);
    let have = null;
    try { have = fs.readFileSync(f, 'utf8'); } catch { /* missing */ }
    if (have !== want) { fs.writeFileSync(f, want); changed = true; }
  }
  if (changed) { try { await nginxApply(); console.log('nginx routes synced'); } catch (e) { console.error('nginx sync failed:', e.message); } }
}

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Mini-Render dashboard listening on 127.0.0.1:${PORT}`);
  syncNginx();
});
