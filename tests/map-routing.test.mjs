#!/usr/bin/env node
/**
 * Map wires must go around components, not through them.
 *
 * The routers pick a shape from the two boxes alone, which is correct only when
 * the space between them happens to be empty. On the aiq map it usually was
 * not: 81% of Canvas wires and 31% of Lanes wires passed through the body of at
 * least one card, several through four, and Canvas mode was unreadable for it.
 *
 * Two specific holes are pinned here because both looked fixed and were not:
 *
 *   - only vertical detours were generated for two left/right-faced boxes, so
 *     when the corridor between them was full there was no fly-over to find;
 *   - detour lines sat a fixed 14px outside each card, but two cards stacked in
 *     a column leave about 10px between them, so "just below the upper card"
 *     was inside the lower one and every same-column edge escaped sideways
 *     straight through its neighbour.
 */
import { templateSource, buildModule, check, eq, report } from './_extract.mjs';

const FNS = ['R', 'ortho', 'dedupe', 'fitStub', 'sidePoints', 'orthoSides',
  'routeHits', 'routeLen', 'routeScore', 'freeLines', 'escapePoint',
  'avoidCards', 'routeEdge', 'applyMapPerm', 'clonePerm'];

/**
 * A canvas-like layout: three columns of four stacked cards, with the tight
 * vertical gap that broke the fixed-offset detour.
 */
const CARDS = [];
for (let c = 0; c < 3; c++) {
  for (let r = 0; r < 4; r++) {
    CARDS.push({ id: `n${c}${r}`, lane: `l${c}`, x: 40 + c * (208 + 116), y: 60 + r * (70 + 11), w: 208, h: 70 });
  }
}
const PRELUDE = `
  var mode = 'canvas', routing = 'ortho', routeQuick = false;
  var NODES = ${JSON.stringify(CARDS.map((c) => ({ id: c.id, lane: c.lane })))};
  var byId = ${JSON.stringify(Object.fromEntries(CARDS.map((c) => [c.id, { id: c.id, lane: c.lane }])))};
  var laneIdx = ${JSON.stringify(Object.fromEntries([...new Set(CARDS.map((c) => c.lane))].map((l, i) => [l, i])))};
  var pos = ${JSON.stringify(Object.fromEntries(CARDS.map((c) => [c.id, { x: c.x, y: c.y, w: c.w, h: c.h }])))};
  var bounds = {w: 1400, h: 500};
  var LANES = ${JSON.stringify([...new Set(CARDS.map((c) => c.lane))].map((id) => ({ id, title: id })))};
  var mapPerm = null;
  function setMode(m){ mode = m; }
  function setQuick(q){ routeQuick = q; }
  function setPerm(p){ mapPerm = p; }
  function lanesOf(){ return LANES.map(function(l){
    return NODES.filter(function(n){ return n.lane === l.id; }); }); }
`;
const M = buildModule(FNS, {
  vars: ['DIRV', 'STUBMIN', 'BOXCLR', 'GUTTER', 'NW', 'GAP', 'LANE_GAP', 'TOP', 'PAD'],
  prelude: PRELUDE,
  exports: ['setMode', 'setQuick', 'setPerm', 'lanesOf', 'pos', 'NODES', 'LANES'],
  src: templateSource(),
});

/** Sample a path and count the cards it passes through, minus its endpoints. */
function cardsCut(d, fromId, toId) {
  const hit = new Set();
  // Walk the polyline the same way the renderer emits it: M/L/Q with rounded
  // corners. Sampling the straight segments is enough — the corner arcs stay
  // inside the elbow they round.
  const nums = d.match(/-?[\d.]+/g).map(Number);
  const pts = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pts.push({ x: nums[i], y: nums[i + 1] });
  for (let i = 1; i < pts.length; i++) {
    const x0 = Math.min(pts[i - 1].x, pts[i].x), x1 = Math.max(pts[i - 1].x, pts[i].x);
    const y0 = Math.min(pts[i - 1].y, pts[i].y), y1 = Math.max(pts[i - 1].y, pts[i].y);
    for (const c of CARDS) {
      if (c.id === fromId || c.id === toId) continue;
      if (x1 > c.x + 4 && x0 < c.x + c.w - 4 && y1 > c.y + 4 && y0 < c.y + c.h - 4) hit.add(c.id);
    }
  }
  return hit.size;
}

/** Route every ordered pair and report how many wires cut a card. */
function sweep(mode) {
  M.setMode(mode);
  let cut = 0, total = 0, worst = null;
  for (const a of CARDS) {
    for (const b of CARDS) {
      if (a.id === b.id) continue;
      const right = b.x >= a.x;
      const e = {
        from: a.id, to: b.id,
        _ss: right ? 'r' : 'l', _ts: right ? 'l' : 'r',
        _sx: right ? a.x + a.w : a.x, _sy: a.y + a.h / 2,
        _tx: right ? b.x : b.x + b.w, _ty: b.y + b.h / 2,
      };
      const d = M.routeEdge(e, total % 8);
      total++;
      const n = d ? cardsCut(d, a.id, b.id) : 0;
      if (n) { cut++; if (!worst) worst = `${a.id}->${b.id} cuts ${n}: ${d.slice(0, 90)}`; }
    }
  }
  return { cut, total, worst };
}

