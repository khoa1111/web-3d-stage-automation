// Shape-aware LED unwrapping.
//
// Takes a set of LED *modules* positioned in 3D and lays them out in 2D while
// honouring three invariants that must never be broken:
//   1. Every module keeps its original size — no scaling / stretching.
//   2. Modules adjacent in 3D stay touching in 2D, with zero gap.
//   3. Row / column order is preserved.
//
// Supported shapes (auto-detected, with manual override from the UI):
//   * flat      — single plane facing one direction (projection, like before).
//   * curved    — single-axis arc → flat strip (arc length == module size).
//   * cylinder  — closed wrap → unrolled rectangle, seam auto-cut.
//   * dome      — half-sphere → radial fan from the apex.
//   * freeform  — anything else → BFS flood-fill, cutting edges where the
//                 surface folds back on itself (reported to the caller).
//
// This module is intentionally dependency-free (plain [x,y,z] vector math) so
// it can be unit-tested under Node without the Three.js import map.

// ---------- tiny vec3 helpers (arrays [x,y,z]) ----------
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const scaleV = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const len = (a) => Math.hypot(a[0], a[1], a[2]);
const norm = (a) => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };

function median(arr) {
  if (!arr.length) return 0;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// ---------- neighbour graph ----------
// A module is a neighbour of another if their centres are roughly one
// module-step apart (touching). Returns { step, neighbours: id -> [{id,vec,dist}] }.
function buildNeighbours(modules) {
  const ids = modules.map((m) => m.id);
  const pos = new Map(modules.map((m) => [m.id, [m.x, m.y, m.z]]));

  // Estimate the module step as the median nearest-neighbour distance.
  const nearest = [];
  for (let i = 0; i < modules.length; i++) {
    let best = Infinity;
    for (let j = 0; j < modules.length; j++) {
      if (i === j) continue;
      const d = len(sub(pos.get(ids[j]), pos.get(ids[i])));
      if (d < best) best = d;
    }
    if (isFinite(best)) nearest.push(best);
  }
  const step = median(nearest) || 1;
  // Link only face-adjacent (cardinal) neighbours. Diagonal neighbours sit at
  // ~sqrt(2)*step, so staying below that keeps the grid walk unambiguous while
  // still tolerating mild curvature that lengthens a cardinal chord slightly.
  const maxLink = step * 1.35;

  const neighbours = new Map(ids.map((id) => [id, []]));
  for (let i = 0; i < modules.length; i++) {
    for (let j = i + 1; j < modules.length; j++) {
      const vec = sub(pos.get(ids[j]), pos.get(ids[i]));
      const d = len(vec);
      if (d <= maxLink) {
        neighbours.get(ids[i]).push({ id: ids[j], vec, dist: d });
        neighbours.get(ids[j]).push({ id: ids[i], vec: scaleV(vec, -1), dist: d });
      }
    }
  }
  return { step, neighbours, pos };
}

// Best-fit unit normal of a module from its neighbour edges (cross products),
// falling back to a reference normal when it has fewer than two edges.
function moduleNormal(edges, fallback) {
  if (edges.length >= 2) {
    let acc = [0, 0, 0];
    for (let i = 0; i < edges.length; i++) {
      for (let k = i + 1; k < edges.length; k++) {
        const c = cross(edges[i].vec, edges[k].vec);
        if (len(c) > 1e-6) {
          // keep a consistent winding relative to the accumulator
          acc = add(acc, dot(c, acc) < 0 ? scaleV(c, -1) : c);
        }
      }
    }
    if (len(acc) > 1e-6) {
      const n = norm(acc);
      return fallback && dot(n, fallback) < 0 ? scaleV(n, -1) : n;
    }
  }
  return fallback || [0, 0, 1];
}

// ---------- shape detection ----------
function fitPlaneResidual(pts) {
  const n = pts.length;
  const c = scaleV(pts.reduce((a, p) => add(a, p), [0, 0, 0]), 1 / n);
  // covariance
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (const p of pts) {
    const d = sub(p, c);
    xx += d[0] * d[0]; xy += d[0] * d[1]; xz += d[0] * d[2];
    yy += d[1] * d[1]; yz += d[1] * d[2]; zz += d[2] * d[2];
  }
  // smallest-eigenvector normal via power iteration on the inverse is overkill;
  // pick the axis-cross with the least spread using the covariance directly.
  // Use the normal as the direction minimising variance -> approximate by the
  // cross of the two largest spread axes.
  const cov = [[xx, xy, xz], [xy, yy, yz], [xz, yz, zz]];
  const normal = smallestEigenVector(cov);
  let res = 0;
  for (const p of pts) res += Math.abs(dot(sub(p, c), normal)) ** 2;
  return { residual: Math.sqrt(res / n), centroid: c, normal };
}

// Smallest-eigenvector of a symmetric 3x3 via inverse power iteration.
function smallestEigenVector(A) {
  // Shift so we can invert; use a few iterations of (A + eI)^-1.
  const e = 1e-6;
  const M = [
    [A[0][0] + e, A[0][1], A[0][2]],
    [A[1][0], A[1][1] + e, A[1][2]],
    [A[2][0], A[2][1], A[2][2] + e],
  ];
  let v = [1, 1, 1];
  for (let it = 0; it < 50; it++) {
    const w = solve3(M, v);
    if (!w) break;
    v = norm(w);
  }
  return v;
}

function solve3(M, b) {
  // Gaussian elimination with partial pivoting.
  const a = M.map((r, i) => [...r, b[i]]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-12) return null;
    [a[col], a[piv]] = [a[piv], a[col]];
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const f = a[r][col] / a[col][col];
      for (let k = col; k < 4; k++) a[r][k] -= f * a[col][k];
    }
  }
  return [a[0][3] / a[0][0], a[1][3] / a[1][1], a[2][3] / a[2][2]];
}

