(() => {
  'use strict';
  const form = document.getElementById('login');
  const err = document.getElementById('err');
  const btn = document.getElementById('go');
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    err.hidden = true;
    btn.disabled = true;
    try {
      const r = await fetch('api/login', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'mini-render' },
        body: JSON.stringify({ password: document.getElementById('password').value }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || 'Login failed');
      location.reload();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      btn.disabled = false;
    }
  });
})();
