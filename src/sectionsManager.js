// Project persistence.
//
// Save: opens a dialog with a name input + mode selector
//   * Light          → only LED layout + view state.    Tiny .fsp file.
//   * With assets    → also embeds the 3D model file and every group's
//                      mapled image/video as base64 or raw bytes.    Self-contained .fsp.
// Open: file picker. If the .fsp embedded a model, it loads automatically.
//       Otherwise, if the loaded scene's mesh UUIDs don't match the saved
//       LEDs, a small dialog asks the user to pick the original 3D model
//       file before applying the LED layout.
// Autosave: localStorage, used by maybeOfferRestore() (light only).
//
// File extension is .fsp (JSON or FSPB0001 for large local projects).

import { _serializeLed } from './undoStack.js';
import {pack,unpack,bundleThreshold} from './fspBundle.mjs';
import { downloadJSON, readFileAsText, readFileAsDataURL, toast } from './utils.js';
import { t } from './i18n.js';

// Check the entire upload plan before sending the first file. Preserve the
// original signed URLs and never include them in an error message.
function planUploads(assetsMeta, uploads) {
  const expected = new Set(assetsMeta.map(a => a.key));
  if (!Array.isArray(uploads) || expected.size !== assetsMeta.length ||
      uploads.length !== expected.size) return null;
  const result = new Map();
  for (const item of uploads) {
    const { key, url } = item || {};
    if (!expected.delete(key) || typeof url !== 'string' || !/^https:\/\//i.test(url)) return null;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    } catch { return null; }
    result.set(key, url);
  }
  return result;
}

async function confirmPublish(slug) {
  try {
    const res = await fetch(`/api/saves/${encodeURIComponent(slug)}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    if (res.status !== 200) return false;
    const data = await res.json();
    return data?.ok === true && data.slug === slug;
  } catch { return false; }
}

function restoreIssues() {
  let count = 0, firstScene = -1, firstGroup = null;
  return {
    record(sceneIndex, group) {
      count++;
      if (count === 1) { firstScene = sceneIndex; firstGroup = group ?? null; }
    },
    warn() {
      if (!count) return false;
      const label = String(firstGroup || t('toolbar.activeGroup.ungrouped')).slice(0, 40);
      toast(t('toast.partialRestore', { count, scene: firstScene + 1 }) + ' · ' + label, 'warn', 7000);
      return true;
    }
  };
}

function waitForRetry(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(false); return; }
    let id;
    const onAbort = () => { clearTimeout(id); resolve(false); };
    id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Limit silence, not the duration of a large download. Keep one timer per
// attempt and only move the deadline as chunks arrive.
function watchAsset(parent) {
  const idleMs = 30000;
  const local = new AbortController();
  let deadline = performance.now() + idleMs;
  function check() {
    const left = deadline - performance.now();
    if (left > 0) timer = setTimeout(check, Math.ceil(left));
    else local.abort(new DOMException('Asset download stalled', 'TimeoutError'));
  }
  let timer = setTimeout(check, idleMs);
  const forward = () => local.abort(parent.reason);
  let signal = local.signal;
  if (parent) {
    if (AbortSignal.any) signal = AbortSignal.any([parent, signal]);
    else parent.addEventListener('abort', forward, {once:true});
  }
  return {
    signal,
    progress() { deadline = performance.now() + idleMs; },
    stopTimer() { clearTimeout(timer); },
    stop() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', forward);
    }
  };
}

const AUTOSAVE_KEY = 'fs.stage.autosave.current';

// Minimal attribute escaper for values interpolated into dialog markup.
function escAttr(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

export class SectionsManager {
  constructor(ledManager, viewer, editor, undo, hooks = {}) {
    this.ledManager = ledManager;
    this.viewer = viewer;
    this.editor = editor;
    this.undo = undo;
    this._hooks = hooks; // { getModelFile, loadModelFromFile, loadMapledFromFile, loadMapledFromUrl, capturePlaybackIntent, joinRestored, alignRestored, playRestored, getScenes }
    this._autoTimer = null;
    this._dlgRestore = document.getElementById('dlg-restore');
    this._dlgProjects = document.getElementById('dlg-projects');
    this._dlgShare = document.getElementById('dlg-share');
    this._fileInput = document.getElementById('file-project');
    // When the page is opened via a published /<slug> link, main.js records it
    // here so the Share dialog switches to "change visibility only" mode.
    this._sharedSlug = null;
    if (this._fileInput) {
      this._fileInput.addEventListener('change', (e) => this._handleFile(e.target.files?.[0]));
    }
  }

  // ---- Save ----

  openSaveDialog() {
    const dlg = this._dlgProjects;
    if (!dlg) { this._fallbackSave(); return; }

    const suggest = this._suggestName();
    dlg.innerHTML = `
      <form method="dialog" class="dlg-shell">
        <div class="dlg-header"><span>◆ ${this._txt('save.title', 'Save project')}</span></div>
        <div class="dlg-body" style="padding:16px 14px; display:flex; flex-direction:column; gap:14px">
          <label style="display:flex; flex-direction:column; gap:6px; font-size:12px">
            <span style="color:var(--muted)">${this._txt('save.name', 'Project name')}</span>
            <input id="dlg-save-name" type="text" value="${suggest}" autofocus
                   style="background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px 10px; border-radius:6px; font-size:13px"/>
          </label>
          <fieldset style="border:1px solid var(--border); border-radius:6px; padding:10px 12px">
            <legend style="padding:0 6px; color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.08em">${this._txt('save.mode', 'Save mode')}</legend>
            <label style="display:flex; gap:8px; align-items:flex-start; padding:6px 0; cursor:pointer">
              <input type="radio" name="save-mode" value="light" checked />
              <span>
                <div><b>${this._txt('save.light', 'Light')}</b></div>
                <small style="color:var(--muted)">${this._txt('save.light.desc', 'Only LED layout + view. Smallest file.')}</small>
              </span>
            </label>
            <label style="display:flex; gap:8px; align-items:flex-start; padding:6px 0; cursor:pointer">
              <input type="radio" name="save-mode" value="assets" />
              <span>
                <div><b>${this._txt('save.assets', 'With assets')}</b></div>
                <small style="color:var(--muted)">${this._txt('save.assets.desc', 'Embeds 3D model + every group\'s image/video. Self-contained but larger.')}</small>
              </span>
            </label>
          </fieldset>
        </div>
        <div class="dlg-footer">
          <button id="dlg-save-cancel" type="button" class="btn">${this._txt('cancel', 'Cancel')}</button>
          <button id="dlg-save-ok" type="button" class="btn btn-primary">${this._txt('save', 'Save')}</button>
        </div>
      </form>`;

    const bytes = [...this._eachSceneMediaFile()].reduce((n,row)=>n+row[3].size,this._hooks.getModelFile?.()?.size || 0);
    if (bytes >= bundleThreshold) {
      const note = document.createElement('small');
      note.style.display = 'block';
      note.textContent = document.documentElement.lang === 'en'
        ? 'Large asset bundle · Requires StagePreview DEV R14 or newer to reopen.'
        : 'Gói dữ liệu lớn · Cần StagePreview DEV R14 trở lên để mở lại.';
      dlg.querySelector('input[value="assets"]').parentElement.querySelector('span').append(note);
    }
    const ok = dlg.querySelector('#dlg-save-ok');
    const cancel = dlg.querySelector('#dlg-save-cancel');
    cancel.addEventListener('click', () => dlg.close());
    ok.addEventListener('click', async () => {
      const name = (dlg.querySelector('#dlg-save-name').value || '').trim();
      if (!name) { toast(t('prompt.nameEmpty'), 'warn'); return; }
      const mode = dlg.querySelector('input[name="save-mode"]:checked')?.value || 'light';
      ok.disabled = true;
      try {
        await this._saveAsFile(name, mode);
        dlg.close();
      } catch (e) {
        toast(t('toast.saveFailed', { err: e.message }), 'error');
      } finally {
        ok.disabled = false;
      }
    });
    dlg.showModal();
  }

  _fallbackSave() {
    const name = window.prompt(t('prompt.projectName'), this._suggestName());
    if (!name) return;
    this._saveAsFile(name.trim(), 'light').catch((e) =>
      toast(t('toast.saveFailed', { err: e.message }), 'error')
    );
  }

  async _filePayload(name, mode) {
    const snap = this._capture(name);
    if (mode !== 'assets') return snap;
    const model = this._hooks.getModelFile?.();
    const media = [...this._eachSceneMediaFile()];
    const total = media.reduce((n,row)=>n+row[3].size,model?.size || 0);
    const large = total >= bundleThreshold;
    const asset = async f => ({name:f.name,type:f.type || '',data:large ? f : await readFileAsDataURL(f)});
    const assets = {model:model ? await asset(model) : null,media:{}};
    for (const [i,[scene,,group,file]] of media.entries())
      assets.media['m'+i] = {scene,group,...await asset(file)};
    return large ? pack(snap,assets) : {...snap,assets};
  }

  async _saveAsFile(name, mode) {
    const snap = await this._filePayload(name,mode);
    const safeName = name.replace(/[^\w\d\-_. ]+/g, '_');
    const file = `${safeName}.fsp`;
    downloadJSON(snap, file);
    toast(t('toast.savedProject', { file }), 'success', 5000);
  }

  // ---- Advanced save (persist to server, reachable at /<slug>) ----

  // Gather the model + per-group media as real File objects plus a manifest
  // (no base64). Manifest keys double as R2 sub-keys and form field names.
  async _gatherAssetFiles() {
    const files = [];               // { field, file }
    const manifest = { model: null, media: {} };

    const modelFile = this._hooks.getModelFile?.();
    if (modelFile) {
      const key = `model${this._ext(modelFile.name)}`;
      manifest.model = { name: modelFile.name, type: modelFile.type || '', key };
      files.push({ field: `asset:${key}`, file: modelFile });
    }

    let i = 0;
    for (const [si, , groupName, f] of this._eachSceneMediaFile()) {
      const key = `media-s${si}-${i++}-${this._safe(groupName)}${this._ext(f.name)}`;
      // Keyed by the R2 key; scene index + group name live inside the value so
      // restore knows where each asset belongs. The Worker only adds `.url`.
      manifest.media[key] = { scene: si, group: groupName, name: f.name, type: f.type || '', key };
      files.push({ field: `asset:${key}`, file: f });
    }
    return { files, manifest };
  }

  _ext(name) {
    const m = String(name || '').match(/\.[A-Za-z0-9]+$/);
    return m ? m[0].toLowerCase() : '';
  }

  _safe(s) {
    return String(s || 'x').replace(/[^\w-]+/g, '_').slice(0, 40);
  }

  async openAdvancedSaveDialog() {
    const dlg = this._dlgProjects;
    if (!dlg) return;

    // Skip the credential fields if an admin session is already active.
    let authed = false;
    try {
      const r = await fetch('/api/auth/me');
      authed = r.ok && (await r.json()).authenticated;
    } catch {}

    const suggest = this._suggestName();
    const slugSuggest = this._suggestSlug();
    const credBlock = authed ? '' : `
          <label style="display:flex; flex-direction:column; gap:6px; font-size:12px">
            <span style="color:var(--muted)">${this._txt('adv.user', 'Admin username')}</span>
            <input id="adv-user" type="text" autocomplete="username"
                   style="background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px 10px; border-radius:6px; font-size:13px"/>
          </label>
          <label style="display:flex; flex-direction:column; gap:6px; font-size:12px">
            <span style="color:var(--muted)">${this._txt('adv.pass', 'Admin password')}</span>
            <input id="adv-pass" type="password" autocomplete="current-password"
                   style="background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px 10px; border-radius:6px; font-size:13px"/>
          </label>`;

    dlg.innerHTML = `
      <form method="dialog" class="dlg-shell">
        <div class="dlg-header"><span>◆ ${this._txt('adv.title', 'Publish project')}</span></div>
        <div class="dlg-body" style="padding:16px 14px; display:flex; flex-direction:column; gap:14px; max-width:440px">
          <p style="margin:0; font-size:12px; color:var(--muted); line-height:1.5">
            ${this._txt('adv.desc', 'Saves this project + its assets to shared storage. Anyone with the link can open it.')}
          </p>
          ${credBlock}
          <label style="display:flex; flex-direction:column; gap:6px; font-size:12px">
            <span style="color:var(--muted)">${this._txt('save.name', 'Project name')}</span>
            <input id="adv-name" type="text" value="${suggest}"
                   style="background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px 10px; border-radius:6px; font-size:13px"/>
          </label>
          <label style="display:flex; flex-direction:column; gap:6px; font-size:12px">
            <span style="color:var(--muted)">${this._txt('adv.slug', 'Link (slug)')}</span>
            <div style="display:flex; align-items:center; gap:4px; font-size:13px">
              <span style="color:var(--muted)">/</span>
              <input id="adv-slug" type="text" value="${slugSuggest}"
                     style="flex:1; background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px 10px; border-radius:6px; font-size:13px"/>
            </div>
          </label>
          <div id="adv-status" style="display:none; align-items:center; gap:8px; font-size:12px; line-height:1.4"></div>
        </div>
        <div class="dlg-footer">
          <button id="adv-cancel" type="button" class="btn">${this._txt('cancel', 'Cancel')}</button>
          <button id="adv-ok" type="button" class="btn btn-primary">${this._txt('adv.publish', 'Publish')}</button>
        </div>
      </form>`;

    const ok = dlg.querySelector('#adv-ok');
    const cancel = dlg.querySelector('#adv-cancel');
    const okLabel = this._txt('adv.publish', 'Publish');
    const statusEl = dlg.querySelector('#adv-status');

    const setStatus = (msg, kind) => {
      if (!msg) { statusEl.style.display = 'none'; statusEl.innerHTML = ''; return; }
      const icon = kind === 'loading' ? '<span class="inline-spinner"></span>'
        : kind === 'error' ? '<span style="color:#ec8a8a; font-weight:700">✕</span>'
        : '';
      statusEl.style.display = 'flex';
      statusEl.style.color = kind === 'error' ? '#ec8a8a' : 'var(--muted)';
      statusEl.innerHTML = `${icon}<span>${msg}</span>`;
    };
    const setBusy = (busy) => {
      ok.disabled = busy;
      cancel.disabled = busy;
      ok.innerHTML = busy
        ? `<span class="inline-spinner" style="margin-right:6px"></span>${this._txt('adv.publishing', 'Publishing…')}`
        : okLabel;
    };

    cancel.addEventListener('click', () => dlg.close());
    ok.addEventListener('click', async () => {
      const name = (dlg.querySelector('#adv-name').value || '').trim();
      const slug = (dlg.querySelector('#adv-slug').value || '').trim().toLowerCase();
      if (!name) { toast(t('prompt.nameEmpty'), 'warn'); return; }
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) {
        setStatus(this._txt('adv.badSlug', 'Slug may only contain a-z, 0-9 and hyphens.'), 'error');
        return;
      }
      setBusy(true);
      try {
        if (!authed) {
          setStatus(this._txt('adv.authing', 'Signing in…'), 'loading');
          const user = dlg.querySelector('#adv-user').value;
          const password = dlg.querySelector('#adv-pass').value;
          const lr = await fetch('/api/auth/login', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user, password }),
          });
          if (!lr.ok) {
            const reason = lr.status === 401
              ? this._txt('adv.authFailed', 'Login failed.')
              : `${this._txt('adv.authFailed', 'Login failed.')} (HTTP ${lr.status})`;
            setStatus(reason, 'error');
            setBusy(false);
            return;
          }
        }
        setStatus(this._txt('adv.uploading', 'Uploading project + assets…'), 'loading');
        await this._publish(name, slug, (msg) => setStatus(msg, 'loading'));
        setStatus(this._txt('adv.published', 'Published to /{slug}').replace('{slug}', slug), 'done');
        toast(this._txt('adv.published', 'Published to /{slug}').replace('{slug}', slug), 'success', 6000);
        setTimeout(() => dlg.close(), 700);
      } catch (e) {
        setStatus(this._publishError(e), 'error');
        setBusy(false);
      }
    });
    dlg.showModal();
  }

  // onProgress(message, fraction) — fraction is 0..1 across create → uploads →
  // finalize, used by the Share dialog's progress bar. opts.thumb is an inline
  // viewport snapshot (data URL) stored in meta for the admin thumbnail.
  async _publish(name, slug, onProgress, opts = {}) {
    const snap = this._capture(name);
    const { files, manifest } = await this._gatherAssetFiles();
    snap.assets = manifest;

    // Fail fast on the 700MB-per-project cap before any upload starts. The
    // server enforces this too; this just gives an immediate, friendlier error.
    const MAX_PROJECT_BYTES = 700 * 1024 * 1024;
    const totalBytes = files.reduce((sum, { file }) => sum + (file.size || 0), 0);
    if (totalBytes > MAX_PROJECT_BYTES) {
      const err = new Error('too-large');
      err.tooBig = true;
      err.maxLabel = '700 MB';
      throw err;
    }

    const steps = files.length + 2; // create + N uploads + finalize
    let done = 0;
    const step = (msg) => onProgress?.(msg, Math.min(1, done / steps));

    // 1. Create the save (small JSON) and get presigned R2 upload URLs.
    const assetsMeta = files.map(({ field, file }) => ({
      key: field.slice('asset:'.length),
      size: file.size,
    }));
    const reqBody = { slug, name, fsp: snap, assets: assetsMeta };
    if (opts.thumb) reqBody.thumb = opts.thumb;
    const r = await fetch('/api/saves', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqBody),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data?.error || `HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    if (r.status !== 201 || data?.ok !== true || data.slug !== slug) {
      throw new Error(this._txt('adv.noReservation', 'Could not confirm project creation.'));
    }

    // 2. Only roll back a confirmed reservation before activation starts.
    try {
      const urlByKey = planUploads(assetsMeta, data.uploads);
      if (!urlByKey) throw new Error(this._txt('adv.badUploads', 'Invalid asset upload list.'));
      done = 1; step(this._txt('adv.uploading', 'Uploading project + assets…'));
      let i = 0;
      for (const { field, file } of files) {
        const key = field.slice('asset:'.length);
        const put = urlByKey.get(key);
        i += 1;
        step(this._txt('adv.uploadingN', 'Uploading asset {i}/{n}…')
          .replace('{i}', i).replace('{n}', files.length));
        const pr = await fetch(put, {
          method: 'PUT',
          body: file,
          headers: { 'content-type': file.type || 'application/octet-stream' },
        });
        if (!pr.ok) throw new Error(`Asset upload failed (HTTP ${pr.status})`);
        done += 1;
      }
    } catch (uploadErr) {
      // Best-effort rollback of the reserved (still-disabled) save.
      try { await fetch(`/api/saves/${encodeURIComponent(slug)}`, { method: 'DELETE' }); } catch {}
      uploadErr.upload = true;
      throw uploadErr;
    }

    // 3. A missing reply can mean the server already enabled the save.
    // Never delete it or announce success without a matching acknowledgement.
    const finalizing = this._txt('adv.finalizing', 'Finalizing…');
    step(finalizing);
    if (!await confirmPublish(slug)) {
      throw new Error(this._txt('adv.unconfirmed',
        'Could not confirm publication. Check the link before retrying.'));
    }
    done = steps; step(finalizing);
  }

  // Turn a publish failure into a human-readable reason.
  _publishError(e) {
    // Per-project size cap (client pre-check or server 413).
    if (e.tooBig || e.status === 413) {
      const max = e.maxLabel || '700 MB';
      return this._txt('adv.tooBig', 'Project is too large (max {max}). Reduce the model/media size.')
        .replace('{max}', max);
    }
    // Per-day total upload cap (server 429).
    if (e.status === 429) {
      return this._txt('adv.dailyFull', 'The daily upload limit has been reached (max {max}/day). Try again tomorrow or delete some projects.')
        .replace('{max}', '2 GB');
    }
    // An asset PUT that fails with no HTTP status is almost always the R2
    // bucket missing a CORS rule for this site, or the network dropping.
    if (e.upload && e instanceof TypeError) {
      return this._txt('adv.cors',
        'Direct upload to storage was blocked — the R2 bucket needs a CORS rule allowing PUT from this site (see README).');
    }
    if (e.upload || e.network) {
      return this._txt('adv.uploadFailed',
        'Asset upload failed. Check your connection and try again.') +
        (e.message ? ` (${e.message})` : '');
    }
    const base = this._txt('adv.failed', 'Publish failed');
    return e.message ? `${base}: ${e.message}` : base;
  }

  // ---- Share (Save + sharable link) ----

  // Recorded by main.js on boot when the page is a published /<slug> link.
  setSharedContext(ctx) { this._sharedSlug = ctx?.slug || null; }
  isShared() { return !!this._sharedSlug; }

  _shareSlugify(name) {
    return String(name || '')
      .toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g, '') // strip diacritics
      .replace(/đ/g, 'd')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 63) || 'project';
  }

  // Full public URL for a slug at the chosen visibility. Editable links carry
  // ?edit=1; view-only links are bare.
  _shareLink(slug, editable) {
    return `${location.origin}/${slug}${editable ? '?edit=1' : ''}`;
  }

  // Ask the server whether a slug / name is already taken. Returns null if the
  // probe isn't available (e.g. not signed in) so the UI degrades gracefully.
  async _checkAvailability(slug, name, ignore) {
    try {
      const qs = new URLSearchParams();
      if (slug) qs.set('slug', slug);
      if (name) qs.set('name', name);
      if (ignore) qs.set('ignore', ignore);
      const r = await fetch(`/api/saves/check?${qs.toString()}`);
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  }

  async openShareDialog() {
    const dlg = this._dlgShare;
    if (!dlg) { this.openAdvancedSaveDialog(); return; }

    if (dlg.open) return;
    // Escape can dismiss the modal during an upload. Reuse its progress
    // instead of allowing another submission of the same project.
    if (this._sharing) { dlg.showModal(); return; }
    const opening = this._shareOpening = {};

    const shared = this.isShared();
    const lockedSlug = this._sharedSlug;

    // Publishing requires a sign-in. Skip the credential fields if a session is
    // already active (admin or the share user).
    let authed = false;
    try {
      const r = await fetch('/api/auth/me');
      authed = r.ok && (await r.json()).authenticated;
    } catch {}

    if (this._shareOpening !== opening) return;
    const thumb = (() => { try { return this.viewer.captureThumbnail?.(); } catch { return null; } })();
    const suggestName = shared ? '' : this._suggestName();
    const suggestSlug = shared ? lockedSlug : this._shareSlugify(suggestName);

    const credBlock = (!authed && !shared) ? `
          <div class="share-cred-wrap">
            <div class="share-cred">
              <label class="share-field">
                <span>${this._txt('adv.user', 'Username')}</span>
                <input id="share-user" type="text" autocomplete="username" />
              </label>
              <label class="share-field">
                <span>${this._txt('adv.pass', 'Password')}</span>
                <input id="share-pass" type="password" autocomplete="current-password" />
              </label>
            </div>
            <small class="share-cred-hint">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.55a11 11 0 0 1 14.08 0"/><path d="M1.42 9a16 16 0 0 1 21.16 0"/><path d="M8.53 16.11a6 6 0 0 1 6.95 0"/><line x1="12" y1="20" x2="12.01" y2="20"/></svg>
              <span>${this._txt('share.credHint', 'Hint: the Wi-Fi name and password at Felic Studio.')}</span>
            </small>
          </div>` : '';

    const disAttr = shared ? 'disabled' : '';
    dlg.innerHTML = `
      <form method="dialog" class="dlg-shell share-shell">
        <div class="dlg-header"><span>◆ ${this._txt('share.title', 'Share project')}</span></div>
        <div class="dlg-body share-body">
          ${shared ? `<p class="share-note">${this._txt('share.sharedNote', 'You are viewing a shared link. Only the access option can be changed here.')}</p>` : ''}
          ${credBlock}
          <div class="share-grid">
            <div class="share-left ${shared ? 'is-disabled' : ''}">
              <label class="share-field">
                <span>${this._txt('save.name', 'Project name')}</span>
                <input id="share-name" type="text" value="${escAttr(suggestName)}" ${disAttr} />
                <small class="share-hint" id="share-name-hint"></small>
              </label>
              <label class="share-field">
                <span>${this._txt('adv.slug', 'Link (slug)')}</span>
                <div class="share-slug-row"><span class="share-slug-pre">/</span>
                  <input id="share-slug" type="text" value="${escAttr(suggestSlug)}" ${disAttr} /></div>
                <small class="share-hint" id="share-slug-hint"></small>
              </label>
            </div>
            <div class="share-thumb-wrap">
              <span class="share-field-label">${this._txt('share.preview', 'Preview')}</span>
              ${thumb ? `<img class="share-thumb" src="${thumb}" alt="viewport snapshot" />`
                      : `<div class="share-thumb share-thumb-empty">${this._txt('share.noThumb', 'No 3D view')}</div>`}
            </div>
          </div>
          <fieldset class="share-access">
            <legend>${this._txt('share.permissions', 'Permissions')}</legend>
            <label class="share-radio"><input type="radio" name="share-access" value="view" checked />
              <span><b>${this._txt('share.view', 'View only')}</b></span></label>
            <label class="share-radio"><input type="radio" name="share-access" value="edit" />
              <span><b>${this._txt('share.edit', 'Editable')}</b></span></label>
          </fieldset>
          <div class="share-link-preview">
            <span class="share-field-label">${this._txt('share.link', 'Sharable link')}</span>
            <code id="share-link-text" style="user-select:text"></code>
          </div>
          <div class="share-error hidden" id="share-error" role="alert"></div>
          <div class="share-progress hidden" id="share-progress">
            <div class="share-progress-row">
              <span class="inline-spinner"></span>
              <span id="share-progress-msg">${this._txt('adv.uploading', 'Uploading…')}</span>
            </div>
            <div class="share-bar"><div class="share-bar-fill" id="share-bar-fill"></div></div>
          </div>
          <div class="share-done hidden" id="share-done">
            <span class="share-done-check">✓</span>
            <span>${this._txt('share.copied', 'Upload complete — sharable link copied to clipboard.')}</span>
          </div>
        </div>
        <div class="dlg-footer">
          <button id="share-cancel" type="button" class="btn">${this._txt('cancel', 'Cancel')}</button>
          <button id="share-copy" type="button" class="btn btn-primary">${this._txt('share.copy', 'Create sharable link')}</button>
        </div>
      </form>`;

    const nameEl = dlg.querySelector('#share-name');
    const slugEl = dlg.querySelector('#share-slug');
    const nameHint = dlg.querySelector('#share-name-hint');
    const slugHint = dlg.querySelector('#share-slug-hint');
    const linkText = dlg.querySelector('#share-link-text');
    const copyBtn = dlg.querySelector('#share-copy');
    const cancelBtn = dlg.querySelector('#share-cancel');
    const progress = dlg.querySelector('#share-progress');
    const progressMsg = dlg.querySelector('#share-progress-msg');
    const barFill = dlg.querySelector('#share-bar-fill');
    const doneEl = dlg.querySelector('#share-done');
    const errorEl = dlg.querySelector('#share-error');

    // Show errors INSIDE the dialog (toasts render behind the modal's top
    // layer, so they'd be hidden by the Share UI).
    const showError = (msg) => {
      if (!errorEl) return;
      errorEl.textContent = msg || '';
      errorEl.classList.toggle('hidden', !msg);
    };
    const clearError = () => showError('');

    const editable = () => dlg.querySelector('input[name="share-access"]:checked')?.value === 'edit';
    const currentSlug = () => (shared ? lockedSlug : (slugEl.value || '').trim().toLowerCase());
    const refreshLink = () => { linkText.textContent = this._shareLink(currentSlug() || 'slug', editable()); };

    // Keep the slug auto-filled from the name until the user edits the slug.
    let slugEdited = false;
    if (!shared) {
      slugEl.addEventListener('input', () => { slugEdited = true; validate(); });
      nameEl.addEventListener('input', () => {
        if (!slugEdited) slugEl.value = this._shareSlugify(nameEl.value);
        validate();
      });
    }
    dlg.querySelectorAll('input[name="share-access"]').forEach((r) =>
      r.addEventListener('change', refreshLink));

    // Debounced uniqueness check for name + slug.
    let checkTimer = 0;
    let revision = 0;
    let publishedSlug = shared ? lockedSlug : null;
    const current = () => dlg.open && dlg.querySelector('#share-copy') === copyBtn;
    const copyLabel = this._txt('share.copyLink', 'Copy link');
    if (shared) copyBtn.textContent = copyLabel;
    let lastValid = { name: true, slug: true };
    const validate = () => {
      refreshLink();
      if (shared) { copyBtn.disabled = false; return; }
      const slug = currentSlug();
      const slugOk = /^[a-z0-9][a-z0-9-]{0,62}$/.test(slug);
      slugHint.textContent = slugOk ? '' : this._txt('adv.badSlug', 'Slug may only contain a-z, 0-9 and hyphens.');
      slugHint.className = 'share-hint' + (slugOk ? '' : ' is-bad');
      const nameOk = !!(nameEl.value || '').trim();
      lastValid = { name: nameOk, slug: slugOk };
      copyBtn.disabled = !(nameOk && slugOk);
      clearTimeout(checkTimer);
      const request = ++revision;
      const name = nameEl.value.trim();
      checkTimer = setTimeout(async () => {
        if (revision !== request || !current()) return;
        const res = await this._checkAvailability(slug, name, '');
        if (!res || revision !== request || !current()) return;
        if (res.nameTaken) {
          nameHint.textContent = this._txt('share.nameTaken', 'That name is already taken.');
          nameHint.className = 'share-hint is-bad';
          lastValid.name = false;
        } else {
          nameHint.textContent = ''; nameHint.className = 'share-hint';
          lastValid.name = !!(nameEl.value || '').trim();
        }
        if (res.slugTaken) {
          slugHint.textContent = this._txt('share.slugTaken', 'That link is already taken.');
          slugHint.className = 'share-hint is-bad';
          lastValid.slug = false;
        }
        copyBtn.disabled = !(lastValid.name && lastValid.slug);
      }, 350);
    };
    validate();

    cancelBtn.addEventListener('click', () => dlg.close());

    // Once published, a retry must only copy the selected link.
    const copyLink = async () => {
      const link = this._shareLink(publishedSlug, editable());
      linkText.textContent = link;
      progress.classList.add('hidden');
      const copied = await this._copyToClipboard(link, dlg);
      if (!current()) return;
      if (!copied) {
        copyBtn.disabled = cancelBtn.disabled = false;
        copyBtn.textContent = copyLabel;
        cancelBtn.textContent = this._txt('share.close', 'Close');
        dlg.querySelectorAll('input[name="share-access"]').forEach(el => { el.disabled = false; });
        showError(this._txt('share.manual', 'Link ready. Copy it manually or try again.'));
        try {
          const range = document.createRange();
          range.selectNodeContents(linkText);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        } catch {} // The visible link can still be selected by hand.
        return;
      }
      doneEl.classList.remove('hidden');
      toast(this._txt('share.copied', 'Link copied to clipboard.'), 'success', 4000);
      setTimeout(() => {
        if (!current()) return;
        if (shared) dlg.close();
        else location.href = this._shareLink(publishedSlug, true);
      }, 1200);
    };

    copyBtn.addEventListener('click', async () => {
      if (!current() || this._sharing || copyBtn.disabled) return;
      if (!publishedSlug && !(lastValid.name && lastValid.slug)) return;
      ++revision;
      clearTimeout(checkTimer);
      clearError();
      copyBtn.disabled = cancelBtn.disabled = true;
      dlg.querySelectorAll('input').forEach(el => { el.disabled = true; });
      this._sharing = true;
      try {
        if (!publishedSlug) await publish();
        if (publishedSlug && current()) await copyLink();
      } finally {
        this._sharing = false;
      }
    });

    const publish = async () => {
      const name = (nameEl.value || '').trim();
      const slug = currentSlug();
      progress.classList.remove('hidden');
      const setProg = (msg, frac) => {
        if (msg) progressMsg.textContent = msg;
        if (typeof frac === 'number') barFill.style.width = `${Math.floor(frac * 100)}%`;
      };

      const unlock = () => {
        progress.classList.add('hidden');
        copyBtn.disabled = false; cancelBtn.disabled = false;
        dlg.querySelectorAll('input').forEach((el) => { el.disabled = false; });
      };

      try {
        // Sign in first when there's no active session (the share login).
        if (!authed) {
          setProg(this._txt('adv.authing', 'Signing in…'), 0.02);
          const user = dlg.querySelector('#share-user')?.value;
          const password = dlg.querySelector('#share-pass')?.value;
          const lr = await fetch('/api/auth/login', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ user, password }),
          });
          if (!lr.ok) {
            unlock();
            showError(this._txt('adv.authFailed', 'Login failed. Check the username and password.'));
            return;
          }
          authed = true;
        }

        if (!current()) { unlock(); return; }
        await this._publish(name, slug, setProg, { thumb });
        publishedSlug = slug;
        setProg(this._txt('adv.finalizing', 'Finalizing…'), 1);
      } catch (e) {
        unlock();
        showError(this._publishError(e));
      }
    };

    dlg.showModal();
  }

  async _copyToClipboard(text, dialog) {
    // A modal makes nodes outside it inert. Keep the temporary selection
    // inside the dialog and clean it up even if the browser refuses copy.
    const prev = document.activeElement;
    let ta;
    try {
      ta = document.createElement('textarea');
      ta.value = text;
      ta.readOnly = true;
      ta.style.cssText = 'position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
      (dialog || document.body).appendChild(ta);
      ta.focus({ preventScroll: true });
      ta.select();
      try { ta.setSelectionRange(0, text.length); } catch {}
      if (document.execCommand('copy')) return true;
    } catch {
      // Try the asynchronous API when legacy copy is unavailable.
    } finally {
      ta?.remove();
      try { prev?.focus({ preventScroll: true }); } catch {}
    }
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    return false;
  }

  // Claim the open before any file reads, network requests or model parsing.
  beginOpen() {
    const previous = this._openAbort;
    const next = this._openAbort = new AbortController();
    previous?.abort();
    return next.signal;
  }

  // Load a server-stored project by slug (called on boot for /<slug> URLs).
  async loadFromServer(slug) {
    const signal = this.beginOpen();
    let manifest;
    try {
      const r = await fetch(`/api/saves/${encodeURIComponent(slug)}`, {signal});
      if (signal.aborted) return false;
      if (!r.ok) {
        toast(this._txt('adv.notFound', 'Project not found.'), 'error', 6000);
        return false;
      }
      manifest = await r.json();
    } catch (e) {
      if (!signal.aborted) toast(t('toast.openFailed', {err:e.message}), 'error');
      return false;
    }
    if (signal.aborted) return false;
    const { project, name } = manifest;
    // The restore path fetches asset.data; point it at the served URLs.
    if (project.assets?.model?.url) project.assets.model.data = project.assets.model.url;
    if (project.assets?.media) {
      for (const g of Object.keys(project.assets.media)) {
        const a = project.assets.media[g];
        if (a?.url) a.data = a.url;
      }
    }
    return this._applyWithModel(project, name || slug, signal);
  }

  _suggestSlug() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `saved-${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  // Yield [sceneIndex, scene, groupName, sourceFile] for every group across all
  // scenes that has an embeddable local file. Falls back to the live editor map
  // if no SceneManager is wired.
  *_eachSceneMediaFile() {
    const sm = this._hooks.getScenes?.();
    const list = sm?.scenes || [{ groups: this.editor.getGroupsMap() }];
    for (let si = 0; si < list.length; si++) {
      for (const [groupName, g] of list[si].groups) {
        if (g._sourceFile) yield [si, list[si], groupName, g._sourceFile];
      }
    }
  }

  // ---- Open ----

  openOpenDialog() {
    if (!this._fileInput) return;
    this._fileInput.value = '';
    this._fileInput.click();
  }

  async _handleFile(file) {
    if (!file) return;
    const signal = this.beginOpen();
    try {
      let snap = await unpack(file);
      if (signal.aborted) return;
      if (!snap) {
        const text = await readFileAsText(file);
        if (signal.aborted) return;
        snap = JSON.parse(text);
      }
      if (!snap?.leds) { toast(t('toast.invalidProject'), 'error'); return; }
      await this._applyWithModel(snap, file.name, signal);
    } catch (e) {
      if (!signal.aborted) toast(t('toast.openFailed', { err: e.message }), 'error');
    }
  }

  // Walk through the steps: ensure model is loaded → apply LED snapshot →
  // restore mapled assets → apply view state.
  async _applyWithModel(snap, fileName, signal = this.beginOpen()) {
    if (signal.aborted) return false;
    this.undo.pushSnapshot('before-load');

    // Step 1: model. Three sources, in priority order:
    //   a) embedded `assets.model`
    //   b) currently-loaded model whose meshes cover the saved LEDs
    //   c) prompt the user with a file picker
    const modelOk = !snap.assets?.model && this._currentModelCovers(snap.leds);

    if (snap.assets?.model) {
      try {
        await this._loadEmbeddedModel(snap.assets.model, signal);
      } catch (e) {
        if (signal.aborted) return false;
        console.error('[restore] model load failed:', e);
        toast(t('toast.openFailed', { err: e.message || 'model asset unavailable' }), 'error', 8000);
        return false;
      }
    } else if (!modelOk && snap.leds.length) {
      const picked = await this._promptForModelFile(signal);
      if (signal.aborted || picked === undefined) return false;
      if (picked) await this._hooks.loadModelFromFile?.(picked, signal);
      // Even if the user skips, apply LED data — they become orphans.
    }

    // Step 2: LED layout + view state.
    if (signal.aborted) return false;
    this._apply(snap);

    // Step 3: rebuild scenes, then per scene restore media (images / videos)
    // and re-attach live streams (stream URL / WHEP) — the latter is what makes
    // a shared link show the feed live on the LEDs.
    const issues = restoreIssues();
    if (!(await this._restoreScenes(snap, issues.record, signal)) || signal.aborted) return false;

    this.undo.clear();
    if (!issues.warn()) toast(t('toast.openedProject', { name: snap.name || fileName }), 'success', 5000);
    return true;
  }

  _currentModelCovers(leds) {
    return this.ledManager.resolveSavedMeshes(leds).size === leds.length;
  }

  async _loadEmbeddedModel(modelAsset, signal) {
    const res = await this._fetchAssetWithRetry(modelAsset.data, undefined, signal);
    if (signal?.aborted) return;
    if (!res) throw new Error(`could not fetch model asset (${modelAsset.name || 'model'})`);
    const blob = await res.blob();
    if (signal?.aborted) return;
    const file = new File([blob], modelAsset.name, { type: modelAsset.type || '' });
    await this._hooks.loadModelFromFile?.(file, signal);
  }

  // Fetch a served asset (data URL or /api/saves/<slug>/asset/<key>) with a few
  // retries. Right after a publish, the very next page load can momentarily get
  // a 404 for a just-uploaded asset (read-after-write lag on the object store),
  // which previously left the viewport empty. Backing off and retrying makes the
  // reload reliable. Returns a blob reader, or null after the last failure.
  async _fetchAssetWithRetry(url, attempts = 5, signal) {
    if (signal?.aborted) return null;
    if (url instanceof Blob) return {blob:async()=>url};
    const embedded = typeof url === 'string' && url.startsWith('data:');
    const limit = embedded ? 1 : attempts;
    let delay = 400;
    let stalls = 0;
    for (let i = 0; i < limit; i++) {
      if (signal?.aborted) return null;
      const watch = embedded ? null : watchAsset(signal);
      try {
        const r = await fetch(url, embedded ? { signal } : { cache: 'no-store', signal: watch.signal });
        if (signal?.aborted) return null;
        if (watch?.signal.aborted) throw watch.signal.reason;
        if (r.ok) {
          if (embedded) return r;
          // Headers can arrive before a connection drops. Read the body
          // within the same retry budget and reuse the completed Blob.
          watch.progress();
          let source = r;
          if (r.body?.pipeThrough && typeof TransformStream === 'function') {
            const body = r.body.pipeThrough(new TransformStream({
              transform(chunk, controller) {
                if (chunk.byteLength) watch.progress();
                controller.enqueue(chunk);
              }
            }));
            source = new Response(body, { headers: r.headers });
          } else {
            // Without progress events, only time out the wait for headers.
            watch.stopTimer();
          }
          const blob = await source.blob();
          if (signal?.aborted) return null;
          if (watch.signal.aborted) throw watch.signal.reason;
          return { blob: async () => blob };
        }
        r.body?.cancel().catch(() => {});
        // 404 / 5xx right after publish → not readable yet; back off and retry.
        if (r.status !== 404 && r.status < 500) return null;
      } catch {
        if (signal?.aborted) return null;
        // Allow one recovery from inactivity before moving to the next group.
        if (watch?.signal.aborted && ++stalls >= 2) return null;
      } finally {
        watch?.stop();
      }
      if (i < limit - 1 && !(await waitForRetry(delay, signal))) return null;
      delay = Math.min(delay * 2, 3000);
    }
    return null;
  }

  // Show a small modal asking the user to select the original 3D model.
  // A deliberate Skip returns null. Escape or a superseding open cancels.
  _promptForModelFile(signal) {
    return new Promise((resolve) => {
      const dlg = this._dlgProjects;
      if (!dlg) { resolve(null); return; }
      dlg.innerHTML = `
        <form method="dialog" class="dlg-shell">
          <div class="dlg-header"><span>◆ ${this._txt('open.modelNeeded', 'Source 3D model needed')}</span></div>
          <div class="dlg-body" style="padding:16px 14px; display:flex; flex-direction:column; gap:12px; max-width:440px">
            <p style="margin:0; font-size:13px; line-height:1.5">
              ${this._txt('open.modelNeeded.body', 'This project references a 3D model that isn\'t loaded yet. Select the original 3D model file to restore the LED layout.')}
            </p>
            <input id="dlg-pick-model" type="file" accept=".gltf,.glb,.obj,.dae,.fbx,.skp"
                   style="background:var(--bg-input); border:1px solid var(--border); color:var(--fg); padding:8px; border-radius:6px"/>
          </div>
          <div class="dlg-footer">
            <button id="dlg-pick-skip" type="button" class="btn">${this._txt('open.skip', 'Skip')}</button>
            <button id="dlg-pick-ok"   type="button" class="btn btn-primary" disabled>${this._txt('open.useModel', 'Use this file')}</button>
          </div>
        </form>`;
      const fileInput = dlg.querySelector('#dlg-pick-model');
      const ok = dlg.querySelector('#dlg-pick-ok');
      const skip = dlg.querySelector('#dlg-pick-skip');
      let picked = null;
      fileInput.addEventListener('change', () => {
        picked = fileInput.files?.[0] || null;
        ok.disabled = !picked;
      });
      const cancel = () => finish(undefined);
      const finish = file => {
        signal?.removeEventListener('abort', cancel);
        dlg.removeEventListener('cancel', cancel);
        dlg.close();
        resolve(file);
      };
      signal?.addEventListener('abort', cancel, {once:true});
      dlg.addEventListener('cancel', cancel);
      ok.addEventListener('click', () => finish(picked));
      skip.addEventListener('click', () => finish(null));
      dlg.showModal();
    });
  }

  // Normalize the assets.media map into a flat list. New projects carry the
  // scene index + group name inside each value; legacy ones keyed by group name
  // (scene 0) are upgraded here so both formats restore the same way.
  _mediaEntries(media) {
    const out = [];
    if (!media) return out;
    for (const [key, v] of Object.entries(media)) {
      if (!v || !v.data) continue;
      out.push({ scene: v.scene ?? 0, group: v.group ?? key, name: v.name, type: v.type, data: v.data });
    }
    return out;
  }

  // Rebuild every scene, then per scene restore its media + live streams. Works
  // for single-scene and legacy projects too (they collapse to one scene).
  async _restoreScenes(snap, report, signal) {
    if (signal?.aborted) return false;
    const playbackUnchanged = this._hooks.capturePlaybackIntent?.();
    const sm = this._hooks.getScenes?.();
    const entries = this._mediaEntries(snap.assets?.media);
    const sceneSnaps = Array.isArray(snap.scenes) && snap.scenes.length
      ? snap.scenes
      : [{ name: 'Scene 01', groups: snap.view?.groups || {} }];

    // A scene change while waiting for a file must also stop the outer
    // traversal, or it could switch the editor back to an obsolete project.
    const active = sm ? Math.min(Math.max(0, snap.activeScene ?? 0), sceneSnaps.length - 1) : 0;
    const restored = new Set();
    let current;
    const restoreCurrent = async (media, groups, sceneIndex = 0) => {
      const failed = group => report?.(sceneIndex, group);
      if (signal?.aborted) return false;
      const ownsScene = this.editor.captureMapledContext();
      current = () => !signal?.aborted && ownsScene();
      // A user can press Play while later groups are still loading. Join each
      // new video immediately, before waiting for the next file or stream.
      const remember = video => {
        if (!video || sceneIndex !== active || !current()) return;
        restored.add(video);
        if (restored.size > 1 && playbackUnchanged && !playbackUnchanged()) {
          this._hooks.joinRestored?.(video, restored);
        }
      };
      // Reserve streams before the first file fetch. A manual replacement
      // while a different group loads must take priority over this snapshot.
      const pending = new Map();
      const cancel = () => { if (ownsScene()) this.editor.cancelMapledImports(); };
      signal?.addEventListener('abort', cancel, {once:true});
      try {
        for (const [name, group] of Object.entries(groups || {})) {
          if (group.streamUrl) pending.set(name, this.editor.beginMapledImport(name));
        }
        const files = media.filter(entry => !pending.has(entry.group));
        if (!(await this._restoreGroupMedia(files, current, failed, remember)) || !current()) return false;
        await this._restoreGroupStreams(groups, current, pending, failed, remember);
        return current();
      } finally {
        signal?.removeEventListener('abort', cancel);
        for (const request of pending.values()) request.finish();
      }
    };

    if (sm) {
      sm.setScenes(this._buildScenes(sceneSnaps), active);
      // Load the selected scene last so only its videos reach playRestored.
      const order = sceneSnaps.map((_, i) => i).filter((i) => i !== active).concat(active);
      for (const i of order) {
        sm.go(i, true); // make scene i the editor's active groups
        if (!(await restoreCurrent(entries.filter(e => e.scene === i), sceneSnaps[i].groups, i)) || !current()) return false;
      }
    } else {
      // No scene manager: restore everything into the single live group map.
      if (!(await restoreCurrent(entries, sceneSnaps[0].groups)) || !current()) return false;
    }

    if (snap.view?.activeGroup != null) this.editor.setActiveGroup(snap.view.activeGroup);
    if (!current()) return false;
    if (restored.size) {
      if (playbackUnchanged && !playbackUnchanged()) this._hooks.alignRestored?.(restored);
      else this._hooks.playRestored?.(restored);
    }
    return true;
  }

  // Build scene objects (name + group-state Map, media filled in later) from the
  // saved snapshot, ready to hand to SceneManager.setScenes().
  _buildScenes(sceneSnaps) {
    return sceneSnaps.map((s) => {
      const groups = new Map();
      for (const [name, g] of Object.entries(s.groups || {})) {
        groups.set(name, {
          image: null,
          x: g.x ?? 60, y: g.y ?? 60, scale: g.scale ?? 1,
          opacity: g.opacity ?? 0.6,
          overlayHidden: !!g.overlayHidden,
          flipH: !!g.flipH, flipV: !!g.flipV, rotation: g.rotation || 0,
          audioOn: !!g.audioOn, useModelUVW: !!g.useModelUVW,
          _streamUrl: g.streamUrl || null, _streamKind: g.streamKind || null,
        });
      }
      return { name: s.name || 'Scene', groups };
    });
  }

  // Load embedded/served media files into the editor's CURRENT (active) groups.
  async _restoreGroupMedia(entries, current = this.editor.captureMapledContext(), failed, remember) {
    if (!current()) return false;
    // Reserve queued groups before the first fetch. Duplicate keys are
    // already superseded by the editor's most recent request for each key.
    const reservations = entries.map(e => {
      // A newer source should abort only its own request, including res.blob().
      const controller = new AbortController();
      const request = this.editor.beginMapledImport(e.group, () => controller.abort());
      return { request, signal: controller.signal };
    });
    try {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const { request, signal } = reservations[i];
        if (!current()) return false;
        if (!request.current()) continue;
        try {
          const res = await this._fetchAssetWithRetry(e.data, undefined, signal);
          if (!current()) return false;
          if (!request.current()) continue;
          if (!res) throw new Error('media asset unavailable');
          const blob = await res.blob();
          if (!current()) return false;
          if (!request.current()) continue;
          this.editor.setActiveGroup(e.group);
          if (!current()) return false;
          if (!request.current() || this.editor.activeGroup !== e.group) continue;
          // Hand off to the file importer, which owns its own decode cancellation.
          request.finish();
          const video = await this._hooks.loadMapledFromFile?.(
            new File([blob], e.name || 'media', { type: e.type || '' })
          );
          remember?.(video);
        } catch (err) {
          if (current() && !signal.aborted) {
            failed?.(e.group);
            console.warn(`Could not restore media for group "${e.group}":`, err);
          }
        }
      }
      return current();
    } finally {
      reservations.forEach(({ request }) => request.finish());
    }
  }

  // Reconnect live streams for the CURRENT (active) scene's groups.
  async _restoreGroupStreams(groupsSnap, current, pending, failed, remember) {
    for (const [name, request] of pending) {
      if (!current()) return;
      if (!request.current()) continue;
      const g = groupsSnap[name];
      try {
        this.editor.setActiveGroup(name);
        if (!current()) return;
        if (!request.current() || this.editor.activeGroup !== name) continue;
        const video = await this._hooks.loadMapledFromUrl?.(name, g.streamUrl, g.streamKind);
        remember?.(video);
      } catch (e) {
        if (!current()) return;
        failed?.(name);
        console.warn(`Could not reconnect stream for group "${name}":`, e);
      }
    }
  }

  // ---- Auto-save ----

  startAutoSave() {
    this.ledManager.on('change', () => this._scheduleAutoSave());
  }

  _scheduleAutoSave() {
    if (this.undo.isApplying) return;
    clearTimeout(this._autoTimer);
    this._autoTimer = setTimeout(() => {
      if (!this.ledManager.list().length) return;
      try {
        // Light-only: assets would blow past the 5MB localStorage budget.
        localStorage.setItem(AUTOSAVE_KEY, JSON.stringify(this._capture('__autosave__')));
      } catch {}
    }, 500);
  }

  maybeOfferRestore() {
    const raw = localStorage.getItem(AUTOSAVE_KEY);
    if (!raw) return;
    try {
      const snap = JSON.parse(raw);
      if (!snap.leds?.length) return;
      const dlg = this._dlgRestore;
      if (!dlg) return;
      const date = snap.savedAt ? new Date(snap.savedAt).toLocaleString() : '';
      dlg.innerHTML = `
        <div class="dlg-shell">
          <div class="dlg-header"><span>◆ Restore previous session?</span></div>
          <div class="dlg-body" style="padding:16px 12px">
            <p>Your last session had <b>${snap.leds.length}</b> LED panels and was auto-saved.</p>
            <p style="color:var(--muted);font-size:12px">${date}</p>
          </div>
          <div class="dlg-footer">
            <button id="restore-yes" class="btn btn-primary">Restore</button>
            <button id="restore-no" class="btn">Skip</button>
          </div>
        </div>`;
      dlg.showModal();
      dlg.querySelector('#restore-yes').addEventListener('click', async () => {
        dlg.close();
        const signal = this.beginOpen();
        // The 3D model isn't part of the (light) autosave, so ask the user to
        // re-select the original model file. Loading it first lets the restored
        // LEDs re-link to the freshly imported meshes by name. Skip the prompt
        // if a matching model is already loaded.
        if (!this._currentModelCovers(snap.leds)) {
          const picked = await this._promptForModelFile(signal);
          if (signal.aborted || picked === undefined) return;
          if (picked) {
            try { await this._hooks.loadModelFromFile(picked, signal); }
            catch (e) { if (!signal.aborted) toast(t('toast.openFailed', { err: e.message }), 'error'); return; }
          }
        }
        if (signal.aborted) return;
        this._apply(snap);
        const issues = restoreIssues();
        if (!(await this._restoreScenes(snap, issues.record, signal)) || signal.aborted) return;
        const partial = issues.warn();
        const missing = this.ledManager.list().filter(led => !led._mesh).length;
        if (missing) toast(`Could not reconnect ${missing} LED(s). Reopen with the original model.`, 'warn', 7000);
        else if (!partial) toast('Session restored. Reload the mapled image/video if needed.', 'success', 5000);
      });
      dlg.querySelector('#restore-no').addEventListener('click', () => dlg.close());
    } catch {}
  }

  // ---- Internal ----

  _capture(name) {
    const m = this.editor.mapled;
    return {
      format: 'fsp',
      version: 1,
      name,
      savedAt: new Date().toISOString(),
      ledCount: this.ledManager.list().length,
      pixelPitch: this.ledManager.pixelPitch,
      objectBreaks: [...this.ledManager.objectBreaks.keys()],
      selection: [...this.ledManager.selection],
      leds: this.ledManager.list().map(_serializeLed),
      view: {
        scale: this.editor.viewScale,
        tx: this.editor.viewTx,
        ty: this.editor.viewTy,
        mapledPos: { ...m },
        opacity: this.editor.mapledOpacity,
        activeGroup: this.editor.activeGroup,
        // 3D camera: FOV + position + orbit target (reproduces the exact view).
        camera: this.viewer.getCameraState?.(),
        // Per-group mapled position/scale survives even when assets aren't
        // embedded — re-loading the same media will land in the right place.
        // Current scene only; kept so older builds still open the project.
        groups: this._captureGroups(),
      },
      // Every scene's per-group state (the active scene is mirrored in
      // view.groups above for backward compatibility).
      scenes: this._captureScenes(),
      activeScene: this._hooks.getScenes?.()?.current ?? 0,
    };
  }

  _captureGroups() { return this._captureGroupsFrom(this.editor.getGroupsMap()); }

  _captureGroupsFrom(map) {
    const out = {};
    for (const [name, g] of map) {
      out[name] = {
        x: g.x, y: g.y, scale: g.scale,
        opacity: g.opacity,
        overlayHidden: !!g.overlayHidden,
        flipH: !!g.flipH, flipV: !!g.flipV, rotation: g.rotation || 0,
        audioOn: !!g.audioOn, useModelUVW: !!g.useModelUVW,
        hasMedia: !!g.image,
        // Re-attachable live source (stream URL / WHEP). No bytes to embed — the
        // shared link reconnects the feed live on open.
        streamUrl: g._streamUrl || null,
        streamKind: g._streamKind || null,
      };
    }
    return out;
  }

  // Snapshot every scene (name + per-group state). The active scene's groups
  // map IS the editor's, so scenes[i].groups is always current.
  _captureScenes() {
    const sm = this._hooks.getScenes?.();
    const list = sm?.scenes || [{ name: 'Scene 01', groups: this.editor.getGroupsMap() }];
    return list.map((s) => ({ name: s.name, groups: this._captureGroupsFrom(s.groups) }));
  }

  _apply(snap) {
    if (!snap?.leds) return;
    this.ledManager.pixelPitch = snap.pixelPitch ?? 3.9;
    this.ledManager.restore(snap, this.ledManager._modelRoot);
    if (snap.view) {
      this.editor.viewScale = snap.view.scale ?? 1;
      this.editor.viewTx = snap.view.tx ?? 0;
      this.editor.viewTy = snap.view.ty ?? 0;
      // Replay the active scene's per-group placements (media + full scene list
      // are restored afterwards by _restoreScenes).
      const groups = snap.view.groups || {};
      for (const [name, g] of Object.entries(groups)) {
        const ent = this.editor._ensureGroup(name);
        ent.x = g.x ?? ent.x;
        ent.y = g.y ?? ent.y;
        ent.scale = g.scale ?? ent.scale;
        ent.opacity = g.opacity ?? ent.opacity;
        ent.overlayHidden = !!g.overlayHidden;
        ent.flipH = !!g.flipH; ent.flipV = !!g.flipV; ent.rotation = g.rotation || 0;
        ent.audioOn = !!g.audioOn; ent.useModelUVW = !!g.useModelUVW;
        ent._streamUrl = g.streamUrl || null;
        ent._streamKind = g.streamKind || null;
      }
      if (snap.view.mapledPos) this.editor.mapled = snap.view.mapledPos;
      if (snap.view.opacity != null) this.editor.mapledOpacity = snap.view.opacity;
      if (snap.view.activeGroup != null) this.editor.setActiveGroup(snap.view.activeGroup);
      // Restore the 3D camera last so it isn't overridden by model auto-framing.
      if (snap.view.camera) this.viewer.setCameraState?.(snap.view.camera);
    }
    this.editor.render();
  }

  _suggestName() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `Stage_${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  // Tiny i18n shim: try the key, fall back to the literal if missing.
  _txt(key, fallback) {
    const v = t(`projects.${key}`);
    return (v && v !== `projects.${key}`) ? v : fallback;
  }
}