// Algebraic least-squares sphere fit. Returns { center, radius, residual }.
function fitSphere(pts) {
  const n = pts.length;
  // Solve [2x 2y 2z 1][a b c f]^T = x²+y²+z²
  const ATA = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
  const ATb = [0, 0, 0, 0];
  for (const p of pts) {
    const row = [2 * p[0], 2 * p[1], 2 * p[2], 1];
    const rhs = p[0] * p[0] + p[1] * p[1] + p[2] * p[2];
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) ATA[i][j] += row[i] * row[j];
      ATb[i] += row[i] * rhs;
    }
  }
  const sol = solve4(ATA, ATb);
  if (!sol) return null;
  const [a, b, c, f] = sol;
  const r2 = f + a * a + b * b + c * c;
  if (r2 <= 0) return null;
  const center = [a, b, c], radius = Math.sqrt(r2);
  let res = 0;
  for (const p of pts) res += (len(sub(p, center)) - radius) ** 2;
  return { center, radius, residual: Math.sqrt(res / n) };
}

function solve4(M, b) {
  const a = M.map((r, i) => [...r, b[i]]);
  for (let col = 0; col < 4; col++) {
    let piv = col;
    for (let r = col + 1; r < 4; r++) if (Math.abs(a[r][col]) > Math.abs(a[piv][col])) piv = r;
    if (Math.abs(a[piv][col]) < 1e-12) return null;
    [a[col], a[piv]] = [a[piv], a[col]];
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const f = a[r][col] / a[col][col];
      for (let k = col; k < 5; k++) a[r][k] -= f * a[col][k];
    }
  }
  return [a[0][4] / a[0][0], a[1][4] / a[1][1], a[2][4] / a[2][2], a[3][4] / a[3][3]];
}

// Extent (diagonal of the bounding box) of the centres.
function extent(pts) {
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (const p of pts) for (let i = 0; i < 3; i++) { lo[i] = Math.min(lo[i], p[i]); hi[i] = Math.max(hi[i], p[i]); }
  return len(sub(hi, lo));
}

