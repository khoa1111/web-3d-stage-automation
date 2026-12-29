export function validateMaps(maps, panelIds) {
  const errs = [];
  const e = (code, mapId, panelId) => errs.push({ code, mapId: mapId ?? null, panelId: panelId ?? null });
  const nb = s => typeof s === 'string' && s.trim().length > 0;
  const pi = n => Number.isSafeInteger(n) && n > 0;

  if (!Array.isArray(panelIds) || panelIds.length === 0 || panelIds.some(p => !nb(p))) {
    e('INVALID_PANELS', null, null);
    return errs;
  }

  const known = new Set(panelIds);
  if (known.size !== panelIds.length) {
    e('INVALID_PANELS', null, null);
    return errs;
  }

  if (!Array.isArray(maps) || maps.length === 0) {
    e('EMPTY', null, null);
    return errs;
  }

  const seenMaps = new Set();
  const assigned = new Map();

  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) {
      e('INVALID_MAP', null, null); continue;
    }
    const { id, width, height, regions } = map;
    const vid = nb(id) ? id : null;
    if (!nb(id) || !pi(width) || !pi(height) || !Array.isArray(regions)) {
      e('INVALID_MAP', vid, null); continue;
    }
    if (seenMaps.has(id)) { e('DUPLICATE_MAP', id, null); continue; }
    seenMaps.add(id);

    const rects = [];
    for (const r of regions) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) {
        e('INVALID_RECT', id, null); continue;
      }
      const { panelId: pid, x, y, w, h } = r;
      const vpid = nb(pid) ? pid : null;
      if (
        !nb(pid) ||
        !Number.isSafeInteger(x) || x < 0 ||
        !Number.isSafeInteger(y) || y < 0 ||
        !pi(w) || !pi(h) ||
        x + w > width || y + h > height
      ) {
        e('INVALID_RECT', id, vpid); continue;
      }
      if (!known.has(pid)) { e('UNKNOWN_PANEL', id, pid); continue; }
      if (assigned.has(pid)) { e('DUPLICATE_PANEL', id, pid); continue; }
      assigned.set(pid, id);
      rects.push({ pid, x, y, w, h });
    }

    for (let i = 0; i < rects.length; i++) {
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.x + a.w > b.x && b.x + b.w > a.x && a.y + a.h > b.y && b.y + b.h > a.y) {
          e('OVERLAP', id, b.pid);
        }
      }
    }
  }

  for (const pid of known) {
    if (!assigned.has(pid)) e('UNASSIGNED', null, pid);
  }

  return errs;
}

export function validateAudioMaster(maps, masterId) {
  if (masterId === undefined) return false;
  if (!Array.isArray(maps) || maps.length === 0) return false;
  const nb = s => typeof s === 'string' && s.trim().length > 0;
  const seenIds = new Set();
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return false;
    if (!nb(map.id)) return false;
    if (seenIds.has(map.id)) return false;
    seenIds.add(map.id);
  }
  if (masterId === null) return true;
  if (!nb(masterId)) return false;
  const masterMap = maps.find(m => m.id === masterId);
  if (!masterMap) return false;
  return masterMap.hasAudio === true;
}
