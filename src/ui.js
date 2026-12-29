// UI bindings: object tree, LED list, properties panel, stats.

import { $, fmt } from './utils.js';
import { i18n, t } from './i18n.js';

export class UI {
  constructor(ledManager, viewer3d, editor2d) {
    this.ledManager = ledManager;
    this.viewer = viewer3d;
    this.editor = editor2d;

    /** @type {Array<{node, name:string, depth:number, isGroup:boolean}>} */
    this._objectIndex = [];
    this._meshRows = new Map();
    this._page=0;
    this._search = '';
    /** Last LED clicked in the LED list — anchor for Shift+click range selection. */
    this._lastClickedLedId = null;
    /** Group names whose children are collapsed in the LED list. */
    this._collapsedGroups = new Set();

    /** When true, the next object-tree render scrolls the active row into view. */
    this._scrollPending = false;

    ledManager.on('change', () => {
      this.renderObjectTree();
      this.renderLedList();
      this.renderProps();
      this.renderStats();
    });
    ledManager.on('selection', () => {
      this._scrollPending = true;
      this.renderObjectTree();
      this.renderLedList();
      this.renderProps();
    });

    // Reflect the 3D-view highlight set in the object tree (and scroll to it).
    viewer3d.addEventListener?.('highlight-changed', () => {
      if(this._paged && ![...this._meshRows.keys()].some(m=>this.viewer.isHighlighted(m))){
        if(this._objectIndex.some(x=>!x.isGroup&&this.viewer.isHighlighted(x.node))){
          this._jumpHighlight=true;
          this.renderObjectTree();
          this._jumpHighlight=false;
        }
      }
      for (const [mesh, row] of this._meshRows) {
        row.classList.toggle('is-highlight', this.viewer.isHighlighted(mesh));
      }
      const list = $('#object-tree');
      const target = list.querySelector('.tree-item.selected') || list.querySelector('.tree-item.is-highlight');
      target?.scrollIntoView({ block: 'nearest' });
    });

    // Keep the per-group mapled buttons (loaded state + scene badge) current.
    // mapled-changed also fires on every drag/scale tween; the LED list only
    // reflects media *presence* and the active scene, so skip the costly full
    // DOM rebuild unless that signature actually changed.
    editor2d.addEventListener?.('mapled-changed', () => {
      const sig = this._mapledButtonsSignature();
      if (sig === this._lastMapledSig) return;
      this._lastMapledSig = sig;
      this.renderLedList();
    });

    // Re-render dynamic content on language change.
    i18n.addEventListener('change', () => {
      this.renderObjectTree();
      this.renderLedList();
      this.renderProps();
      this.renderStats();
    });

    $('#search-obj').addEventListener('input', (e) => {
      this._page=0;
      this._search = e.target.value.toLowerCase();
      this.renderObjectTree();
    });
  }

  setModel(root) {
    this._page=0;
    this._treeRoot = root;
    this._objectIndex = [];
    if (root) {
      const addNode = (node, depth) => {
        if (node.userData.partsExposed) {
          node.children.forEach(c => addNode(c, depth));
          return;
        }
        if (node === root) {
          node.children.forEach((c) => addNode(c, 0));
          return;
        }
        if (!_hasMesh(node)) return;
        const name = node.name || (node.isMesh ? '(mesh)' : '(group)');
        this._objectIndex.push({ node, name, depth, isGroup: !node.isMesh });
        if (!node.isMesh) {
          node.children.forEach((c) => addNode(c, depth + 1));
        }
      };
      addNode(root, 0);
    }
    this.renderObjectTree();
    this.renderLedList();
    this.renderStats();
  }

