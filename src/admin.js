// Admin dashboard: auth gate, saves management, usage chart, manual upload.
import { toast } from './utils.js';

const $ = (s) => document.querySelector(s);
const api = (path, opts) => fetch(path, opts);

function fmtBytes(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0; let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

function fmtDate(iso) {
  if (!iso) return '';
  try { return new Date(iso).toLocaleDateString(); } catch { return iso; }
}

// Toggle a button into a loading state (spinner + disabled) and back.
function setBtnLoading(btn, loading, busyLabel) {
  if (!btn) return;
  if (loading) {
    if (btn.dataset.label == null) btn.dataset.label = btn.textContent;
    btn.disabled = true;
    btn.innerHTML = `<span class="inline-spinner" style="margin-right:6px"></span>${busyLabel || btn.dataset.label}`;
  } else {
    btn.disabled = false;
    if (btn.dataset.label != null) { btn.textContent = btn.dataset.label; delete btn.dataset.label; }
  }
}

// ---- Auth gate ----

async function boot() {
  let authed = false;
  try {
    const r = await api('/api/auth/me');
    authed = r.ok && (await r.json()).authenticated;
  } catch {}
  if (authed) showPanel();
  else showLogin();
}

function showLogin() {
  $('#login').classList.remove('hidden');
  $('#panel').classList.add('hidden');
}

function showPanel() {
  $('#login').classList.add('hidden');
  $('#panel').classList.remove('hidden');
  loadSaves();
  loadStats();
}

$('#login-btn').addEventListener('click', async () => {
  const user = $('#login-user').value;
  const password = $('#login-pass').value;
  $('#login-err').textContent = '';
  const btn = $('#login-btn');
  setBtnLoading(btn, true, 'Signing in…');
  try {
    const r = await api('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ user, password }),
    });
    if (!r.ok) {
      $('#login-err').textContent = r.status === 401
        ? 'Invalid username or password.'
        : `Sign in failed (HTTP ${r.status}).`;
      return;
    }
    showPanel();
  } catch {
    $('#login-err').textContent = 'Sign in failed (network error).';
  } finally {
    setBtnLoading(btn, false);
  }
});

$('#login-pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#login-btn').click(); });

$('#logout-btn').addEventListener('click', async () => {
  await api('/api/auth/logout', { method: 'POST' });
  showLogin();
});

// ---- Saves table ----

async function loadSaves() {
  const body = $('#saves-body');
  $('#saves-empty').classList.add('hidden');
  body.innerHTML = `<tr><td colspan="7" class="muted" style="padding:18px 10px">
    <span class="inline-spinner" style="margin-right:8px"></span>Loading saves…</td></tr>`;

  let r;
  try {
    r = await api('/api/saves');
  } catch {
    body.innerHTML = `<tr><td colspan="7" style="color:#ec8a8a; padding:18px 10px">Failed to load saves (network error).</td></tr>`;
    return;
  }
  if (!r.ok) {
    if (r.status === 401) { showLogin(); return; }
    body.innerHTML = `<tr><td colspan="7" style="color:#ec8a8a; padding:18px 10px">Failed to load saves (HTTP ${r.status}).</td></tr>`;
    return;
  }
  const { saves } = await r.json();
  body.innerHTML = '';
  $('#saves-empty').classList.toggle('hidden', saves.length > 0);

  for (const s of saves) {
    const tr = document.createElement('tr');
    const enabled = !!s.enabled;
    tr.innerHTML = `
      <td><a class="slug-link" href="/${s.slug}" target="_blank" rel="noopener">/${s.slug}</a></td>
      <td>${escapeHtml(s.name)}</td>
      <td><span class="pill ${enabled ? 'on' : 'off'}">${enabled ? 'enabled' : 'disabled'}</span></td>
      <td>${fmtBytes(s.size_bytes)}</td>
      <td>${s.views ?? 0}</td>
      <td class="muted">${fmtDate(s.updated_at)}</td>
      <td><div class="row-actions">
        <button class="btn btn-sm" data-act="toggle">${enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn btn-sm" data-act="rename">Rename</button>
        <button class="btn btn-sm" data-act="slug">Slug</button>
        <button class="btn btn-sm" data-act="delete">Delete</button>
      </div></td>`;
    tr.querySelector('[data-act=toggle]').addEventListener('click', () => patchSave(s.slug, { enabled: !enabled }));
    tr.querySelector('[data-act=rename]').addEventListener('click', () => {
      const name = prompt('New name:', s.name);
      if (name && name.trim()) patchSave(s.slug, { name: name.trim() });
    });
    tr.querySelector('[data-act=slug]').addEventListener('click', () => {
      const slug = prompt('New slug (a-z, 0-9, hyphens):', s.slug);
      if (slug && slug.trim() && slug.trim() !== s.slug) patchSave(s.slug, { slug: slug.trim().toLowerCase() });
    });
    tr.querySelector('[data-act=delete]').addEventListener('click', () => {
      if (confirm(`Delete "${s.name}" (/${s.slug}) and its stored files? This cannot be undone.`)) deleteSave(s.slug);
    });
    body.appendChild(tr);
  }
}