/** The same sweep with vertical faces, which is the same-column case. */
function sweepVertical() {
  M.setMode('canvas');
  let cut = 0, total = 0, worst = null;
  for (const a of CARDS) {
    for (const b of CARDS) {
      if (a.id === b.id) continue;
      const down = b.y >= a.y;
      const e = {
        from: a.id, to: b.id,
        _ss: down ? 'b' : 't', _ts: down ? 't' : 'b',
        _sx: a.x + a.w / 2, _sy: down ? a.y + a.h : a.y,
        _tx: b.x + b.w / 2, _ty: down ? b.y : b.y + b.h,
      };
      const d = M.routeEdge(e, total % 8);
      total++;
      const n = d ? cardsCut(d, a.id, b.id) : 0;
      if (n) { cut++; if (!worst) worst = `${a.id}->${b.id} cuts ${n}: ${d.slice(0, 90)}`; }
    }
  }
  return { cut, total, worst };
}

for (const mode of ['canvas', 'lanes']) {
  const r = sweep(mode);
  check(`${mode}: no wire cuts a card (${r.total} routes)`, r.cut === 0, r.worst);
}
const v = sweepVertical();
check(`top/bottom faces: no wire cuts a card (${v.total} routes)`, v.cut === 0, v.worst);

// The quick router is what a drag paints; it is allowed to be worse, but it must
// still produce a usable path rather than nothing.
M.setQuick(true);
const quick = sweep('canvas');
check('the drag-time router still returns paths', quick.total > 0);
check('the drag-time router is the cheap one', quick.cut > 0,
  'if the quick path also avoids cards then routeQuick is not being honoured');
M.setQuick(false);

// freeLines must return gap CENTRES, not a fixed offset from each card: the
// stacked-column gap here is 11px, so a 14px offset lands inside the neighbour.
{
  const lines = M.freeLines('y', 130, 200, 40, 248);   // within column 0
  // The direct midpoint is deliberately kept in the running even when it is
  // blocked — routeScore is what rejects it. Every line freeLines DERIVES,
  // though, has to be genuinely clear, or the detour is not a detour.
  const derived = lines.filter((y) => y !== (130 + 200) / 2);
  const inside = derived.filter((y) => CARDS.some((c) => y > c.y + 2 && y < c.y + c.h - 2 && c.x < 248));
  check('every derived line is clear of the cards', inside.length === 0, JSON.stringify(inside));
  const gap = lines.find((y) => y > 130 && y < 141);
  check('the 11px gap between stacked cards yields a line', gap != null, JSON.stringify(lines.slice(0, 8)));
}
{
  const p = M.escapePoint({ x: 144, y: 130 }, M.DIRV.b, M.freeLines('y', 130, 200, 40, 248), 16);
  check('escapePoint turns inside the gap, not inside the next card',
    !CARDS.some((c) => p.y > c.y + 2 && p.y < c.y + c.h - 2 && p.x > c.x && p.x < c.x + c.w),
    JSON.stringify(p));
}

// routeHits is the measure everything else trusts.
eq('a route through open space hits nothing',
  M.routeHits([{ x: 0, y: 20 }, { x: 1400, y: 20 }], {}), 0);
eq('a route straight across the grid hits every column',
  M.routeHits([{ x: 0, y: 95 }, { x: 1400, y: 95 }], {}), 3);
eq('endpoints are excluded from the count',
  M.routeHits([{ x: 0, y: 95 }, { x: 1400, y: 95 }], { n00: 1, n10: 1 }), 1);

// ── a saved Tidy order may never drop or duplicate a component ──────────────
// A map re-generated under the same name keeps the same localStorage key, so a
// saved order can name components that no longer exist. Anything it cannot
// honour exactly must fall back to the automatic order for that lane — silently
// losing a component from the map would be far worse than an untidy one.
{
  const ids = (cols) => cols.map((c) => c.map((n) => n.id));
  const auto = ids(M.lanesOf());

  M.setPerm(null);
  check('no saved order leaves the lanes alone', JSON.stringify(ids(M.applyMapPerm(M.lanesOf()))) === JSON.stringify(auto));

  M.setPerm({ l0: ['n03', 'n02', 'n01', 'n00'], l1: ['n10', 'n11', 'n12', 'n13'], l2: ['n20', 'n21', 'n22', 'n23'] });
  const applied = ids(M.applyMapPerm(M.lanesOf()));
  eq('a valid saved order is honoured', applied[0].join(','), 'n03,n02,n01,n00');
  check('every lane keeps its full membership',
    applied.every((c, i) => c.length === auto[i].length && new Set(c).size === c.length));

  const bad = [
    ['a component that no longer exists', { l0: ['n03', 'n02', 'n01', 'gone'] }],
    ['a duplicate', { l0: ['n00', 'n00', 'n01', 'n02'] }],
    ['a short list', { l0: ['n00', 'n01'] }],
    ['a component from another lane', { l0: ['n00', 'n01', 'n02', 'n10'] }],
  ];
  for (const [what, perm] of bad) {
    M.setPerm(perm);
    const got = ids(M.applyMapPerm(M.lanesOf()));
    check(`${what} falls back to the automatic order`, got[0].join(',') === auto[0].join(','), got[0].join(','));
    check(`${what} still yields every component exactly once`,
      got.flat().length === auto.flat().length && new Set(got.flat()).size === auto.flat().length);
  }
  M.setPerm(null);
}

process.exit(report('map routing') ? 0 : 1);