// Heuristic: do these modules look like a few independent rectangular panels
// (each its own plane / rotation / size), as opposed to a densely-tiled wall of
// uniform modules that happens to curve? Two unit-free signals:
//   * size variance — panels commonly differ a lot in width/height;
//   * normal jumps  — neighbouring panels' face normals point in clearly
//                     different directions (a smooth curve varies gently).
// Requires per-module normals (nx,ny,nz); returns false if they're absent so
// the caller falls back to the topology-based curve/dome logic.
function looksLikePanels(modules) {
  if (modules.length < 2) return false;
  if (modules.some((m) => m.nx == null)) return false;

  // Size coefficient of variation (std / mean of module areas).
  const areas = modules.map((m) => Math.max(1, m.w) * Math.max(1, m.h));
  const meanA = areas.reduce((s, a) => s + a, 0) / areas.length;
  let varA = 0;
  for (const a of areas) varA += (a - meanA) * (a - meanA);
  const cv = meanA > 0 ? Math.sqrt(varA / areas.length) / meanA : 0;
  if (cv > 0.35) return true;

  // Median angle between neighbouring panels' normals.
  const { neighbours } = buildNeighbours(modules);
  const nmap = new Map(modules.map((m) => [m.id, norm([m.nx, m.ny, m.nz])]));
  const angles = [];
  for (const m of modules) {
    for (const e of (neighbours.get(m.id) || [])) {
      if (e.id < m.id) continue; // each pair once
      const d = Math.min(1, Math.max(-1, Math.abs(dot(nmap.get(m.id), nmap.get(e.id)))));
      angles.push(Math.acos(d));
    }
  }
  const medAng = median(angles); // radians
  if (medAng > 0.31) return true; // ~18°

  return false;
}

export function detectShape(modules) {
  if (modules.length < 3) return 'flat';
  const pts = modules.map((m) => [m.x, m.y, m.z]);
  const { step, neighbours } = buildNeighbours(modules);
  const ext = extent(pts) || step;

  // Independent panels: a handful of self-contained rectangular panels, each on
  // its own plane / rotation / size (not a densely-tiled uniform grid). Checked
  // BEFORE flat because such panels often stand in a roughly coplanar row — the
  // flat path would catch them but lay them out with an arbitrary basis, losing
  // uprightness and height offsets. looksLikePanels() returns false for uniform
  // walls (equal normals, equal sizes), so those still take the flat path.
  if (looksLikePanels(modules)) return 'panels';

  // Flat only if the points sit close to a plane AND that planar projection
  // does not overlap any modules. A noticeable arc projects with overlaps, so
  // this naturally rejects gentle-but-real curves that should unroll instead.
  const plane = fitPlaneResidual(pts);
  if (plane.residual < step * 0.25 && !projectionOverlaps(modules)) return 'flat';

  // Surface normals from the neighbour graph. If they are all roughly
  // perpendicular to a single axis, the surface bends about one axis
  // (curved / cylinder). If they spread in all directions, it's a dome
  // (sphere cap) or freeform.
  let ref = null;
  const normals = modules.map((m) => {
    const n = moduleNormal(neighbours.get(m.id), ref);
    if (!ref) ref = n;
    return n;
  });
  const axis = smallestEigenVector(outer(normals));
  const maxAxisDot = Math.max(...normals.map((n) => Math.abs(dot(n, axis))));
  if (maxAxisDot < 0.4) {
    return wrapsAround(modules, axis) ? 'cylinder' : 'curved';
  }

  const sphere = fitSphere(pts);
  if (sphere && sphere.residual < step * 0.3 && sphere.radius < ext * 3) return 'dome';

  return 'freeform';
}

// Does the best-fit-plane projection make any two modules overlap?
function projectionOverlaps(modules) {
  const { placements } = flatProject(modules, 120);
  const list = modules.map((m) => ({ ...placements.get(m.id) }));
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      const ox = Math.min(a.px + a.w / 2, b.px + b.w / 2) - Math.max(a.px - a.w / 2, b.px - b.w / 2);
      const oy = Math.min(a.py + a.h / 2, b.py + b.h / 2) - Math.max(a.py - a.h / 2, b.py - b.h / 2);
      if (ox > a.w * 0.25 && oy > a.h * 0.25) return true;
    }
  }
  return false;
}

// Covariance (outer-product sum) of a set of unit vectors.
function outer(vecs) {
  const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (const v of vecs) for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) m[i][j] += v[i] * v[j];
  return m;
}

