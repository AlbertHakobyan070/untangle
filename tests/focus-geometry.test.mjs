/**
 * The staged-fit probe (HANDOFF section 8.7) and the wire-overlap probe
 * (section 9.1), as a runnable test.
 *
 * Both used to be console pastes. They are here because they each caught a real
 * bug and because the overlap probe in particular is the only thing standing
 * between this layout engine and a silent regression:
 *
 *   - fit:     focusExtent must cover EVERYTHING the stage paints — cards,
 *              parallel bands and wire corridors. Fitting to the card rows
 *              alone is what let a 12-step flow hang 250px below the stage.
 *   - overlap: two wires lying ON each other is the failure people see. The
 *              probe samples the orthogonal skeleton and measures the longest
 *              shared collinear run, which separates a crossing (fine) from an
 *              overlap (not fine).
 *
 * It runs against the shipped example, and against the geometry lifted out of
 * the template — no browser, because focusPlace / focusRoutes / focusExtent are
 * pure geometry by design and are supposed to stay that way. If this file ever
 * needs a DOM, that design has been broken.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildModule, check, eq, report } from './_extract.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const D = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'skills', 'gb-run', 'examples', 'aiq-architecture.json'), 'utf8'));

const FNS = ['R', 'ortho', 'dedupe', 'fitStub', 'sidePoints', 'jointPoint', 'curveArc', 'cubExtremes', 'flexT',
  'cubMin', 'cubMax', 'curveNormals', 'segCross', 'segOverlap', 'routeCost', 'focusRanks',
  'focusPlace', 'focusRoutes', 'focusExtent', 'rankBands', 'applyPerm', 'permOf', 'samePerm',
  'bestWrap', 'focusCompose'];

/** Module-level state the geometry reads. Mutable, so tests can drive it. */
const PRELUDE = `
  var byId = ${JSON.stringify(Object.fromEntries(D.nodes.map(n => [n.id, n])))};
  var focusPortOv = {}, focusCardOv = {}, focusFlexOv = {}, focusPer = null, routing = 'ortho', fdens = 1;
  function FD(){ return FDENS[fdens]; }
  function setState(s){
    focusPortOv = s.ports || {}; focusCardOv = s.cards || {};
    focusFlexOv = s.flex || {};
    routing = s.routing || 'ortho'; fdens = s.fdens == null ? 1 : s.fdens;
  }
`;
const M = buildModule(FNS, {
  vars: ['DIRV', 'STUBMIN', 'FDENS', 'FCW', 'FBANDTOP', 'ASYNC_KINDS',
         'FLEXT', 'FLEXT_MIN', 'FLEXT_MAX'],
  prelude: PRELUDE,
  exports: ['FD', 'setState']
});

/** Card heights are measured in the browser; here they are synthesised. */
function heights(order, h = 62) {
  const H = {};
  order.forEach((id, i) => { H[id] = h + (i % 3) * 14; });   // vary them, like real cards
  return H;
}
function colHeights(cols, H) {
  return cols.map(ids => ids.reduce((a, id) => a + H[id] + M.FD().stack, -M.FD().stack));
}

/** Longest consecutive collinear run shared by any two different routes. */
function worstOverlap(RT) {
  let worst = 0, pair = null;
  const segs = [];
  RT.list.forEach((r, i) => {
    for (let q = 0; q < r.pts.length - 1; q++) segs.push({ i, a: r.pts[q], b: r.pts[q + 1] });
  });
  for (let i = 0; i < segs.length; i++) {
    for (let j = i + 1; j < segs.length; j++) {
      if (segs[i].i === segs[j].i) continue;
      const o = M.segOverlap(segs[i].a, segs[i].b, segs[j].a, segs[j].b);
      if (o > worst) { worst = o; pair = [RT.list[segs[i].i].s.n, RT.list[segs[j].i].s.n]; }
    }
  }
  return { px: worst, pair };
}

const FLOWS = D.flows.filter(f => (f.steps || []).length);
check('the example still has flows to test', FLOWS.length > 0);

