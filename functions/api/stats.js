// GET /api/stats   admin: usage aggregates for the dashboard.

import { json } from '../_lib/util.js';
import { listAllMeta } from '../_lib/meta.js';

export async function handleStats(env) {
  const metas = await listAllMeta(env);

  // Aggregate daily views across all saves (last 30 days).
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 30);
  const cutoffStr = cutoff.toISOString().slice(0, 10);

  const dailyMap = {};       // day -> total views
  const dailyByProject = {}; // day -> { slug -> { name, views } }
  let totalViews = 0;

  const perSave = metas.map(m => {
    const views = m.views || 0;
    totalViews += views;
    for (const [day, count] of Object.entries(m.daily_views || {})) {
      if (day >= cutoffStr) {
        dailyMap[day] = (dailyMap[day] || 0) + count;
        (dailyByProject[day] ||= {})[m.slug] = { name: m.name, views: count };
      }
    }
    return { slug: m.slug, name: m.name, views };
  });
  perSave.sort((a, b) => b.views - a.views);

  // Per-day series with a per-project breakdown so the admin chart can show a
  // tooltip on hover (total for that day + each project's views).
  const daily = Object.entries(dailyMap)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, views]) => ({
      day,
      views,
      projects: Object.entries(dailyByProject[day] || {})
        .map(([slug, v]) => ({ slug, name: v.name, views: v.views }))
        .sort((a, b) => b.views - a.views),
    }));

  return json({
    daily,
    perSave,
    totals: { save_count: metas.length, total_views: totalViews },
  });
}