async function patchSave(slug, body) {
  const r = await api(`/api/saves/${encodeURIComponent(slug)}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { toast(data.error || 'Update failed', 'error'); return; }
  toast('Updated', 'success', 1800);
  loadSaves(); loadStats();
}

async function deleteSave(slug) {
  const r = await api(`/api/saves/${encodeURIComponent(slug)}`, { method: 'DELETE' });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) { toast(data.error || 'Delete failed', 'error'); return; }
  toast('Deleted', 'success', 1800);
  loadSaves(); loadStats();
}

// ---- Stats + chart ----

async function loadStats() {
  const svg = $('#chart');
  svg.innerHTML = '<text x="300" y="74" fill="rgba(244,241,228,.4)" font-size="12" text-anchor="middle">Loading…</text>';
  let r;
  try { r = await api('/api/stats'); } catch { svg.innerHTML = ''; return; }
  if (!r.ok) { svg.innerHTML = ''; return; }
  const { daily, totals } = await r.json();
  $('#stat-saves').textContent = totals.save_count ?? 0;
  $('#stat-views').textContent = totals.total_views ?? 0;
  drawChart(daily || []);
}

function drawChart(daily) {
  const svg = $('#chart');
  svg.innerHTML = '';
  if (!daily.length) {
    svg.innerHTML = '<text x="300" y="74" fill="rgba(244,241,228,.4)" font-size="12" text-anchor="middle">No views yet</text>';
    return;
  }
  const W = 600; const H = 140; const pad = 8;
  const max = Math.max(1, ...daily.map((d) => d.views));
  const n = daily.length;
  const x = (i) => pad + (n === 1 ? (W - 2 * pad) / 2 : (i * (W - 2 * pad)) / (n - 1));
  const y = (v) => H - pad - (v / max) * (H - 2 * pad);

  const pts = daily.map((d, i) => `${x(i).toFixed(1)},${y(d.views).toFixed(1)}`).join(' ');
  const area = `${pad},${H - pad} ${pts} ${(W - pad)},${H - pad}`;
  svg.innerHTML = `
    <polygon points="${area}" fill="rgba(234,95,40,.14)" />
    <polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" />`;
}

// ---- Manual upload ----

function safeKey(name) {
  return String(name).replace(/[^\w.-]+/g, '_').slice(0, 60);
}

$('#up-btn').addEventListener('click', async () => {
  const name = $('#up-name').value.trim();
  const slug = $('#up-slug').value.trim().toLowerCase();
  const fspFile = $('#up-fsp').files[0];
  const assets = [...$('#up-assets').files];
  $('#up-err').textContent = '';

  if (!name) { $('#up-err').textContent = 'Name is required.'; return; }
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) { $('#up-err').textContent = 'Invalid slug.'; return; }
  if (!fspFile) { $('#up-err').textContent = 'Pick a .fsp file.'; return; }

  const btn = $('#up-btn');
  setBtnLoading(btn, true, 'Uploading…');
  try {
    let snap;
    try {
      snap = JSON.parse(await fspFile.text());
    } catch {
      $('#up-err').textContent = 'The .fsp file is not valid JSON.';
      return;
    }

    // Match each asset file to its key in the project's asset manifest by
    // filename, so the keys the project expects line up with what we upload.
    const wanted = collectAssetKeys(snap);
    const items = assets.map((f) => ({
      file: f,
      key: wanted.get(f.name) || safeKey(f.name),
    }));

    // 1. Create the save + get presigned URLs.
    const r = await api('/api/saves', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        slug, name, fsp: snap,
        assets: items.map((it) => ({ key: it.key, size: it.file.size })),
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) { $('#up-err').textContent = data.error || `Upload failed (HTTP ${r.status}).`; return; }
    const urlByKey = new Map((data.uploads || []).map((u) => [u.key, u.url]));

    // 2. Upload assets directly to R2; roll back on failure.
    try {
      let i = 0;
      for (const it of items) {
        const put = urlByKey.get(it.key);
        if (!put) continue;
        i += 1;
        setBtnLoading(btn, true, `Uploading ${i}/${items.length}…`);
        const pr = await fetch(put, {
          method: 'PUT',
          body: it.file,
          headers: { 'content-type': it.file.type || 'application/octet-stream' },
        });
        if (!pr.ok) throw new Error(`asset upload failed (HTTP ${pr.status})`);
      }
      await api(`/api/saves/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
    } catch (e) {
      try { await api(`/api/saves/${encodeURIComponent(slug)}`, { method: 'DELETE' }); } catch {}
      $('#up-err').textContent = (e instanceof TypeError)
        ? 'Direct upload to storage was blocked — the R2 bucket needs a CORS rule allowing PUT from this site (see README).'
        : `Upload failed — ${e.message}`;
      return;
    }

    toast(`Uploaded to /${slug}`, 'success', 4000);
    $('#up-name').value = ''; $('#up-slug').value = '';
    $('#up-fsp').value = ''; $('#up-assets').value = '';
    loadSaves(); loadStats();
  } finally {
    setBtnLoading(btn, false);
  }
});

// Map original filename -> manifest key, from a project's asset manifest.
function collectAssetKeys(snap) {
  const map = new Map();
  const a = snap?.assets;
  if (a?.model?.key && a.model?.name) map.set(a.model.name, a.model.key);
  if (a?.media) {
    for (const g of Object.keys(a.media)) {
      const m = a.media[g];
      if (m?.key && m?.name) map.set(m.name, m.key);
    }
  }
  return map;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

boot();