for (const routing of ['ortho', 'curve']) {
  for (const fdens of [0, 1, 2]) {
    const dens = ['Compact', 'Cozy', 'Airy'][fdens];
    for (const f of FLOWS) {
      const tag = `${routing}/${dens}/${f.id}`;
      M.setState({ routing, fdens });
      const R = M.focusRanks(f);
      if (!R.order.length) continue;
      const H = heights(R.order);
      const best = M.bestWrap(f, R, colHeights(R.cols, H), H, 1200, 700, { serp: false, align: 'center' });
      const { L, RT, bb } = best;

      // ── fit: the extent must contain every painted thing ──────────────────
      let esc = 0;
      const inside = (x0, y0, x1, y1) => {
        esc = Math.max(esc, bb.x - x0, bb.y - y0, x1 - (bb.x + bb.w), y1 - (bb.y + bb.h));
      };
      R.order.forEach(id => { const b = L.box[id]; inside(b.x, b.y, b.x + b.w, b.y + b.h); });
      M.rankBands(R, L).forEach(g => inside(g.x, g.y, g.x + g.w, g.y + g.h));
      RT.list.forEach(r => r.pts.forEach(p => inside(p.x, p.y, p.x, p.y)));
      check(`fit contains everything ${tag}`, esc <= 0, `escapes by ${esc.toFixed(1)}px`);
      check(`extent is finite ${tag}`, isFinite(bb.w) && isFinite(bb.h) && bb.w > 0 && bb.h > 0,
        JSON.stringify(bb));

      // ── every step the flow declares gets a route ─────────────────────────
      const routable = (f.steps || []).filter(s => L.box[s.from] && L.box[s.to] && s.from !== s.to).length;
      eq(`every routable step is routed ${tag}`, RT.list.length, routable);
      RT.list.forEach(r => {
        check(`path is well formed ${tag} step ${r.s.n}`,
          /^M[-\d.,]+( [LQC][-\d.,]+( [-\d.,]+)*)+$/.test(r.d.replace(/\s+/g, ' ').trim()) || r.d.startsWith('M'),
          r.d.slice(0, 90));
        check(`no NaN in path ${tag} step ${r.s.n}`, !/NaN|Infinity/.test(r.d), r.d.slice(0, 90));
      });

      // ── overlap, on the orthogonal skeleton both render modes share ───────
      if (routing === 'ortho') {
        const w = worstOverlap(RT);
        check(`no collinear overlap >= 10px ${tag}`, w.px < 10,
          `${w.px.toFixed(0)}px shared by steps ${w.pair}`);
      }

      // ── curved mode: exactly ONE cubic per edge (section 11.1) ────────────
      if (routing === 'curve') {
        RT.list.forEach(r => {
          eq(`one cubic per edge ${tag} step ${r.s.n}`, (r.d.match(/C/g) || []).length, 1);
          eq(`no interior nodes ${tag} step ${r.s.n}`, (r.d.match(/[LQ]/g) || []).length, 0);
        });
      }
    }
  }
}

// ── joints: a pinned end goes exactly where it was put ──────────────────────
{
  const f = FLOWS.find(x => x.steps.length >= 3);
  const s0 = f.steps[0];
  for (const [side, t] of [['t', 0.25], ['b', 0.75], ['l', 0.1], ['r', 0.9]]) {
    M.setState({ routing: 'ortho', fdens: 1, ports: { [s0.n]: { from: { side, t } } } });
    const R = M.focusRanks(f);
    const H = heights(R.order);
    const best = M.bestWrap(f, R, colHeights(R.cols, H), H, 1200, 700, { serp: false, align: 'center' });
    const r = best.RT.list.find(x => x.s.n === s0.n);
    const want = M.jointPoint(best.L.box[s0.from], side, t);
    eq(`pinned joint side ${side}`, r.from.side, side);
    check(`pinned joint lands at t=${t} on ${side}`,
      Math.abs(r.from.x - want.x) < 0.01 && Math.abs(r.from.y - want.y) < 0.01,
      `got ${r.from.x.toFixed(1)},${r.from.y.toFixed(1)} want ${want.x.toFixed(1)},${want.y.toFixed(1)}`);
    check(`a pinned end puts the edge on the general router`, r.manual === true);
  }
  // jointPoint must stay clear of the corners whatever t it is given
  const b = { x: 0, y: 0, w: 208, h: 62 };
  for (const side of ['l', 'r', 't', 'b']) {
    for (const t of [-5, 0, 1, 9]) {
      const p = M.jointPoint(b, side, t);
      check(`joint stays on the box ${side} t=${t}`,
        p.x >= b.x - 0.01 && p.x <= b.x + b.w + 0.01 && p.y >= b.y - 0.01 && p.y <= b.y + b.h + 0.01,
        JSON.stringify(p));
    }
  }
}

