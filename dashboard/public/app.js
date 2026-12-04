(() => {
  'use strict';
  const $ = (s) => document.querySelector(s);

  async function api(path, opts = {}) {
    const r = await fetch('api/' + path, {
      credentials: 'same-origin',
      ...opts,
      headers: { 'X-Requested-With': 'mini-render', ...(opts.headers || {}) },
    });
    if (r.status === 401) { location.reload(); throw new Error('Session expired'); }
    let data = null;
    try { data = await r.json(); } catch { /* not json */ }
    if (!r.ok) throw new Error((data && data.error) || 'HTTP ' + r.status);
    return data;
  }
  const jsonBody = (o) => ({ headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(o) });

  // tiny DOM builder — everything goes through textContent, so no HTML injection
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'class') e.className = v;
      else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
      else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
    }
    for (const c of kids.flat()) {
      if (c == null || c === false) continue;
      e.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return e;
  }

  // ── modal ──
  const modal = $('#modal');
  let modalTimer = null;
  function openModal(title, body, onClose) {
    $('#modalTitle').textContent = title;
    const b = $('#modalBody'); b.replaceChildren(body);
    modal.hidden = false;
    modal.onClose = onClose;
  }
  function closeModal() {
    modal.hidden = true;
    clearInterval(modalTimer);
    if (modal.onClose) modal.onClose();
    modal.onClose = null;
  }
  $('#modalClose').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modal.hidden) closeModal(); });

  $('#logout').addEventListener('click', async () => {
    try { await api('logout', { method: 'POST' }); } finally { location.reload(); }
  });

  // ── deploy form ──
  let zipFile = null;
  const drop = $('#drop'), fileInput = $('#file');
  function setFile(f) {
    if (f && !/\.zip$/i.test(f.name)) { $('#deployStatus').textContent = 'Only .zip files are accepted'; return; }
    zipFile = f || null;
    $('#fileName').textContent = f ? `${f.name} (${(f.size / 1048576).toFixed(1)} MB)` : '';
  }
  drop.addEventListener('click', () => fileInput.click());
  drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } });
  fileInput.addEventListener('change', () => setFile(fileInput.files[0]));
  ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => setFile(e.dataTransfer.files[0]));

  let tab = 'zip';
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => {
    tab = b.dataset.tab;
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('active', x === b));
    $('#tab-zip').hidden = tab !== 'zip';
    $('#tab-git').hidden = tab !== 'git';
  }));

  async function pollJob(id) {
    const log = $('#jobLog');
    log.hidden = false; log.textContent = '';
    let from = 0;
    for (;;) {
      const j = await api(`jobs/${id}?from=${from}`);
      if (j.lines.length) {
        log.textContent += j.lines.join('\n') + '\n';
        log.scrollTop = log.scrollHeight;
      }
      from = j.next;
      if (j.status !== 'running') return j;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }

  $('#deploy-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const status = $('#deployStatus'), btn = $('#deployBtn');
    const fd = new FormData();
    fd.append('appName', $('#appName').value.trim());
    fd.append('runtime', $('#runtime').value);
    fd.append('startCommand', $('#startCommand').value);
    fd.append('envVars', $('#envVars').value);
    if (tab === 'zip') { if (zipFile) fd.append('zip', zipFile); }
    else fd.append('gitUrl', $('#gitUrl').value);
    btn.disabled = true;
    status.className = 'muted'; status.textContent = zipFile && tab === 'zip' ? 'Uploading…' : 'Starting…';
    try {
      const { jobId } = await api('deploy', { method: 'POST', body: fd });
      status.textContent = 'Deploying…';
      const j = await pollJob(jobId);
      if (j.status === 'done') { status.className = 'ok'; status.textContent = 'Deployed ✔'; }
      else { status.className = 'error'; status.textContent = 'Failed: ' + j.error; }
    } catch (e) {
      status.className = 'error'; status.textContent = e.message;
    } finally {
      btn.disabled = false;
      refresh();
    }
  });

  // ── services ──
  const fmtUptime = (ms) => {
    const s = Math.floor(ms / 1000);
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
    return Math.floor(s / 86400) + 'd ' + Math.floor((s % 86400) / 3600) + 'h';
  };
  const badgeClass = (s) => (s === 'online' ? 'ok' : s === 'errored' ? 'bad' : s === 'stopped' ? 'off' : 'warn');
  const liveUrl = (a) => new URL('..' + a.url, location.href).href; // /dashboard/ → /apps/<name>/

  async function act(btn, fn) {
    const old = btn.textContent;
    btn.disabled = true; btn.textContent = '…';
    try { await fn(); } catch (e) { alert(e.message); }
    btn.disabled = false; btn.textContent = old;
    refresh();
  }

  function showLogs(a) {
    const out = h('pre', { class: 'log tall' }), err = h('pre', { class: 'log tall err' });
    const body = h('div', {},
      h('div', { class: 'muted' }, 'stdout'), out,
      h('div', { class: 'muted' }, 'stderr'), err);
    const load = async () => {
      try {
        const d = await api(`apps/${encodeURIComponent(a.name)}/logs`);
        out.textContent = d.out || '(empty)'; err.textContent = d.err || '(empty)';
        out.scrollTop = out.scrollHeight; err.scrollTop = err.scrollHeight;
      } catch (e) { out.textContent = e.message; }
    };
    openModal(`Logs · ${a.name} (last 100 lines)`, body);
    load();
    modalTimer = setInterval(load, 4000);
  }

  async function editEnv(a) {
    const ta = h('textarea', { rows: 12, spellcheck: 'false', class: 'mono' });
    const msg = h('span', { class: 'muted' }, 'PORT is managed automatically. Saving restarts the service.');
    const save = h('button', { class: 'btn primary', type: 'button' }, 'Save & restart');
    save.addEventListener('click', () => act(save, async () => {
      await api(`apps/${encodeURIComponent(a.name)}/env`, { method: 'POST', ...jsonBody({ envVars: ta.value }) });
      closeModal();
    }));
    try {
      const d = await api(`apps/${encodeURIComponent(a.name)}/env`);
      ta.value = d.envVars;
    } catch (e) { ta.value = ''; msg.textContent = e.message; }
    openModal(`Environment · ${a.name}`, h('div', {}, ta, h('div', { class: 'row' }, save, msg)));
  }

  function card(a) {
    const url = liveUrl(a);
    return h('div', { class: 'svc' },
      h('div', { class: 'svc-main' },
        h('div', { class: 'svc-title' },
          h('strong', {}, a.name),
          h('span', { class: 'badge ' + badgeClass(a.status) }, a.status)),
        h('a', { href: url, target: '_blank', rel: 'noopener', class: 'link' }, url),
        h('div', { class: 'muted small' },
          `${a.runtime} · port ${a.port}`,
          a.status === 'online' ? ` · up ${fmtUptime(a.uptime)}` : '',
          a.memory ? ` · ${(a.memory / 1048576).toFixed(0)} MB` : '',
          a.restarts ? ` · ${a.restarts} restarts` : '',
          a.source === 'git' ? ' · git' : '')),
      h('div', { class: 'svc-actions' },
        h('button', { class: 'btn', type: 'button', onclick: () => editEnv(a) }, 'Edit Env'),
        h('button', { class: 'btn', type: 'button', onclick: () => showLogs(a) }, 'Logs'),
        h('button', { class: 'btn', type: 'button', onclick: (e) => act(e.currentTarget, () => api(`apps/${encodeURIComponent(a.name)}/restart`, { method: 'POST' })) }, 'Restart'),
        h('button', { class: 'btn danger', type: 'button', onclick: (e) => {
          if (confirm(`Delete "${a.name}"? This stops it and removes its files, logs and route.`)) {
            act(e.currentTarget, () => api(`apps/${encodeURIComponent(a.name)}`, { method: 'DELETE' }));
          }
        } }, 'Delete')));
  }

  async function refresh() {
    try {
      const { apps } = await api('apps');
      const box = $('#services');
      box.replaceChildren(...(apps.length ? apps.map(card) : [h('p', { class: 'muted' }, 'No services yet — deploy one above.')]));
    } catch (e) {
      if (e.message !== 'Session expired') $('#services').replaceChildren(h('p', { class: 'error' }, e.message));
    }
  }
  refresh();
  setInterval(() => { if (!document.hidden && modal.hidden) refresh(); }, 5000);
})();
