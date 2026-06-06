// Project persistence.
//
// Save: opens a dialog with a name input + mode selector
//   * Light          → only LED layout + view state.    Tiny .fsp file.
//   * With assets    → also embeds the 3D model file and every group's
//                      mapled image/video as base64.    Self-contained .fsp.
// Open: file picker. If the .fsp embedded a model, it loads automatically.
//       Otherwise, if the loaded scene's mesh UUIDs don't match the saved
//       LEDs, a small dialog asks the user to pick the original 3D model
//       file before applying the LED layout.
// Autosave: localStorage, used by maybeOfferRestore() (light only).
//
// File extension is .fsp (still JSON internally; "format":"fsp" header).

import { _serializeLed } from './undoStack.js';
import { downloadJSON, readFileAsText, readFileAsDataURL, toast } from './utils.js';
import { t } from './i18n.js';

const AUTOSAVE_KEY = 'fs.stage.autosave.current';

export class SectionsManager {
  constructor(ledManager, viewer, editor, undo, hooks = {}) {
    this.ledManager = ledManager;
    this.viewer = viewer;
    this.editor = editor;
    this.undo = undo;
    this._hooks = hooks; // { getModelFile, loadModelFromFile, loadMapledFromFile, loadMapledFromUrl, getScenes }
    this._autoTimer = null;
    this._dlgRestore = document.getElementById('dlg-restore');
    this._dlgProjects = document.getElementById('dlg-projects');
    this._fileInput = document.getElementById('file-project');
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

  async _saveAsFile(name, mode) {
    const snap = this._capture(name);
    if (mode === 'assets') {
      snap.assets = await this._gatherAssets();
    }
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

  async _publish(name, slug, onProgress) {
    const snap = this._capture(name);
    const { files, manifest } = await this._gatherAssetFiles();
    snap.assets = manifest;

    // 1. Create the save (small JSON) and get presigned R2 upload URLs.
    const assetsMeta = files.map(({ field, file }) => ({
      key: field.slice('asset:'.length),
      size: file.size,
    }));
    const r = await fetch('/api/saves', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ slug, name, fsp: snap, assets: assetsMeta }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const err = new Error(data.error || `HTTP ${r.status}`);
      err.status = r.status;
      throw err;
    }
    const urlByKey = new Map((data.uploads || []).map((u) => [u.key, u.url]));

    // 2. Upload each asset directly to R2 via its presigned URL. Roll back the
    //    save if any upload fails so we never leave a half-published project.
    try {
      let i = 0;
      for (const { field, file } of files) {
        const key = field.slice('asset:'.length);
        const put = urlByKey.get(key);
        if (!put) continue;
        i += 1;
        onProgress?.(this._txt('adv.uploadingN', 'Uploading asset {i}/{n}…')
          .replace('{i}', i).replace('{n}', files.length));
        const pr = await fetch(put, {
          method: 'PUT',
          body: file,
          headers: { 'content-type': file.type || 'application/octet-stream' },
        });
        if (!pr.ok) throw new Error(`Asset upload failed (HTTP ${pr.status})`);
      }
      // 3. All assets in place — enable the save.
      onProgress?.(this._txt('adv.finalizing', 'Finalizing…'));
      await fetch(`/api/saves/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      });
    } catch (uploadErr) {
      // Best-effort rollback of the reserved (still-disabled) save.
      try { await fetch(`/api/saves/${encodeURIComponent(slug)}`, { method: 'DELETE' }); } catch {}
      uploadErr.upload = true;
      throw uploadErr;
    }
  }

  // Turn a publish failure into a human-readable reason.
  _publishError(e) {
    if (e.status === 413) {
      return this._txt('adv.tooLarge',
        'Upload too large — the server rejected it (request size limit). Try a smaller model/media file.');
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

  // Load a server-stored project by slug (called on boot for /<slug> URLs).
  async loadFromServer(slug) {
    const r = await fetch(`/api/saves/${encodeURIComponent(slug)}`);
    if (!r.ok) {
      toast(this._txt('adv.notFound', 'Project not found.'), 'error', 6000);
      return false;
    }
    const { project, name } = await r.json();
    // The restore path fetches asset.data; point it at the served URLs.
    if (project.assets?.model?.url) project.assets.model.data = project.assets.model.url;
    if (project.assets?.media) {
      for (const g of Object.keys(project.assets.media)) {
        const a = project.assets.media[g];
        if (a?.url) a.data = a.url;
      }
    }
    await this._applyWithModel(project, name || slug);
    return true;
  }

  _suggestSlug() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `saved-${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  }

  async _gatherAssets() {
    const out = { model: null, media: {} };

    // Embed the 3D model file if we have a reference to it.
    const modelFile = this._hooks.getModelFile?.();
    if (modelFile) {
      out.model = {
        name: modelFile.name,
        type: modelFile.type || '',
        data: await readFileAsDataURL(modelFile),
      };
    }

    // Embed each scene's per-group mapled file. Keyed by a unique id; the scene
    // index + group name travel inside the value so restore knows where to put
    // it. The same media reused across scenes is embedded once per scene (the
    // File objects differ per scene's element).
    let i = 0;
    for (const [si, , groupName, f] of this._eachSceneMediaFile()) {
      try {
        out.media[`m${i++}`] = {
          scene: si, group: groupName,
          name: f.name, type: f.type || '',
          data: await readFileAsDataURL(f),
        };
      } catch {}
    }
    return out;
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
    try {
      const text = await readFileAsText(file);
      const snap = JSON.parse(text);
      if (!snap?.leds) { toast(t('toast.invalidProject'), 'error'); return; }
      await this._applyWithModel(snap, file.name);
    } catch (e) {
      toast(t('toast.openFailed', { err: e.message }), 'error');
    }
  }

  // Walk through the steps: ensure model is loaded → apply LED snapshot →
  // restore mapled assets → apply view state.
  async _applyWithModel(snap, fileName) {
    this.undo.pushSnapshot('before-load');

    const meshUuids = new Set((snap.leds || []).map(l => l.meshUuid).filter(Boolean));
    const meshNames = new Set((snap.leds || []).map(l => l.name).filter(Boolean));

    // Step 1: model. Three sources, in priority order:
    //   a) embedded `assets.model`
    //   b) currently-loaded model whose meshes cover the saved LEDs
    //   c) prompt the user with a file picker
    const modelOk = this._currentModelCovers(meshUuids, meshNames);

    if (snap.assets?.model && !modelOk) {
      await this._loadEmbeddedModel(snap.assets.model);
    } else if (!modelOk && (meshUuids.size > 0 || meshNames.size > 0)) {
      const picked = await this._promptForModelFile();
      if (picked) await this._hooks.loadModelFromFile?.(picked);
      // Even if the user skips, apply LED data — they become orphans.
    }

    // Step 2: LED layout + view state.
    this._apply(snap);

    // Step 3: rebuild scenes, then per scene restore media (images / videos)
    // and re-attach live streams (stream URL / WHEP) — the latter is what makes
    // a shared link show the feed live on the LEDs.
    await this._restoreScenes(snap);

    this.undo.clear();
    toast(t('toast.openedProject', { name: snap.name || fileName }), 'success', 5000);
  }

  _currentModelCovers(meshUuids, meshNames) {
    if (!meshUuids.size && !meshNames.size) return true;
    const root = this.ledManager._modelRoot;
    if (!root) return false;
    const haveUuids = new Set();
    const haveNames = new Set();
    root.traverse((o) => {
      if (o.isMesh) {
        haveUuids.add(o.uuid);
        if (o.name) haveNames.add(o.name);
      }
    });
    // Three.js regenerates mesh UUIDs on every parse, so a fresh import of the
    // same model file will have all-new UUIDs. ledManager.restore() falls back
    // to mesh name lookup in that case — match the same logic here so we don't
    // unnecessarily prompt the user when their currently-loaded model already
    // works.
    for (const u of meshUuids) if (haveUuids.has(u)) return true;
    for (const n of meshNames) if (haveNames.has(n)) return true;
    return false;
  }

  async _loadEmbeddedModel(modelAsset) {
    const blob = await (await fetch(modelAsset.data)).blob();
    const file = new File([blob], modelAsset.name, { type: modelAsset.type || '' });
    await this._hooks.loadModelFromFile?.(file);
  }

  // Show a small modal asking the user to select the original 3D model.
  // Resolves with the chosen File or null.
  _promptForModelFile() {
    return new Promise((resolve) => {
      const dlg = this._dlgProjects;
      if (!dlg) { resolve(null); return; }
      dlg.innerHTML = `
        <form method="dialog" class="dlg-shell">
          <div class="dlg-header"><span>◆ ${this._txt('open.modelNeeded', 'Source 3D model needed')}</span></div>
          <div class="dlg-body" style="padding:16px 14px; display:flex; flex-direction:column; gap:12px; max-width:440px">
            <p style="margin:0; font-size:13px; line-height:1.5">
              ${this._txt('open.modelNeeded.body', 'This project references a 3D model that isn\'t loaded yet. Select the original .dae / .gltf / .obj / .fbx file to restore the LED layout.')}
            </p>
            <input id="dlg-pick-model" type="file" accept=".gltf,.glb,.obj,.dae,.fbx"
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
      ok.addEventListener('click', () => { dlg.close(); resolve(picked); });
      skip.addEventListener('click', () => { dlg.close(); resolve(null); });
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
  async _restoreScenes(snap) {
    const sm = this._hooks.getScenes?.();
    const entries = this._mediaEntries(snap.assets?.media);
    const sceneSnaps = Array.isArray(snap.scenes) && snap.scenes.length
      ? snap.scenes
      : [{ name: 'Scene 01', groups: snap.view?.groups || {} }];

    if (sm) {
      const active = Math.min(Math.max(0, snap.activeScene ?? 0), sceneSnaps.length - 1);
      sm.setScenes(this._buildScenes(sceneSnaps), active);
      // Restore non-active scenes first, then the active scene LAST: switching
      // away from a scene pauses its videos, so loading the active scene last
      // leaves its media playing.
      const order = sceneSnaps.map((_, i) => i).filter((i) => i !== active).concat(active);
      for (const i of order) {
        sm.go(i, true); // make scene i the editor's active groups
        await this._restoreGroupMedia(entries.filter((e) => e.scene === i));
        await this._restoreGroupStreams(sceneSnaps[i].groups);
      }
    } else {
      // No scene manager: restore everything into the single live group map.
      await this._restoreGroupMedia(entries);
      await this._restoreGroupStreams(sceneSnaps[0].groups);
    }

    if (snap.view?.activeGroup != null) this.editor.setActiveGroup(snap.view.activeGroup);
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
          _streamUrl: g.streamUrl || null, _streamKind: g.streamKind || null,
          mask: null, _maskFile: null, maskInvert: !!g.maskInvert, maskEnabled: g.maskEnabled !== false,
        });
      }
      // Restore the scene's Projection layer config (texture/mask re-imported;
      // frame placement and settings are remembered).
      const sp = s.projection;
      const pl = sp?.place || {};
      const projection = {
        enabled: !!sp?.enabled,
        axis: sp?.axis || 'auto',
        texture: null, _sourceFile: null, _maskFile: null,
        mask: null,
        maskInvert: !!sp?.maskInvert,
        maskEnabled: sp ? sp.maskEnabled !== false : true,
        place: {
          image: null,
          x: pl.x ?? 60, y: pl.y ?? 60, scale: pl.scale ?? 1,
          opacity: pl.opacity ?? 0.85, rotation: pl.rotation || 0,
          flipH: !!pl.flipH, flipV: !!pl.flipV,
        },
        _guide: null, _segments: null, _footprint: null,
      };
      return { name: s.name || 'Scene', groups, projection };
    });
  }

  // Load embedded/served media files into the editor's CURRENT (active) groups.
  async _restoreGroupMedia(entries) {
    for (const e of entries) {
      try {
        const blob = await (await fetch(e.data)).blob();
        const file = new File([blob], e.name || 'media', { type: e.type || '' });
        this.editor.setActiveGroup(e.group);
        await this._hooks.loadMapledFromFile?.(file);
      } catch (err) {
        console.warn(`Could not restore media for group "${e.group}":`, err);
      }
    }
  }

  // Reconnect live streams for the CURRENT (active) scene's groups.
  async _restoreGroupStreams(groupsSnap) {
    for (const [name, g] of Object.entries(groupsSnap || {})) {
      if (!g.streamUrl) continue;
      try {
        this.editor.setActiveGroup(name);
        await this._hooks.loadMapledFromUrl?.(name, g.streamUrl, g.streamKind);
      } catch (e) {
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
        // The 3D model isn't part of the (light) autosave, so ask the user to
        // re-select the original model file. Loading it first lets the restored
        // LEDs re-link to the freshly imported meshes by name. Skip the prompt
        // if a matching model is already loaded.
        const meshUuids = new Set((snap.leds || []).map((l) => l.meshUuid).filter(Boolean));
        const meshNames = new Set((snap.leds || []).map((l) => l.name).filter(Boolean));
        if (!this._currentModelCovers(meshUuids, meshNames)) {
          const picked = await this._promptForModelFile();
          if (picked) {
            try { await this._hooks.loadModelFromFile?.(picked); }
            catch (e) { toast(t('toast.openFailed', { err: e.message }), 'error'); }
          }
        }
        this._apply(snap);
        await this._restoreScenes(snap);
        toast('Session restored. Reload the mapled image/video if needed.', 'success', 5000);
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
        hasMedia: !!g.image,
        // Imported alpha-mask settings (mask bytes re-imported, like the media).
        maskInvert: !!g.maskInvert, maskEnabled: g.maskEnabled !== false, hasMask: !!g.mask,
        // Re-attachable live source (stream URL / WHEP). No bytes to embed — the
        // shared link reconnects the feed live on open.
        streamUrl: g._streamUrl || null,
        streamKind: g._streamKind || null,
      };
    }
    return out;
  }

  // Serialise a scene's single Projection layer. Like other media, the texture
  // and mask bytes aren't embedded in the lean project — only the settings and
  // a "has media" flag are remembered (the user re-imports the files).
  _captureProjection(p) {
    if (!p) return null;
    return {
      enabled: !!p.enabled,
      axis: p.axis || 'auto',
      maskInvert: !!p.maskInvert,
      maskEnabled: p.maskEnabled !== false,
      hasTexture: !!p.texture,
      hasMask: !!p.mask,
      // 2D frame placement so the projection area survives a reload.
      place: p.place ? {
        x: p.place.x, y: p.place.y, scale: p.place.scale,
        opacity: p.place.opacity, rotation: p.place.rotation || 0,
        flipH: !!p.place.flipH, flipV: !!p.place.flipV,
      } : null,
    };
  }

  // Snapshot every scene (name + per-group state + projection). The active
  // scene's groups map IS the editor's, so scenes[i] is always current.
  _captureScenes() {
    const sm = this._hooks.getScenes?.();
    const list = sm?.scenes || [{ name: 'Scene 01', groups: this.editor.getGroupsMap(), projection: this.editor.getProjectionState() }];
    return list.map((s) => ({
      name: s.name,
      groups: this._captureGroupsFrom(s.groups),
      projection: this._captureProjection(s.projection),
    }));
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
        ent._streamUrl = g.streamUrl || null;
        ent._streamKind = g.streamKind || null;
        ent.maskInvert = !!g.maskInvert; ent.maskEnabled = g.maskEnabled !== false;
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