  // ============ Object tree ============
  renderObjectTree() {
    const list = $('#object-tree');
    const empty = $('#empty-tree');
    const count = $('#obj-count');
    this._meshRows.clear();
    list.innerHTML = '';

    const filtered = this._objectIndex.filter((o) =>
      !this._search || o.name.toLowerCase().includes(this._search)
    );
    count.textContent = filtered.length;
    empty.classList.toggle('hidden', this._objectIndex.length > 0);

    // Accumulate subtree counts once, including children hidden by search or grouping.
    const groupStats = new Map();
    const summarize = node => {
      const led = node.isMesh && this.ledManager.findByMesh(node.uuid);
      let total = node.isMesh ? 1 : 0, marked = led ? 1 : 0;
      let selected = !!led && this.ledManager.isSelected(led.id);
      for (const child of node.children) {
        const stats = summarize(child);
        total += stats.total;
        marked += stats.marked;
        selected ||= stats.selected;
      }
      const stats = { total, marked, selected };
      if (!node.isMesh) groupStats.set(node, stats);
      return stats;
    };
    if (this._treeRoot) summarize(this._treeRoot);

    // Bound row creation on large imports. Search and selection still span the model.
    const pageSize=200;
    this._paged=filtered.length>pageSize;
    if(!this._pager){
      const nav=document.createElement('nav');
      nav.style.cssText='align-items:center;justify-content:space-between;padding:4px 8px;flex:none;font-size:12px';
      nav.innerHTML='<button class="btn btn-sm btn-navy">‹</button><span></span><button class="btn btn-sm btn-navy">›</button>';
      const [prev,next]=nav.querySelectorAll('button');
      const jump=step=>{this._page+=step;this.renderObjectTree();list.scrollTop=0};
      prev.onclick=()=>jump(-1);next.onclick=()=>jump(1);
      list.before(nav);
      this._pager={nav,prev,next,label:nav.querySelector('span')};
    }
    const {nav,prev,next,label}=this._pager;
    nav.style.display=this._paged?'flex':'none';
    const vi=document.documentElement.lang!=='en';
    prev.setAttribute('aria-label',vi?'Trang trước':'Previous page');
    next.setAttribute('aria-label',vi?'Trang sau':'Next page');
    if(this._paged&&(this._scrollPending||this._jumpHighlight)){
      const match=filtered.findIndex(({node,isGroup})=>{
        if(isGroup)return false;
        if(this._jumpHighlight)return this.viewer.isHighlighted(node);
        const led=this.ledManager.findByMesh(node.uuid);
        return led&&this.ledManager.isSelected(led.id);
      });
      if(match>=0)this._page=Math.floor(match/pageSize);
    }
    this._page=Math.max(0,Math.min(this._page,Math.ceil(filtered.length/pageSize)-1));
    const offset=this._page*pageSize;
    const page=filtered.slice(offset,offset+pageSize);
    label.textContent=(offset+1)+'–'+(offset+page.length)+' / '+filtered.length;
    prev.disabled=this._page===0;
    next.disabled=offset+page.length>=filtered.length;
    page.forEach((item) => {
      const { node, name, depth, isGroup } = item;

      let ledStatus = 'none';
      if (isGroup) {
        const { total, marked } = groupStats.get(node);
        if (marked && marked === total) ledStatus = 'full';
        else if (marked) ledStatus = 'partial';
      } else {
        if (this.ledManager.has(node.uuid)) ledStatus = 'full';
      }

      const highlighted = !isGroup && this.viewer?.isHighlighted?.(node);
      // Row is "selected" if it maps to a selected LED (group → any child selected).
      let selectedRow = false;
      if (isGroup) selectedRow = groupStats.get(node).selected;
      else { const l = this.ledManager.findByMesh(node.uuid); selectedRow = !!l && this.ledManager.isSelected(l.id); }

      const li = document.createElement('li');
      li.className = 'tree-item'
        + (ledStatus === 'full' ? ' is-led' : '')
        + (ledStatus === 'partial' ? ' is-partial' : '')
        + (isGroup ? ' is-group' : '')
        + (selectedRow ? ' selected' : '')
        + (highlighted ? ' is-highlight' : '')
        + (node.visible === false ? ' is-objhidden' : '');
      if (!isGroup) this._meshRows.set(node, li);
      li.style.paddingLeft = `${8 + depth * 16}px`;

      const iconHtml = ledStatus === 'full'
        ? '<span class="led-marker"></span>'
        : ledStatus === 'partial'
          ? '<span class="led-marker partial"></span>'
          : `<span class="obj-icon">${isGroup ? '▸' : '□'}</span>`;

      const toggleLabel = ledStatus === 'full' ? '★ LED'
        : ledStatus === 'partial' ? '◑ LED' : '+ LED';

      const visible = node.visible !== false;
      li.innerHTML = `
        ${iconHtml}
        <span class="obj-name" title="${escHtml(name)}">${escHtml(name)}</span>
        <button class="obj-vis ${visible ? '' : 'is-hidden'}" title="${escAttr(t(visible ? 'obj.hide.title' : 'obj.show.title'))}">${_eyeIcon(visible)}</button>
        <button class="break-object obj-vis" type="button" aria-label="${escAttr(t('obj.break'))}" title="${escAttr(t('obj.break'))}" ${!isGroup && ledStatus === 'full' ? 'disabled' : ''}><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 14V9L3 4m0 4V4h4M8 9l5-5m-4 0h4v4"/></svg></button>
        <button class="toggle-led" title="${ledStatus === 'full' ? t('led.remove.title') : 'Mark as LED'}">${toggleLabel}</button>
      `;

      li.addEventListener('click', (e) => {
        if (e.target.closest('.toggle-led') || e.target.closest('.obj-vis')) return;
        const additive = e.ctrlKey || e.metaKey || e.shiftKey;
        if (isGroup) {
          const groupLeds = _collectGroupLeds(node, this.ledManager);
          if (groupLeds.length) {
            if (!additive) this.ledManager.selection.clear();
            groupLeds.forEach((l) => this.ledManager.selection.add(l.id));
            this.ledManager._emit('selection');
          } else {
            // No LEDs here yet → highlight the whole subtree (convert with +LEDs).
            this.viewer.highlightNode?.(node, additive);
          }
          this.viewer.fitToObject(node, 2.0);
        } else {
          const led = this.ledManager.findByMesh(node.uuid);
          if (led) {
            if (additive) this.ledManager.toggleSelection(led.id);
            else this.ledManager.select(led.id, false);
            this.viewer.focusOnLed(led);
          } else {
            // Not an LED → highlight only (use +LEDs to mark as LED).
            this.viewer.toggleHighlight?.(node, additive);
          }
        }
      });

      li.querySelector('.break-object').addEventListener('click', e => {
        e.stopPropagation();
        this.viewer.clearHighlight();
        if (!this.ledManager.breakIntoParts(node, () => window.__app?.undo?.pushSnapshot('break-object'))) {
          window.__toast?.(t('obj.noParts'), 'info');
        }
      });

      li.querySelector('.obj-vis:not(.break-object)').addEventListener('click', (e) => {
        e.stopPropagation();
        this._toggleNodeVisible(node);
      });

      li.querySelector('.toggle-led').addEventListener('click', (e) => {
        e.stopPropagation();
        if (isGroup) this.ledManager.toggleGroup(node);
        else this.ledManager.toggleByMesh(node);
      });

      list.appendChild(li);
    });

    // Jump the tree to the newly selected / highlighted row.
    if (this._scrollPending) {
      this._scrollPending = false;
      const target = list.querySelector('.tree-item.selected') || list.querySelector('.tree-item.is-highlight');
      target?.scrollIntoView({ block: 'nearest' });
    }
  }