// ── hand-placed cards move the band and the extent with them ────────────────
{
  const f = FLOWS.find(x => x.steps.length >= 4);
  M.setState({ routing: 'ortho', fdens: 1 });
  const R = M.focusRanks(f);
  const H = heights(R.order);
  const base = M.focusCompose(f, R, colHeights(R.cols, H), H, 1200, 700, { serp: false, align: 'center' }, 2);
  const id = R.order[R.order.length - 1];
  const far = { x: base.L.box[id].x + 900, y: base.L.box[id].y + 400 };
  M.setState({ routing: 'ortho', fdens: 1, cards: { [id]: far } });
  const moved = M.focusCompose(f, R, colHeights(R.cols, H), H, 1200, 700, { serp: false, align: 'center' }, 2);
  eq('a hand-placed card lands where it was put (x)', moved.L.box[id].x, far.x);
  eq('a hand-placed card lands where it was put (y)', moved.L.box[id].y, far.y);
  check('a hand-placed card is flagged', moved.L.box[id].moved === true);
  check('the extent grows to include it',
    moved.bb.x + moved.bb.w >= far.x + M.FCW && moved.bb.y + moved.bb.h >= far.y,
    JSON.stringify(moved.bb));
  check('pinning `per` keeps the wrap width', moved.per === 2, String(moved.per));
}

// ── density actually changes the spacing, monotonically ─────────────────────
{
  const f = FLOWS.find(x => x.steps.length >= 4);
  const widths = [0, 1, 2].map(fdens => {
    M.setState({ routing: 'ortho', fdens });
    const R = M.focusRanks(f);
    const H = heights(R.order);
    return M.focusCompose(f, R, colHeights(R.cols, H), H, 4000, 3000, { serp: false, align: 'center' }, null).bb.w;
  });
  check('Compact < Cozy < Airy', widths[0] < widths[1] && widths[1] < widths[2], widths.join(' < '));
}

// ── applyPerm must never drop or duplicate a component ──────────────────────
{
  const cols = [['a', 'b'], ['c'], ['d', 'e', 'f']];
  eq('a valid permutation is applied', JSON.stringify(M.applyPerm(cols, [['b', 'a'], ['c'], ['f', 'e', 'd']])),
    JSON.stringify([['b', 'a'], ['c'], ['f', 'e', 'd']]));
  eq('a permutation naming an unknown id is refused',
    JSON.stringify(M.applyPerm(cols, [['b', 'z'], ['c'], ['d', 'e', 'f']])), JSON.stringify(cols));
  eq('a permutation of the wrong shape is refused',
    JSON.stringify(M.applyPerm(cols, [['b', 'a']])), JSON.stringify(cols));
  eq('a rank of the wrong length is refused',
    JSON.stringify(M.applyPerm(cols, [['b'], ['c'], ['d', 'e', 'f']])), JSON.stringify(cols));
}

// ── cubic bounds are exact, not a guess ─────────────────────────────────────
{
  const c = M.curveArc(0, 100, 400, 100, 1, -50, 80);
  const ys = [];
  for (let t = 0; t <= 1.0001; t += 0.002) {
    const u = 1 - t, m = c.d.match(/M([-\d.]+),([-\d.]+) C([-\d.]+),([-\d.]+) ([-\d.]+),([-\d.]+) ([-\d.]+),([-\d.]+)/).slice(1).map(Number);
    ys.push(u * u * u * m[1] + 3 * u * u * t * m[3] + 3 * u * t * t * m[5] + t * t * t * m[7]);
  }
  check('cubic y-extent bounds the sampled curve',
    Math.min(...ys) >= c.ext.y0 - 0.01 && Math.max(...ys) <= c.ext.y1 + 0.01,
    `sampled ${Math.min(...ys).toFixed(1)}..${Math.max(...ys).toFixed(1)} vs ext ${c.ext.y0.toFixed(1)}..${c.ext.y1.toFixed(1)}`);
  check('the curve passes through its corridor apex',
    Math.abs(ys[Math.floor(ys.length / 2)] - (-50)) < 1.5, ys[Math.floor(ys.length / 2)].toFixed(2));
}

