// GET /api/stats   admin: usage aggregates for the dashboard.

import { json } from '../_lib/util.js';

export async function onRequestGet({ env }) {
  // Views per day over the last 30 days.
  const daily = await env.DB.prepare(
    `SELECT substr(ts, 1, 10) AS day, COUNT(*) AS views
       FROM usage_events
      WHERE ts >= datetime('now', '-30 days')
      GROUP BY day
      ORDER BY day ASC`,
  ).all();

  // Views per save (top first).
  const perSave = await env.DB.prepare(
    `SELECT s.slug, s.name, COUNT(u.id) AS views
       FROM saves s
       LEFT JOIN usage_events u ON u.slug = s.slug
      GROUP BY s.slug
      ORDER BY views DESC`,
  ).all();

  const totals = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM saves) AS save_count,
            (SELECT COUNT(*) FROM usage_events) AS total_views`,
  ).first();

  return json({
    daily: daily.results || [],
    perSave: perSave.results || [],
    totals: totals || { save_count: 0, total_views: 0 },
  });
}