  // Show/hide an object in both the 3D view (node.visible) and the 2D editor
  // (led.hidden for any LEDs in the subtree).
  _toggleNodeVisible(node) {
    const next = node.visible === false; // becoming visible
    this.viewer?.setObjectVisible?.(node, next);
    let touched = false;
    node.traverse((o) => {
      if (o.isMesh) {
        const led = this.ledManager.findByMesh(o.uuid);
        if (led) { led.hidden = !next; touched = true; }
      }
    });
    if (touched) this.ledManager._emit('change');
    this.renderObjectTree();
  }

  // ============ LED list ============
  // Cheap fingerprint of everything the mapled buttons in the LED list depend
  // on: the active scene number and which groups currently have media loaded.
  // Used to avoid rebuilding the whole list on every mapled drag/scale tween.
  _mapledButtonsSignature() {
    let s = `s${window.__app?.scenes?.current ?? 0}|`;
    const map = this.editor?.getGroupsMap?.();
    if (map) for (const [name, g] of map) if (g.image) s += name + ';';
    return s;
  }

  renderLedList() {
    const list = $('#led-list');
    const empty = $('#empty-led');
    const count = $('#led-count');
    list.innerHTML = '';

    const leds = this.ledManager.list();
    count.textContent = leds.length;
    empty.classList.toggle('hidden', leds.length > 0);

    // "Group selected" button is enabled only when at least one LED is selected.
    const groupBtn = $('#btn-group-selected');
    if (groupBtn) groupBtn.disabled = this.ledManager.selection.size === 0;

    // Bucket LEDs by group; preserve insertion order within each bucket.
    /** @type {Map<string, Array>} */
    const buckets = new Map();
    for (const led of leds) {
      const key = led.group || '';
      if (!buckets.has(key)) buckets.set(key, []);
      buckets.get(key).push(led);
    }

    // Render order: real groups (sorted), then "Ungrouped" at the end.
    const groupNames = [...buckets.keys()]
      .filter(g => g !== '')
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    if (buckets.has('')) groupNames.push('');

    // Flat list of visible LED ids in render order — used for Shift+click range selection.
    const visibleOrder = [];

    for (const groupName of groupNames) {
      const groupLeds = buckets.get(groupName);
      const collapsed = this._collapsedGroups.has(groupName);
      const isReal = groupName !== '';
      const allLocked = isReal && this.ledManager.groupAllLocked(groupName);
      const overlayHidden = isReal && this.editor?.getGroupOverlayHidden?.(groupName);

      const header = document.createElement('li');
      header.className = 'led-group-header' + (collapsed ? ' collapsed' : '');
      // Mapled import is available for every bucket (including "Ungrouped") so
      // there is always a visible opener for the file picker. Lock / overlay /
      // ungroup are real-group only. When media is loaded in the current scene
      // the button is highlighted and shows a badge with the scene number.
      const hasMedia = !!this.editor?.getGroupsMap?.().get(groupName)?.image;
      const audioOn = !!this.editor?.getGroupAudio?.(groupName);
      const sceneNo = (window.__app?.scenes?.current ?? 0) + 1;
      const mapledBtn = `
        <button class="grp-btn grp-mapled ${hasMedia ? 'is-loaded' : ''}" title="${escAttr(t('group.mapled.title'))}">
          ${_mapledIcon()}${hasMedia ? `<span class="grp-badge">${sceneNo}</span>` : ''}
        </button>`;
      // Per-group audio toggle (default off → muted). Several groups can have
      // audio on at once.
      const audioBtn = `
        <button class="grp-btn grp-audio ${audioOn ? 'is-on' : ''}" title="${escAttr(t(audioOn ? 'group.audio.off.title' : 'group.audio.on.title'))}">
          ${_audioIcon(audioOn)}
        </button>`;
      const toggles = isReal ? `
        <button class="grp-btn grp-lock ${allLocked ? 'is-locked' : ''}" title="${escAttr(t(allLocked ? 'group.unlock.title' : 'group.lock.title'))}">
          ${_lockIcon(allLocked)}
        </button>
        ${mapledBtn}
        ${audioBtn}
        <button class="grp-btn grp-overlay ${overlayHidden ? 'is-hidden' : ''}" title="${escAttr(t(overlayHidden ? 'group.overlay.show.title' : 'group.overlay.hide.title'))}">
          ${_eyeIcon(!overlayHidden)}
        </button>
        <button class="grp-btn grp-ungroup" title="${escAttr(t('group.ungroup.title'))}">
          ${_ungroupIcon()}
        </button>` : `${mapledBtn}${audioBtn}`;

      header.innerHTML = `
        <span class="led-group-caret">▾</span>
        <span class="led-group-name">${escHtml(groupName || t('toolbar.activeGroup.ungrouped'))}</span>
        <span class="led-group-count">${groupLeds.length}</span>
        ${toggles}
      `;
      header.addEventListener('click', (e) => {
        // Clicks on toggle buttons are handled below; ignore them here.
        if (e.target.closest('.grp-btn')) return;
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          if (e.shiftKey && !(e.ctrlKey || e.metaKey)) this.ledManager.selection.clear();
          for (const led of groupLeds) {
            if (!led.locked) this.ledManager.selection.add(led.id);
          }
          this.ledManager._emit('selection');
          return;
        }
        if (this._collapsedGroups.has(groupName)) this._collapsedGroups.delete(groupName);
        else this._collapsedGroups.add(groupName);
        this.renderLedList();
      });

      // Mapled import button is present on every header (incl. "Ungrouped").
      const mapBtn = header.querySelector('.grp-mapled');
      mapBtn?.addEventListener('click', (e) => {
        e.stopPropagation();
        window.__app?.openMapledMenu?.(groupName, mapBtn);
      });

      const audioBtnEl = header.querySelector('.grp-audio');
      audioBtnEl?.addEventListener('click', (e) => {
        e.stopPropagation();
        this.editor?.setGroupAudio?.(groupName, !audioOn);
        const { toast } = window.__app?.utils || {};
        if (toast) toast(t(audioOn ? 'toast.audioOff' : 'toast.audioOn', { g: groupName || t('toolbar.activeGroup.ungrouped') }), 'info', 1500);
        this.renderLedList();
      });

      if (isReal) {
        const lockBtn = header.querySelector('.grp-lock');
        lockBtn?.addEventListener('click', (e) => {
          e.stopPropagation();
          window.__app?.undo?.pushSnapshot('group-lock');
          this.ledManager.setGroupLocked(groupName, !allLocked);
        });

        const eyeBtn = header.querySelector('.grp-overlay');
        eyeBtn?.addEventListener('click', (e) => {
          e.stopPropagation();
          this.editor?.setGroupOverlayHidden?.(groupName, !overlayHidden);
          this.renderLedList();
        });

        const ugBtn = header.querySelector('.grp-ungroup');
        ugBtn?.addEventListener('click', (e) => {
          e.stopPropagation();
          if (!window.confirm(t('group.ungroup.confirm', { g: groupName }))) return;
          window.__app?.undo?.pushSnapshot('ungroup');
          this.ledManager.ungroupGroup(groupName);
          this.editor?.forgetGroup?.(groupName);
          const { toast } = window.__app?.utils || {};
          if (toast) toast(t('toast.ungrouped', { g: groupName }), 'info', 1800);
        });
      }
      list.appendChild(header);

      if (collapsed) continue;

      const childWrap = document.createElement('li');
      childWrap.className = 'led-group-children';
      const childUl = document.createElement('ul');
      childUl.style.cssText = 'list-style:none;margin:0;padding:0;';
      childWrap.appendChild(childUl);

      for (const led of groupLeds) {
        visibleOrder.push(led.id);
        const li = this._buildLedItem(led, visibleOrder);
        childUl.appendChild(li);
      }
      list.appendChild(childWrap);
    }
  }

  // Build a single LED row. `visibleOrder` is the running list of LED ids in
  // render order (used to compute Shift+click ranges).
  _buildLedItem(led, visibleOrder) {
    const isSelected = this.ledManager.isSelected(led.id);
    const li = document.createElement('li');
    li.className = 'led-item'
      + (isSelected ? ' selected' : '')
      + (led.locked ? ' locked' : '');

    li.innerHTML = `
      <span class="led-color" style="background:${led.color}"></span>
      <div style="flex:1;min-width:0">
        <div class="led-name" title="${escHtml(led.name)}">${escHtml(led.name)}</div>
        <div class="led-info">${led.realW}×${led.realH}mm · ${led.pixelW}×${led.pixelH}px</div>
      </div>
      <button class="led-lock ${led.locked ? 'is-locked' : ''}" title="${escAttr(t('led.lock.title'))}" aria-label="${escAttr(t('led.lock.title'))}">
        ${_lockIcon(led.locked)}
      </button>
      <button class="led-remove" title="${escAttr(t('led.remove.title'))}">✕</button>
    `;

    li.addEventListener('click', (e) => {
      if (e.target.closest('.led-remove') || e.target.closest('.led-lock')) return;
      if (led.locked) return;

      if (e.shiftKey && this._lastClickedLedId) {
        // Range-select between the last-clicked LED and this one.
        const a = visibleOrder.indexOf(this._lastClickedLedId);
        const b = visibleOrder.indexOf(led.id);
        if (a >= 0 && b >= 0) {
          const [lo, hi] = a < b ? [a, b] : [b, a];
          if (!(e.ctrlKey || e.metaKey)) this.ledManager.selection.clear();
          for (let i = lo; i <= hi; i++) {
            const id = visibleOrder[i];
            const l = this.ledManager.get(id);
            if (l && !l.locked) this.ledManager.selection.add(id);
          }
          this.ledManager._emit('selection');
          return;
        }
      }

      if (e.ctrlKey || e.metaKey) this.ledManager.toggleSelection(led.id);
      else this.ledManager.select(led.id, false);
      this._lastClickedLedId = led.id;
      this.viewer.focusOnLed(led);
    });

    li.querySelector('.led-lock').addEventListener('click', (e) => {
      e.stopPropagation();
      window.__app?.undo?.pushSnapshot('lock-toggle');
      this.ledManager.setLocked(led.id, !led.locked);
      const { toast } = window.__app?.utils || {};
      if (toast) toast(led.locked ? t('toast.unlocked') : t('toast.locked'), 'info', 1500);
    });

    li.querySelector('.led-remove').addEventListener('click', (e) => {
      e.stopPropagation();
      if (led.locked) return;
      this.ledManager.remove(led.id);
    });

    return li;
  }

  // ============ Properties panel ============
  renderProps() {
    const body = $('#props-body');
    const nameBadge = $('#props-name');
    const sel = [...this.ledManager.selection];
    if (sel.length !== 1) {
      nameBadge.textContent = sel.length ? `${sel.length} ${t('props.multi')}` : '—';
      body.innerHTML = `
        <div class="empty-state">
          <div>${sel.length ? `${sel.length} ${t('props.multi')}` : t('props.empty')}</div>
          <small>${sel.length ? t('props.multi.sub') : t('props.empty.sub')}</small>
        </div>
      `;
      return;
    }
    const led = this.ledManager.get(sel[0]);
    if (!led) return;
    nameBadge.textContent = led.name;

    const groups = this.ledManager.listGroups().filter(Boolean);
    const groupOptions = ['', ...groups].map(g =>
      `<option value="${escAttr(g)}" ${(led.group || '') === g ? 'selected' : ''}>${escHtml(g || t('toolbar.activeGroup.ungrouped'))}</option>`
    ).join('');

    body.innerHTML = `
      <div class="prop-group">
        <div class="prop-group-title">${escHtml(t('props.identity'))}</div>
        <div class="prop-row">
          <label>${escHtml(t('props.name'))}</label><input id="p-name" type="text" value="${escAttr(led.name)}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.color'))}</label><input id="p-color" type="color" class="prop-color" value="${hslToHexStr(led.color)}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.group'))}</label>
          <select id="p-group">${groupOptions}</select>
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.locked'))}</label>
          <input id="p-locked" type="checkbox" ${led.locked ? 'checked' : ''} />
        </div>
      </div>
      <div class="prop-group">
        <div class="prop-group-title">${escHtml(t('props.size'))}</div>
        <div class="prop-row">
          <label>${escHtml(t('props.width'))}</label><input id="p-realw" type="number" min="1" value="${led.realW}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.height'))}</label><input id="p-realh" type="number" min="1" value="${led.realH}" />
        </div>
      </div>
      <div class="prop-group">
        <div class="prop-group-title">${escHtml(t('props.pixels'))}</div>
        <div class="prop-row">
          <label>${escHtml(t('props.pitch'))}</label><input id="p-pitch" type="number" min="0.1" step="0.1" value="${led.pixelPitch}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.pixW'))}</label><input id="p-pixw" type="number" min="1" value="${led.pixelW}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.pixH'))}</label><input id="p-pixh" type="number" min="1" value="${led.pixelH}" />
        </div>
      </div>
      <div class="prop-group">
        <div class="prop-group-title">${escHtml(t('props.pos2d'))}</div>
        <div class="prop-row">
          <label>X</label><input id="p-x" type="number" value="${fmt(led.map2d.x, 1)}" />
        </div>
        <div class="prop-row">
          <label>Y</label><input id="p-y" type="number" value="${fmt(led.map2d.y, 1)}" />
        </div>
        <div class="prop-row">
          <label>W</label><input id="p-w" type="number" value="${fmt(led.map2d.w, 1)}" />
        </div>
        <div class="prop-row">
          <label>H</label><input id="p-h" type="number" value="${fmt(led.map2d.h, 1)}" />
        </div>
        <div class="prop-row">
          <label>${escHtml(t('props.rotate'))}</label><input id="p-rot" type="number" step="1" value="${fmt((led.map2d.rotation || 0) * 180 / Math.PI, 1)}" />
        </div>
      </div>
      <div class="prop-group">
        <div class="prop-group-title">${escHtml(t('props.pos3d'))}</div>
        <div class="prop-row"><label>${escHtml(t('props.cx'))}</label><input type="number" disabled value="${fmt(led.world.cx, 2)}" /></div>
        <div class="prop-row"><label>${escHtml(t('props.cy'))}</label><input type="number" disabled value="${fmt(led.world.cy, 2)}" /></div>
        <div class="prop-row"><label>${escHtml(t('props.cz'))}</label><input type="number" disabled value="${fmt(led.world.cz, 2)}" /></div>
      </div>
    `;

    const onNum = (id, key) => $(id).addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      if (!isNaN(v)) this.ledManager.update(led.id, { [key]: v });
    });
    const onMap2d = (id, key, map = (v) => v) => $(id).addEventListener('input', (e) => {
      const v = parseFloat(e.target.value);
      if (!isNaN(v)) this.ledManager.updateMap2d(led.id, { [key]: map(v) });
    });

    const nameInput = $('#p-name');
    // Commit on blur (or Enter) so typing does not rebuild the scene and UI.
    nameInput.addEventListener('change', () => {
      if (nameInput.value !== led.name) this.ledManager.rename(led.id, nameInput.value);
    });
    nameInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      nameInput.blur();
    });
    $('#p-color').addEventListener('input', (e) => this.ledManager.update(led.id, { color: e.target.value }));
    $('#p-group').addEventListener('change', (e) => {
      window.__app?.undo?.pushSnapshot('group-change');
      this.ledManager.update(led.id, { group: e.target.value });
    });
    $('#p-locked').addEventListener('change', (e) => {
      window.__app?.undo?.pushSnapshot('lock-toggle');
      this.ledManager.setLocked(led.id, e.target.checked);
    });
    onNum('#p-realw', 'realW');
    onNum('#p-realh', 'realH');
    onNum('#p-pitch', 'pixelPitch');
    onNum('#p-pixw', 'pixelW');
    onNum('#p-pixh', 'pixelH');
    onMap2d('#p-x', 'x');
    onMap2d('#p-y', 'y');
    onMap2d('#p-w', 'w');
    onMap2d('#p-h', 'h');
    onMap2d('#p-rot', 'rotation', (deg) => deg * Math.PI / 180);
  }

  // ============ Stats ============
  renderStats() {
    const totals = this.ledManager.computeTotals();
    $('#stat-total').textContent = totals.count;
    $('#stat-pix-w').textContent = totals.pixelWidthSum.toLocaleString();
    $('#stat-pix-h').textContent = totals.pixelHeightMax.toLocaleString();
    $('#stat-area').textContent = totals.areaM2.toFixed(2);
  }
}

