const nb = s => typeof s === 'string' && s.trim().length > 0;
const pi = n => Number.isSafeInteger(n) && n > 0;
const ni = n => Number.isSafeInteger(n) && n >= 0;

export function resolveMapRegion(maps, panelId, flipY = false) {
  if (!Array.isArray(maps) || !nb(panelId)) return null;
  let hit = null;
  for (const m of maps) {
    if (!nb(m?.id) || !pi(m?.width) || !pi(m?.height) || !Array.isArray(m?.regions)) return null;
    for (const r of m.regions) {
      if (!nb(r?.panelId) || !ni(r?.x) || !ni(r?.y) || !pi(r?.w) || !pi(r?.h)) return null;
      if (r.x + r.w > m.width || r.y + r.h > m.height) return null;
      if (r.panelId === panelId) {
        if (hit) return null;
        hit = { m, r };
      }
    }
  }
  if (!hit) return null;
  const { m, r } = hit;
  const u = r.x / m.width;
  const du = r.w / m.width;
  const dv = r.h / m.height;
  const v = flipY ? 1 - (r.y + r.h) / m.height : r.y / m.height;
  return { mapId: m.id, u, v, du, dv };
}