// Rough test of whether the modules wrap most of the way around `axis`.
function wrapsAround(modules, axis) {
  const c = scaleV(modules.reduce((a, m) => add(a, [m.x, m.y, m.z]), [0, 0, 0]), 1 / modules.length);
  // Build a basis perpendicular to axis.
  let u = Math.abs(axis[0]) < 0.9 ? cross(axis, [1, 0, 0]) : cross(axis, [0, 1, 0]);
  u = norm(u);
  const w = cross(axis, u);
  const angles = modules.map((m) => {
    const d = sub([m.x, m.y, m.z], c);
    return Math.atan2(dot(d, w), dot(d, u));
  }).sort((a, b) => a - b);
  // Largest angular gap; small gap => wraps around.
  let maxGap = angles[0] + 2 * Math.PI - angles[angles.length - 1];
  for (let i = 1; i < angles.length; i++) maxGap = Math.max(maxGap, angles[i] - angles[i - 1]);
  return maxGap < Math.PI * 0.6;
}

// ---------- BFS grid unwrap (curved / cylinder / freeform / flat fallback) ----------
// Places each module on an integer (col,row) grid by walking the neighbour
// graph and following the surface tangent frame. Edges that would overlap an
// occupied cell (surface folds back) are cut and the unreached modules become
// new islands placed with a small gap. Returns { placements, cuts, islands }.
function bfsGridUnwrap(modules) {
  const { step, neighbours } = buildNeighbours(modules);
  const byId = new Map(modules.map((m) => [m.id, m]));
  const placed = new Map();          // id -> {col,row,island}
  const occupied = new Map();        // island -> Map("col,row" -> id)
  const frames = new Map();          // id -> {u,v,n}
  const cuts = [];
  let island = 0;

  // Seed order: start from an extreme module so islands stay deterministic.
  const order = [...modules].sort((a, b) => (a.x + a.y + a.z) - (b.x + b.y + b.z));

  for (const seed of order) {
    if (placed.has(seed.id)) continue;
    const cells = new Map();
    occupied.set(island, cells);

    // Seed frame from its neighbourhood.
    const seedEdges = neighbours.get(seed.id);
    const n0 = moduleNormal(seedEdges, [0, 0, 1]);
    let u0 = seedEdges.length ? seedEdges[0].vec : [1, 0, 0];
    u0 = norm(sub(u0, scaleV(n0, dot(u0, n0)))); // project into tangent plane
    if (len(u0) < 1e-6) u0 = norm(cross(n0, [1, 0, 0]));
    const v0 = norm(cross(n0, u0));
    frames.set(seed.id, { u: u0, v: v0, n: n0 });
    placed.set(seed.id, { col: 0, row: 0, island });
    cells.set('0,0', seed.id);

    const queue = [seed.id];
    while (queue.length) {
      const pid = queue.shift();
      const p = placed.get(pid);
      const fp = frames.get(pid);
      for (const edge of neighbours.get(pid)) {
        const qid = edge.id;
        // Decide the grid step from the edge in the parent's tangent frame.
        const a = dot(edge.vec, fp.u);
        const b = dot(edge.vec, fp.v);
        let dc = 0, dr = 0;
        if (Math.abs(a) >= Math.abs(b)) dc = a > 0 ? 1 : -1;
        else dr = b > 0 ? 1 : -1;
        const col = p.col + dc, row = p.row + dr;
        const key = `${col},${row}`;

        if (placed.has(qid)) {
          // Already placed — if our edge disagrees with where it sits, it's a fold.
          const q = placed.get(qid);
          if (q.island !== p.island || q.col !== col || q.row !== row) {
            recordCut(cuts, pid, qid);
          }
          continue;
        }
        if (cells.has(key)) {
          // Target cell taken by a different module: surface folds back -> cut.
          recordCut(cuts, pid, qid);
          continue;
        }
        // Place q, transporting the frame across the edge onto q's tangent plane.
        const nq = moduleNormal(neighbours.get(qid), fp.n);
        let uq = sub(fp.u, scaleV(nq, dot(fp.u, nq)));
        if (len(uq) < 1e-6) uq = fp.u;
        uq = norm(uq);
        const vq = norm(cross(nq, uq));
        frames.set(qid, { u: uq, v: vq, n: nq });
        placed.set(qid, { col, row, island });
        cells.set(key, qid);
        queue.push(qid);
      }
    }
    island++;
  }

  // Convert grid coords to 2D pixel top-left positions. Each island is shifted
  // right of the previous one with a small gap so separated groups don't overlap.
  const placements = new Map();
  const ISLAND_GAP = 1; // in module-steps
  let cursorCols = 0;
  for (let isl = 0; isl < island; isl++) {
    let minC = Infinity, minR = Infinity, maxC = -Infinity;
    for (const [id, g] of placed) {
      if (g.island !== isl) continue;
      minC = Math.min(minC, g.col); minR = Math.min(minR, g.row); maxC = Math.max(maxC, g.col);
    }
    for (const [id, g] of placed) {
      if (g.island !== isl) continue;
      const m = byId.get(id);
      placements.set(id, {
        col: g.col - minC + cursorCols,
        row: g.row - minR,
        w: m.w, h: m.h,
      });
    }
    cursorCols += (maxC - minC + 1) + ISLAND_GAP;
  }
  return { placements, cuts, islands: island, step };
}

