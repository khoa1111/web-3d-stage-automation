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

function fmtDateTime(iso) {
  if (!iso) return '—';
  try { return new Date(iso).toLocaleString(); } catch { return iso; }
}

// Retention lifecycle thresholds (days of inactivity). Must mirror functions/_lib/meta.js.
const RETENTION_DAYS = 90;
const WARN_ORANGE_DAYS = 60;
const WARN_RED_DAYS = RETENTION_DAYS - 7;

function accessTime(s) { return s.last_access || s.created_at || s.updated_at || null; }
function inactivityDays(s) {
  const t = accessTime(s);
  if (!t) return 0;
  const ms = Date.now() - new Date(t).getTime();
  return ms > 0 ? ms / 86400000 : 0;
}

// Small inline action icons for the row buttons.
const ICONS = {
  enable:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  disable: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.9 10.9 0 0 1 12 19c-6.5 0-10-7-10-7a17.6 17.6 0 0 1 3.36-4.42"/><path d="M9.9 4.24A11 11 0 0 1 12 4c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.17 4.18"/><path d="M14.12 14.12A3 3 0 1 1 9.88 9.88"/><line x1="2" y1="2" x2="22" y2="22"/></svg>',
  rename:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  slug:    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>',
  delete:  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>',
};

function renderStorage(storage) {
  if (!storage) return;
  const used = Number(storage.used_bytes) || 0;
  const cap = Number(storage.cap_bytes) || (10 * 1024 ** 3);
  const pct = Math.min(100, (used / cap) * 100);
  const fill = document.querySelector('#storage-fill');
  document.querySelector('#storage-used').textContent = fmtBytes(used);
  document.querySelector('#storage-cap').textContent = fmtBytes(cap);
  fill.style.width = `${pct}%`;
  fill.className = 'storage-bar-fill' + (pct >= 90 ? ' full' : pct >= 70 ? ' warn' : '');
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
  let isAdmin = false;
  try {
    const r = await api('/api/auth/me');
    const me = r.ok ? await r.json() : {};
    // The dashboard is admin-only; a 'share' tier session cannot open it.
    isAdmin = !!me.authenticated && me.role === 'admin';
  } catch {}
  if (isAdmin) showPanel();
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
    // A valid login that isn't admin tier (e.g. the share user) cannot use the
    // dashboard. Reject it here so the panel never flashes.
    const data = await r.json().catch(() => ({}));
    if (data.role !== 'admin') {
      await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
      $('#login-err').textContent = 'This account cannot access the admin dashboard.';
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
  body.innerHTML = `<tr><td colspan="9" class="muted" style="padding:18px 10px">
    <span class="inline-spinner" style="margin-right:8px"></span>Loading saves…</td></tr>`;

  let r;
  try {
    r = await api('/api/saves');
  } catch {
    body.innerHTML = `<tr><td colspan="9" style="color:#ec8a8a; padding:18px 10px">Failed to load saves (network error).</td></tr>`;
    return;
  }
  if (!r.ok) {
    if (r.status === 401) { showLogin(); return; }
    body.innerHTML = `<tr><td colspan="9" style="color:#ec8a8a; padding:18px 10px">Failed to load saves (HTTP ${r.status}).</td></tr>`;
    return;
  }
  const { saves, storage } = await r.json();
  renderStorage(storage);
  body.innerHTML = '';
  $('#saves-empty').classList.toggle('hidden', saves.length > 0);

  for (const s of saves) {
    const tr = document.createElement('tr');
    const enabled = !!s.enabled;

    // Retention warning state: orange after 2 months idle, red within 7 days
    // of auto-deletion. Hover shows the scheduled deletion date.
    const idle = inactivityDays(s);
    let nameCls = '', nameTitle = '';
    if (idle >= WARN_RED_DAYS) { nameCls = 'warn-red'; }
    else if (idle >= WARN_ORANGE_DAYS) { nameCls = 'warn-orange'; }
    if (nameCls && s.deletion_date) {
      nameTitle = `Scheduled for deletion on ${fmtDate(s.deletion_date)} (inactive ${Math.floor(idle)} days)`;
    }

    const thumbCell = s.thumb
      ? `<img class="proj-thumb" src="${escapeHtml(s.thumb)}" alt="" loading="lazy" />`
      : `<div class="proj-thumb-empty">no img</div>`;

    tr.innerHTML = `
      <td class="thumb-cell">${thumbCell}</td>
      <td><a class="slug-link" href="/${s.slug}" target="_blank" rel="noopener">/${s.slug}</a></td>
      <td><span class="proj-name-cell ${nameCls}" ${nameTitle ? `title="${escapeHtml(nameTitle)}"` : ''}>${escapeHtml(s.name)}</span></td>
      <td><span class="pill ${enabled ? 'on' : 'off'}">${enabled ? 'enabled' : 'disabled'}</span></td>
      <td>${fmtBytes(s.size_bytes)}</td>
      <td>${s.views ?? 0}</td>
      <td class="muted">${fmtDate(s.updated_at)}</td>
      <td class="muted" title="${escapeHtml(fmtDateTime(s.last_access))}">${s.last_access ? fmtDate(s.last_access) : '—'}</td>
      <td><div class="row-actions">
        <button class="icon-btn" data-act="toggle" title="${enabled ? 'Disable' : 'Enable'}">${enabled ? ICONS.disable : ICONS.enable}</button>
        <button class="icon-btn" data-act="rename" title="Rename">${ICONS.rename}</button>
        <button class="icon-btn" data-act="slug" title="Change slug">${ICONS.slug}</button>
        <button class="icon-btn danger" data-act="delete" title="Delete">${ICONS.delete}</button>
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

// Geometry of the last-drawn chart, used by the hover handler to map a pointer
// x back to its day index.
let _chart = null;

function drawChart(daily) {
  const svg = $('#chart');
  const tip = $('#chart-tip');
  svg.innerHTML = '';
  tip.classList.add('hidden');
  _chart = null;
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
  const dots = daily.map((d, i) =>
    `<circle cx="${x(i).toFixed(1)}" cy="${y(d.views).toFixed(1)}" r="2.5" fill="var(--accent)" />`
  ).join('');
  svg.innerHTML = `
    <polygon points="${area}" fill="rgba(234,95,40,.14)" />
    <polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" />
    <line id="chart-cursor" class="chart-cursor" x1="0" y1="${pad}" x2="0" y2="${H - pad}" style="display:none" />
    ${dots}`;

  _chart = { daily, W, H, pad, xOf: x };
}

function onChartMove(e) {
  if (!_chart) return;
  const svg = $('#chart');
  const tip = $('#chart-tip');
  const rect = svg.getBoundingClientRect();
  if (!rect.width) return;
  // Map pointer x → viewBox x (linear; preserveAspectRatio="none") → nearest day.
  const vx = ((e.clientX - rect.left) / rect.width) * _chart.W;
  const { daily, xOf } = _chart;
  let best = 0, bestD = Infinity;
  for (let i = 0; i < daily.length; i++) {
    const d = Math.abs(xOf(i) - vx);
    if (d < bestD) { bestD = d; best = i; }
  }
  const day = daily[best];
  const cursor = document.getElementById('chart-cursor');
  if (cursor) { cursor.setAttribute('x1', xOf(best)); cursor.setAttribute('x2', xOf(best)); cursor.style.display = ''; }

  const rows = (day.projects || []).slice(0, 6).map((p) =>
    `<div class="tip-row"><span>${escapeHtml(p.name || p.slug)}</span><b>${p.views}</b></div>`
  ).join('');
  tip.innerHTML = `
    <div class="tip-day">${escapeHtml(day.day)}</div>
    <div class="tip-total">Total: ${day.views} view(s)</div>
    ${rows || '<div class="tip-row muted">—</div>'}`;
  // Position tooltip above the point, clamped within the chart width.
  const px = (xOf(best) / _chart.W) * rect.width;
  tip.style.left = `${Math.max(70, Math.min(rect.width - 70, px))}px`;
  tip.style.top = `${Math.max(0, (e.clientY - rect.top) - 12)}px`;
  tip.classList.remove('hidden');
}

function onChartLeave() {
  $('#chart-tip')?.classList.add('hidden');
  const cursor = document.getElementById('chart-cursor');
  if (cursor) cursor.style.display = 'none';
}

$('#chart').addEventListener('mousemove', onChartMove);
$('#chart').addEventListener('mouseleave', onChartLeave);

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