// ── a stub never doubles back over itself ───────────────────────────────────
// Dragging a joint onto the face pointing AWAY from its target used to stub the
// full 22px the wrong way and then turn straight back through the same point —
// a spike stuck on the card, drawn right over the card it had just left.
{
  // Some reversal is inherent and correct: a joint on the left face whose
  // target is to the right MUST leave leftwards before turning, or it would not
  // read as attached to that face. What must never happen is reversing a leg
  // long enough to be a route in itself — that is the spike. So the measure is
  // the LENGTH of the leg that gets undone, which may not exceed the token stub.
  /**
   * How far the path ever retraces itself: for two opposing legs that is the
   * OVERLAP between them, not the length of either. A 160px run met by an 8px
   * arrival stub retraces 8px, not 160.
   */
  const worstReversal = (pts) => {
    let worst = 0;
    for (let i = 2; i < pts.length; i++) {
      const ax = pts[i - 1].x - pts[i - 2].x, ay = pts[i - 1].y - pts[i - 2].y;
      const bx = pts[i].x - pts[i - 1].x, by = pts[i].y - pts[i - 1].y;
      if (ax * bx < 0 || ay * by < 0)
        worst = Math.max(worst, Math.min(Math.abs(ax) + Math.abs(ay), Math.abs(bx) + Math.abs(by)));
    }
    return worst;
  };
  const retraces = (pts) => worstReversal(pts) > M.STUBMIN + 0.01;
  const SIDES = ['l', 'r', 't', 'b'];
  // Every face pairing, with the far end placed in all eight directions.
  const AT = [[380, 20], [380, 200], [380, 110], [-160, 20], [-160, 200], [-160, 110], [113, -90], [113, 320]];
  let worst = null, n = 0;
  for (const ss of SIDES) for (const ts of SIDES) for (const [tx, ty] of AT) {
    const pts = M.dedupe(M.sidePoints(113, 110, ss, tx, ty, ts, 0, 22));
    n++;
    if (retraces(pts) && !worst) worst = `${ss}->${ts} to ${tx},${ty} undoes ${worstReversal(pts).toFixed(0)}px: ${pts.map((q) => `${q.x},${q.y}`).join(' -> ')}`;
  }
  check(`no face pairing undoes more than the token stub (${n} routes)`, !worst, worst);

  // The reported case, exactly. Before the fix this ran 113,60 -> 113,82 ->
  // 113,20: 22px down, then 62px back up through the same x and over the card.
  const spike = M.dedupe(M.sidePoints(113, 60, 'b', 380, 20, 'l', 0, 22));
  check('the reported bottom-face spike is gone', !retraces(spike),
    spike.map((q) => `${q.x},${q.y}`).join(' -> '));
  check('and it no longer climbs back over its own card',
    !spike.some((q, i) => i && q.x === 113 && q.y < 60),
    spike.map((q) => `${q.x},${q.y}`).join(' -> '));
  eq('a stub with room ahead keeps its full length', M.fitStub(22, M.DIRV.r, 0, 0, 400, 0), 22);
  eq('a stub pointing backwards falls to the floor', M.fitStub(22, M.DIRV.r, 0, 0, -400, 0), M.STUBMIN);
  eq('a stub with little room takes half of it', M.fitStub(22, M.DIRV.r, 0, 0, 20, 0), 10);
  check('a capped stub is never longer than the one it replaces',
    [400, 30, 12, 0, -50].every((d) => M.fitStub(22, M.DIRV.r, 0, 0, d, 0) <= 22));
}