function recordCut(cuts, a, b) {
  const key = a < b ? `${a}|${b}` : `${b}|${a}`;
  if (!cuts._seen) cuts._seen = new Set();
  if (cuts._seen.has(key)) return;
  cuts._seen.add(key);
  cuts.push([a, b]);
}

// ---------- dome radial unwrap ----------
// Apex (top module) at the origin; each module placed at radius = arc length
// from the apex along the sphere, at its azimuth around the dome axis.
function domeUnwrap(modules, scalePxPerM) {
  const pts = modules.map((m) => [m.x, m.y, m.z]);
  const sphere = fitSphere(pts) || { center: scaleV(pts.reduce((a, p) => add(a, p), [0, 0, 0]), 1 / pts.length), radius: extent(pts) };
  const center = sphere.center, R = sphere.radius || 1;
  // Apex = module furthest from centre along +Y (highest point).
  let apex = modules[0], apexY = -Infinity;
  for (const m of modules) if (m.y > apexY) { apexY = m.y; apex = m; }
  const apexDir = norm(sub([apex.x, apex.y, apex.z], center));
  // Axis through the dome = apex direction.
  let u = Math.abs(apexDir[0]) < 0.9 ? cross(apexDir, [1, 0, 0]) : cross(apexDir, [0, 1, 0]);
  u = norm(u);
  const w = cross(apexDir, u);

  const placements = new Map();
  for (const m of modules) {
    const dir = norm(sub([m.x, m.y, m.z], center));
    const theta = Math.acos(Math.max(-1, Math.min(1, dot(dir, apexDir)))); // polar angle from apex
    const arc = R * theta;                       // arc length from apex (metres)
    const az = Math.atan2(dot(dir, w), dot(dir, u)); // azimuth around the axis
    const radPx = arc * scalePxPerM;
    placements.set(m.id, {
      px: radPx * Math.cos(az),
      py: radPx * Math.sin(az),
      w: m.w, h: m.h,
    });
  }
  return { placements };
}

// ---------- flat projection (preserves real positions, like the old auto-align) ----------
function flatProject(modules, scalePxPerM) {
  // Project centres onto the best-fit plane's two in-plane axes.
  const pts = modules.map((m) => [m.x, m.y, m.z]);
  const { centroid, normal } = fitPlaneResidual(pts);
  let u = Math.abs(normal[0]) < 0.9 ? cross(normal, [1, 0, 0]) : cross(normal, [0, 1, 0]);
  u = norm(u);
  const v = norm(cross(normal, u));
  const placements = new Map();
  for (const m of modules) {
    const d = sub([m.x, m.y, m.z], centroid);
    placements.set(m.id, {
      px: dot(d, u) * scalePxPerM,
      py: -dot(d, v) * scalePxPerM, // canvas Y points down
      w: m.w, h: m.h,
    });
  }
  return { placements };
}