// ============ Helpers ============
function _hasMesh(node) {
  if (node.isMesh) return true;
  return node.children?.some(_hasMesh) ?? false;
}

function _collectGroupLeds(groupNode, ledManager) {
  const out = [];
  groupNode.traverse((o) => {
    if (o.isMesh) {
      const led = ledManager.findByMesh(o.uuid);
      if (led) out.push(led);
    }
  });
  return out;
}

function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}
function escAttr(s) { return escHtml(s); }

function hslToHexStr(hsl) {
  const m = /hsl\((\d+),\s*(\d+)%?,\s*(\d+)%?\)/.exec(hsl);
  if (!m) return '#ff3366';
  const h = +m[1] / 360, s = +m[2] / 100, l = +m[3] / 100;
  const a = s * Math.min(l, 1 - l);
  const f = (n) => {
    const k = (n + h * 12) % 12;
    return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  const hex = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
  return `#${hex(f(0))}${hex(f(8))}${hex(f(4))}`;
}

function _lockIcon(locked) {
  // Lucide lock / lock-open inline SVG (14px).
  if (locked) {
    return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>`;
  }
  return `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/></svg>`;
}

function _eyeIcon(visible) {
  // Lucide eye / eye-off (12px).
  if (visible) {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
  }
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.9 10.9 0 0 1 12 19c-6.5 0-10-7-10-7a17.6 17.6 0 0 1 3.36-4.42"/><path d="M9.9 4.24A11 11 0 0 1 12 4c6.5 0 10 7 10 7a17.6 17.6 0 0 1-3.17 4.18"/><path d="M14.12 14.12A3 3 0 1 1 9.88 9.88"/><line x1="2" y1="2" x2="22" y2="22"/></svg>`;
}

function _mapledIcon() {
  // Lucide image-style icon for "import mapled / image / video".
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
}

function _audioIcon(on) {
  // Lucide volume-2 (on) / volume-x (off).
  if (on) {
    return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`;
  }
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`;
}

function _ungroupIcon() {
  // Lucide users-x style — small "ungroup" hint.
  return `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1.2"/><rect x="14" y="14" width="7" height="7" rx="1.2"/><line x1="10" y1="10" x2="14" y2="14"/></svg>`;
}