// ── the manual inflection point ──────────────────────────────────────────────
// One stored number moves the bend, and it has to mean the same thing in both
// render modes: the corridor a routed edge runs along, and the apex the cubic
// is solved through. If those ever diverge, Routed and Curved stop agreeing and
// the Routed/Curved toggle becomes a lie.
{
  const f = FLOWS.find((x) => (x.steps || []).filter((s) => s.from !== s.to).length >= 2) || FLOWS[0];
  const layout = (state) => {
    M.setState(state);
    const R = M.focusRanks(f);
    const H = heights(R.order);
    return M.bestWrap(f, R, colHeights(R.cols, H), H, 1200, 700, { serp: false, align: 'center' });
  };

  const base = layout({ routing: 'ortho', fdens: 1 });
  const target = base.RT.list.find((r) => r.flexable);
  check('at least one edge offers an inflection handle', !!target,
    `flexable: ${base.RT.list.map((r) => r.flexable).join(',')}`);

  if (target) {
    const n = target.s.n;
    const HEIGHT = Math.round(target.flexY) + 137;   // somewhere it certainly was not

    // routed: the corridor is the horizontal run, so the path must contain it
    const routed = layout({ routing: 'ortho', fdens: 1, flex: { [n]: { y: HEIGHT } } });
    const moved = routed.RT.list.find((r) => r.s.n === n);
    check('a placed bend moves the routed corridor',
      moved.pts.some((p) => Math.abs(p.y - HEIGHT) < 0.001),
      `corridor ys: ${moved.pts.map((p) => p.y.toFixed(1)).join(',')}`);
    eq('the routed edge still leaves and lands where it did',
      `${moved.pts[0].x.toFixed(1)},${moved.pts[0].y.toFixed(1)}`,
      `${target.pts[0].x.toFixed(1)},${target.pts[0].y.toFixed(1)}`);
    check('and it is marked as flexed so the handle can show it',
      moved.flexed === true, String(moved.flexed));

    // curved: curveArc solves c = (8*apex - sy - ty)/6, so B(0.5).y IS the apex
    const curved = layout({ routing: 'curve', fdens: 1, flex: { [n]: { y: HEIGHT } } });
    const cm = curved.RT.list.find((r) => r.s.n === n);
    const nums = cm.d.match(/-?\d+(\.\d+)?/g).map(Number);
    check('the curved edge is still one cubic', (cm.d.match(/C/g) || []).length === 1, cm.d.slice(0, 80));
    if (nums.length >= 8) {
      const [sx, sy, c1x, c1y, c2x, c2y, tx, ty] = nums;
      const midY = (sy + 3 * c1y + 3 * c2y + ty) / 8;
      check('the curve passes through the placed bend',
        Math.abs(midY - HEIGHT) < 0.5, `B(0.5).y = ${midY.toFixed(2)}, wanted ${HEIGHT}`);
    }

    // the fit must still hold, or a dragged bend can push the plane off stage
    const bb = routed.bb;
    let esc = 0;
    routed.RT.list.forEach((r) => r.pts.forEach((p) => {
      esc = Math.max(esc, bb.x - p.x, bb.y - p.y, p.x - (bb.x + bb.w), p.y - (bb.y + bb.h));
    }));
    check('a placed bend is still inside the measured extent', esc <= 0, `escapes by ${esc.toFixed(1)}px`);

    // ── the along-the-edge axis ───────────────────────────────────────────
    // `t` says how far in from EACH end the edge turns, so both risers mirror
    // about the midpoint and one number covers the whole shape.
    const near = layout({ routing: 'ortho', fdens: 1, flex: { [n]: { y: HEIGHT, t: 0.12 } } });
    const far = layout({ routing: 'ortho', fdens: 1, flex: { [n]: { y: HEIGHT, t: 0.44 } } });
    const nearR = near.RT.list.find((r) => r.s.n === n);
    const farR = far.RT.list.find((r) => r.s.n === n);
    const corridorRun = (r) => {
      const on = r.pts.filter((p) => Math.abs(p.y - HEIGHT) < 0.001);
      return on.length >= 2 ? Math.abs(on[on.length - 1].x - on[0].x) : 0;
    };
    check('a small t gives a long corridor close to the cards',
      corridorRun(nearR) > corridorRun(farR),
      `t=.12 run ${corridorRun(nearR).toFixed(1)} vs t=.44 run ${corridorRun(farR).toFixed(1)}`);
    check('the risers mirror about the midpoint', (() => {
      const on = nearR.pts.filter((p) => Math.abs(p.y - HEIGHT) < 0.001);
      const mid = (nearR.pts[0].x + nearR.pts[nearR.pts.length - 1].x) / 2;
      return Math.abs((mid - on[0].x) - (on[on.length - 1].x - mid)) < 0.01;
    })(), nearR.pts.map((p) => p.x.toFixed(1)).join(','));
    check('t is reported back so the handle can sit on the bend',
      Math.abs(nearR.flexT - 0.12) < 1e-9, String(nearR.flexT));
    check('the handle rides along the edge with t',
      Math.abs(nearR.flexX - (nearR.flexFrom + nearR.flexSpan * 0.12)) < 0.01,
      `${nearR.flexX} vs ${nearR.flexFrom + nearR.flexSpan * 0.12}`);
    check('an out of range t is clamped rather than inverting the edge', (() => {
      const wild = layout({ routing: 'ortho', fdens: 1, flex: { [n]: { y: HEIGHT, t: 9 } } });
      const w = wild.RT.list.find((r) => r.s.n === n);
      return w.flexT <= 0.47 + 1e-9 && w.flexT >= 0.06 - 1e-9;
    })());
    check('a layout saved before this axis existed still routes at the default',
      (() => {
        const old = layout({ routing: 'ortho', fdens: 1, flex: { [n]: { y: HEIGHT } } });
        return Math.abs(old.RT.list.find((r) => r.s.n === n).flexT - M.FLEXT) < 1e-9;
      })());
    // curved takes the same number as its arm, so one gesture drives both modes
    const cNear = layout({ routing: 'curve', fdens: 1, flex: { [n]: { y: HEIGHT, t: 0.12 } } });
    const cFar = layout({ routing: 'curve', fdens: 1, flex: { [n]: { y: HEIGHT, t: 0.44 } } });
    const armOf = (r) => {
      const q = r.d.match(/-?\d+(\.\d+)?/g).map(Number);
      return Math.abs(q[2] - q[0]);           // first control point minus start
    };
    check('a larger t pushes the curve arm further',
      armOf(cFar.RT.list.find((r) => r.s.n === n)) > armOf(cNear.RT.list.find((r) => r.s.n === n)),
      `${armOf(cNear.RT.list.find((r) => r.s.n === n))} -> ${armOf(cFar.RT.list.find((r) => r.s.n === n))}`);
    check('and the curve still passes through the placed height', (() => {
      const q = cFar.RT.list.find((r) => r.s.n === n).d.match(/-?\d+(\.\d+)?/g).map(Number);
      return Math.abs((q[1] + 3 * q[3] + 3 * q[5] + q[7]) / 8 - HEIGHT) < 0.5;
    })());

    // an unrelated edge must not move
    const other = base.RT.list.find((r) => r.s.n !== n);
    if (other) {
      const after = routed.RT.list.find((r) => r.s.n === other.s.n);
      eq('placing one bend does not move another edge', after.d, other.d);
    }
  }

  // a hand-jointed edge has no corridor to move, so it must not offer a handle
  const steps = (f.steps || []).filter((s) => s.from !== s.to);
  if (steps.length) {
    const jn = steps[0].n;
    const jointed = layout({ routing: 'ortho', fdens: 1, ports: { [jn]: { from: { side: 'b', t: 0.5 } } } });
    const jr = jointed.RT.list.find((r) => r.s.n === jn);
    check('a hand-jointed edge offers no inflection handle', jr && jr.flexable === false,
      `manual=${jr && jr.manual} flexable=${jr && jr.flexable}`);
    // and a flex entry on that edge is ignored rather than fighting the joint
    const both = layout({ routing: 'ortho', fdens: 1,
      ports: { [jn]: { from: { side: 'b', t: 0.5 } } }, flex: { [jn]: { y: 9999 } } });
    const br = both.RT.list.find((r) => r.s.n === jn);
    check('a joint outranks a bend on the same edge',
      !br.pts.some((p) => p.y === 9999), br.pts.map((p) => p.y.toFixed(0)).join(','));
    // The route is already safe because the manual branch is evaluated first,
    // so this pins the GUARD rather than the outcome: without it a hand-jointed
    // edge would still report itself as flexed, and the only thing keeping that
    // invisible is that no handle is drawn for it. Branch order is not a
    // contract; the guard is.
    check('and the edge does not claim to be flexed', br.flexed === false, String(br.flexed));
  }
}

process.exit(report('focus geometry') ? 0 : 1);