// Independent rectangular panels: project each panel's centre onto a common
// best-fit plane, keeping relative positions, but lay each one out UPRIGHT at
// its true size. The vertical 2D axis is world-up projected into the plane so a
// panel mounted higher in 3D stays higher in 2D.
function planarPanels(modules, scalePxPerM) {
  // Plane normal = average of per-panel normals (robust for sparse panels);
  // fall back to a centroid plane-fit if normals are missing.
  let normal = [0, 0, 0];
  let haveNormals = true;
  for (const m of modules) {
    if (m.nx == null) { haveNormals = false; break; }
    const n = norm([m.nx, m.ny, m.nz]);
    // Align hemispheres before averaging so opposing normals don't cancel.
    if (dot(n, normal) < 0 && len(normal) > 1e-6) normal = add(normal, scaleV(n, -1));
    else normal = add(normal, n);
  }
  const pts = modules.map((m) => [m.x, m.y, m.z]);
  let centroid;
  if (haveNormals && len(normal) > 1e-6) {
    normal = norm(normal);
    centroid = scaleV(pts.reduce((a, p) => add(a, p), [0, 0, 0]), 1 / pts.length);
  } else {
    const fit = fitPlaneResidual(pts);
    normal = fit.normal; centroid = fit.centroid;
  }

  // In-plane basis: vertical axis = world-up projected into the plane.
  const worldUp = [0, 1, 0];
  let v = sub(worldUp, scaleV(normal, dot(worldUp, normal)));
  if (len(v) < 1e-6) v = sub([0, 0, 1], scaleV(normal, dot([0, 0, 1], normal))); // normal ~vertical
  v = norm(v);
  const u = norm(cross(v, normal)); // horizontal axis in plane

  const placements = new Map();
  for (const m of modules) {
    const d = sub([m.x, m.y, m.z], centroid);
    placements.set(m.id, {
      px: dot(d, u) * scalePxPerM,
      py: -dot(d, v) * scalePxPerM, // canvas Y points down
      w: m.w, h: m.h,               // true size, upright (rotation stays 0)
    });
  }
  return { placements };
}

// ---------- public entry ----------
// modules: [{ id, x, y, z (metres, centre), w, h (px module size) }]
// opts: { scale (px per metre), shape ('auto'|'flat'|'curved'|'cylinder'|'dome'|'freeform') }
// Returns { shape, positions: Map id -> {x,y,w,h} (top-left px, origin 0,0), cuts, report }.
export function unwrapModules(modules, opts = {}) {
  const scale = opts.scale || 120;
  let shape = opts.shape && opts.shape !== 'auto' ? opts.shape : detectShape(modules);

  const positions = new Map();
  let cuts = [];

  if (shape === 'dome') {
    const { placements } = domeUnwrap(modules, scale);
    for (const [id, p] of placements) positions.set(id, { x: p.px, y: p.py, w: p.w, h: p.h });
  } else if (shape === 'flat') {
    const { placements } = flatProject(modules, scale);
    for (const [id, p] of placements) positions.set(id, { x: p.px, y: p.py, w: p.w, h: p.h });
  } else if (shape === 'panels') {
    const { placements } = planarPanels(modules, scale);
    for (const [id, p] of placements) positions.set(id, { x: p.px, y: p.py, w: p.w, h: p.h });
  } else {
    // curved / cylinder / freeform -> BFS grid (module-step spacing == arc length).
    const res = bfsGridUnwrap(modules);
    cuts = res.cuts;
    for (const [id, g] of res.placements) {
      positions.set(id, { x: g.col * g.w, y: g.row * g.h, w: g.w, h: g.h });
    }
  }

  // Normalise so the layout starts at (0,0).
  let minX = Infinity, minY = Infinity;
  for (const p of positions.values()) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); }
  if (!isFinite(minX)) { minX = 0; minY = 0; }
  for (const p of positions.values()) { p.x -= minX; p.y -= minY; }

  const report = validate(modules, positions, cuts);
  report.shape = shape;
  return { shape, positions, cuts, report };
}

// ---------- validation ----------
export function validate(modules, positions, cuts) {
  const EPS = 0.5; // px tolerance
  const list = modules.map((m) => ({ id: m.id, w: m.w, h: m.h, ...positions.get(m.id) }));
  const checks = {};
  checks.countOk = positions.size === modules.length;

  // Every module keeps its module size (the placement carries w/h unchanged).
  checks.sizeOk = list.every((p) => p.w != null && p.h != null);

  // No two modules overlap (axis-aligned rectangle overlap test).
  let overlap = false;
  for (let i = 0; i < list.length && !overlap; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i], b = list[j];
      if (a.x == null || b.x == null) continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > EPS && oy > EPS) { overlap = true; break; }
    }
  }
  checks.noOverlap = !overlap;

  return { checks, cuts: cuts.map(([a, b]) => [a, b]), placed: positions.size, total: modules.length };
}
