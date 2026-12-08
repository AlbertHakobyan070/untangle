#!/usr/bin/env node
/**
 * The three tools that have to work before any of this runs unattended.
 *
 *   distribute — the working tree is the source and everything else is derived.
 *                Nothing enforced that, and the mirror drifted 13 files out of
 *                30, in both directions.
 *   lint       — render-lego enforces the SHAPE of a map. Nothing scored its
 *                quality, so the map that shipped with no step titles and no
 *                file chips at all was, as far as the pipeline knew, fine.
 *   meter      — §15.2 says price from observed cost. Nothing was measured.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(HERE, '..', 'bin');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-lego-pipeline-'));

let passed = 0;
const failures = [];
function check(name, fn) {
  try { fn(); passed++; }
  catch (error) { failures.push(`${name} - ${error.message}`); }
}
const run = (tool, ...a) => spawnSync(process.execPath, [path.join(BIN, tool), ...a], { encoding: 'utf8' });

// ── a map good enough to pass, and the levers to break it ───────────────────
function goodRun(dir, tweak) {
  fs.mkdirSync(dir, { recursive: true });
  const nodes = [
    { id: 'user', label: 'User', lane: 'actors', kind: 'actor', files: [] },
    { id: 'web', label: 'Web', lane: 'client', kind: 'client', files: ['web/main.ts'] },
    { id: 'api', label: 'API', lane: 'api', kind: 'service', files: ['api/main.py'] },
    { id: 'db', label: 'Store', lane: 'data', kind: 'data', files: ['api/db.py'] },
  ];
  const step = (n, from, to, title) => ({
    n, from, to, title,
    detail: 'Enough words here to count as a real explanation of what passes.',
    kind: 'http', files: ['api/main.py'],
  });
  const arch = {
    schema_version: '1.0', repo: { owner: 'acme', name: 'widget' },
    lanes: ['actors', 'client', 'api', 'data'].map((id) => ({ id, title: id })),
    nodes,
    edges: [{ from: 'user', to: 'web' }, { from: 'web', to: 'api' }, { from: 'api', to: 'db' }],
    flows: [1, 2, 3, 4].map((i) => ({
      id: `flow-${i}`, title: `Flow ${i}`, summary: 'A thing the system does.',
      steps: [step(1, 'user', 'web', 'Ask'), step(2, 'web', 'api', 'Call'), step(3, 'api', 'db', 'Store')],
    })),
    risks: [{ area: 'a', risk: 'r' }, { area: 'b', risk: 'r' }, { area: 'c', risk: 'r' }],
    rejected_alternatives: [{ decision: 'd', why_rejected: 'w' }, { decision: 'e', why_rejected: 'w' }],
    snippets: { 'api/main.py': { lang: 'py', total_lines: 40, blocks: [] } },
    snippets_meta: { files: 1, missing: 0, missing_paths: [] },
  };
  if (tweak) tweak(arch);
  fs.writeFileSync(path.join(dir, 'architecture.json'), JSON.stringify(arch));
  fs.writeFileSync(path.join(dir, 'recon.json'), JSON.stringify({
    repo: { owner: 'acme', name: 'widget' },
    source: { sha: 'a'.repeat(40), cache_hit: true, file_count: 12, path: dir },
    timings: { fetch_seconds: 3.5, graph_seconds: 0.2, total_seconds: 4.1 },
    graph: { nodes: 400, edges: 700 },
    code_files: ['web/main.ts', 'api/main.py', 'api/db.py'],
  }));
  return dir;
}

// ── lint ────────────────────────────────────────────────────────────────────
{
  const ok = goodRun(path.join(tmp, 'good'));
  const r = run('lint-architecture.mjs', path.join(ok, 'architecture.json'), '--json');
  const out = JSON.parse(r.stdout);
  check('a good map passes the gate', () => assert.equal(r.status, 0, r.stderr));
  check('a good map scores well', () => assert.ok(out.score >= 90, `scored ${out.score}`));
  check('nothing is disqualified', () => assert.deepEqual(out.disqualified, []));

  // The exact shape that shipped: schema-clean, quality-empty.
  const bad = goodRun(path.join(tmp, 'untitled'), (a) => {
    for (const f of a.flows) for (const s of f.steps) { delete s.title; delete s.files; }
  });
  const rb = run('lint-architecture.mjs', path.join(bad, 'architecture.json'), '--json');
  const ob = JSON.parse(rb.stdout);
  check('a map with no step titles or files FAILS', () => assert.equal(rb.status, 1));
  check('and is disqualified rather than merely scored down', () => {
    assert.ok(ob.disqualified.includes('steps are titled'), JSON.stringify(ob.disqualified));
    assert.ok(ob.disqualified.includes('steps cite files'), JSON.stringify(ob.disqualified));
  });
  // This is the part that matters: it was scoring 77 and passing.
  check('a zero disqualifies even above the score threshold', () => {
    assert.ok(ob.score >= 60, `expected a deceptively healthy score, got ${ob.score}`);
    assert.equal(ob.pass, false);
  });

  const orphan = goodRun(path.join(tmp, 'orphan'), (a) => {
    a.nodes.push({ id: 'lonely', label: 'Lonely', lane: 'data', kind: 'data', files: [] });
  });
  const ro = JSON.parse(run('lint-architecture.mjs', path.join(orphan, 'architecture.json'), '--json').stdout);
  check('an unconnected component is reported', () => {
    const f = ro.findings.find((x) => x.name === 'no orphan components');
    assert.ok(f.pct < 100, JSON.stringify(f));
  });

  // A flow is drawn as a path and numbered like a journey, but nothing checked
  // that step n resumes where the flow had already reached. Two real maps had
  // flows that were a set of disconnected edges wearing a sequence's numbering,
  // which is what makes the step count look wrong against the picture.
  const jumpy = goodRun(path.join(tmp, 'jumpy'), (a) => {
    // step 2 starts at `db`, which step 1 (user -> web) never touched.
    a.flows[0].steps = [
      { n: 1, from: 'user', to: 'web', kind: 'calls', title: 'Open', detail: 'The user opens the page and it loads.', files: ['web/main.ts'] },
      { n: 2, from: 'db', to: 'api', kind: 'calls', title: 'Jump', detail: 'Starts somewhere the flow has not been yet.', files: ['api/db.py'] },
    ];
  });
  const rj = JSON.parse(run('lint-architecture.mjs', path.join(jumpy, 'architecture.json'), '--json').stdout);
  check('a flow that jumps to an unreached component is reported', () => {
    const f = rj.findings.find((x) => x.name === 'flows are connected');
    assert.ok(f, 'the connectivity check did not run');
    assert.ok(f.pct < 100, JSON.stringify(f));
  });

  // Fan-out is legitimate and must NOT be reported: a step may resume from any
  // component the flow already reached, not only the previous step's endpoint.
  const fanout = goodRun(path.join(tmp, 'fanout'), (a) => {
    a.flows[0].steps = [
      { n: 1, from: 'user', to: 'web', kind: 'calls', title: 'Open', detail: 'The user opens the page and it loads.', files: ['web/main.ts'] },
      { n: 2, from: 'web', to: 'api', kind: 'calls', title: 'Fetch', detail: 'The page asks the API for the record.', files: ['api/main.py'] },
      { n: 3, from: 'web', to: 'db', kind: 'calls', title: 'Also', detail: 'The page also reads the store directly.', files: ['api/db.py'] },
    ];
  });
  const rf = JSON.parse(run('lint-architecture.mjs', path.join(fanout, 'architecture.json'), '--json').stdout);
  check('branching back to an already-reached component is not a break', () => {
    const f = rf.findings.find((x) => x.name === 'flows are connected');
    assert.equal(f.pct, 100, JSON.stringify(f));
  });

  const broken = goodRun(path.join(tmp, 'broken-cite'), (a) => {
    a.snippets_meta.missing_paths = ['api/gone.py'];
  });
  const rc = JSON.parse(run('lint-architecture.mjs', path.join(broken, 'architecture.json'), '--json').stdout);
  check('a citation that did not resolve is reported', () => {
    const f = rc.findings.find((x) => x.name === 'evidence resolves');
    assert.ok(f.pct < 100, JSON.stringify(f));
  });

  // A real file that simply is not source code must NOT read as missing —
  // scoring against code_files flagged package.json and Dockerfile.
  const manifests = goodRun(path.join(tmp, 'manifests'), (a) => {
    a.nodes[2].files = ['api/main.py', 'api/Dockerfile', 'package.json'];
  });
  const rm = JSON.parse(run('lint-architecture.mjs', path.join(manifests, 'architecture.json'), '--json').stdout);
  check('non-source files are not treated as broken citations', () => {
    const f = rm.findings.find((x) => x.name === 'evidence resolves');
    assert.equal(f.pct, 100, JSON.stringify(f));
  });
}

// ── meter ───────────────────────────────────────────────────────────────────
{
  const dir = goodRun(path.join(tmp, 'metered'));
  fs.writeFileSync(path.join(dir, 'architecture.html'), 'x'.repeat(5000));
  const r = run('meter.mjs', dir, '--json');
  const m = JSON.parse(r.stdout);
  check('meter runs', () => assert.equal(r.status, 0, r.stderr));
  check('meter reads the recon timings', () => assert.equal(m.fetch_seconds, 3.5));
  check('meter counts the curated map', () => {
    assert.equal(m.components, 4);
    assert.equal(m.flows, 4);
    assert.equal(m.steps, 12);
  });
  check('meter sizes the artifacts', () => assert.ok(m.artifact_bytes > 5000, String(m.artifact_bytes)));
  // A snippet is an object; String(v) made every run report 0 kB of source.
  check('meter measures embedded source, not "[object Object]"', () => {
    assert.ok(m.snippet_bytes > 20, String(m.snippet_bytes));
    assert.equal(m.snippet_lines, 40);
  });
  check('meter writes meter.json beside the run', () => assert.ok(fs.existsSync(path.join(dir, 'meter.json'))));

  // §15.2: no price may be baked in. Without rates there is no money at all.
  check('no rates means no cost', () => assert.equal(m.cost_usd, null));
  const src = fs.readFileSync(path.join(BIN, 'meter.mjs'), 'utf8');
  check('no rate constant is hardcoded in the tool', () => {
    const body = src.replace(/^[\s\S]*?^import[\s\S]*?$/m, '');
    assert.doesNotMatch(body.replace(/\/\*[\s\S]*?\*\//g, ''), /usd_per_\w+\s*[:=]\s*[\d.]/);
  });

  const rates = path.join(tmp, 'rates.json');
  fs.writeFileSync(rates, JSON.stringify({ usd_per_input_token: 0.000003, usd_per_output_token: 0.000015 }));
  const rp = JSON.parse(run('meter.mjs', dir, '--tokens-in', '1000000', '--tokens-out', '100000', '--rates', rates, '--json').stdout);
  check('rates from a file do price the job', () => {
    assert.equal(rp.cost_usd.model_in, 3);
    assert.equal(rp.cost_usd.model_out, 1.5);
    assert.equal(rp.cost_usd.total, 4.5);
  });
  check('reported tokens are marked as reported, not measured', () =>
    assert.equal(rp.tokens_source, 'reported by caller'));
}

// ── distribute ──────────────────────────────────────────────────────────────
{
  // It reports by default and only writes when told to; a target-only file is
  // the one copy of something and must survive an --apply.
  const target = path.join(tmp, 'dist-target', 'skills', 'gb-run');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'SKILL.md'), 'stale');
  fs.writeFileSync(path.join(target, 'ONLY-HERE.md'), 'the one copy');

  const env = { ...process.env, GB_RUN_PROFILES_DIR: path.join(tmp, 'nope'), GB_RUN_MIRROR_DIR: path.join(tmp, 'nope2') };
  const check1 = spawnSync(process.execPath, [path.join(BIN, 'distribute.mjs')], { encoding: 'utf8', env });
  check('distribute runs without writing by default', () => {
    assert.equal(fs.readFileSync(path.join(target, 'SKILL.md'), 'utf8'), 'stale');
  });
  check('distribute reports a status line per distribution', () =>
    assert.match(check1.stderr, /distribution status/));

  const src = fs.readFileSync(path.join(BIN, 'distribute.mjs'), 'utf8');
  check('only --prune may delete, and it is not the default', () => {
    assert.match(src, /const PRUNE = args\.includes\('--prune'\)/);
    assert.match(src, /if\s*\(PRUNE\)/);
  });
  check('the working tree is the source, never a target', () =>
    assert.doesNotMatch(src, /copyFileSync\([^)]*dist\.dir[^)]*,\s*path\.join\(SRC/));
}

// ── pack-macos ──────────────────────────────────────────────────────────────
{
  // The macOS bundle is derived, not forked, because the last hand-made fork
  // (section 7) went a week and several waves stale with nothing saying so.
  // These assertions are what "derived" has to mean to be worth anything.
  const ROOT = path.resolve(HERE, '..');
  const MACOS = path.join(ROOT, 'macos');
  const read = (rel) => fs.readFileSync(path.join(MACOS, rel), 'utf8');

  const synced = run('pack-macos.mjs', '--check');
  check('the committed macOS bundle is in sync with skills/', () =>
    assert.equal(synced.status, 0, synced.stderr));

  // --check has to compare CONTENT, not just presence. A different engine root
  // produces different prose in every command, so it must read as stale.
  const drifted = run('pack-macos.mjs', '--check', '--engine-root', '/opt/elsewhere');
  check('--check notices a bundle built for a different engine root', () =>
    assert.equal(drifted.status, 1));

  // The whole promise of the bundle: nothing in it names a path that does not
  // exist on a Mac. This is what catches a new A:/ command added to SKILL.md.
  // Both hosts carry the same prose, so both are checked.
  for (const host of ['hermes', 'claude-code']) {
    for (const skill of ['gb-run', 'understand-open-source']) {
      const md = read(`${host}/skills/${skill}/SKILL.md`);
      check(`${host}/${skill} names no Windows engine root`, () =>
        assert.doesNotMatch(md, /A:[\\/]Hermes[\\/]repo-lego/i));
      check(`${host}/${skill} names no vault runs root`, () =>
        assert.doesNotMatch(md, /A:[\\/]untangle-runs/i));
      check(`${host}/${skill} calls the engine at the mac root`, () =>
        assert.match(md, /\$HOME\/repo-lego\/bin\//));
      // The command and the paragraph under it must agree. They did not on the
      // first build: the command became --backend hermes while the text below
      // it still explained the local proxy. That is what the scan is for.
      check(`${host}/${skill} does not describe a proxy it no longer calls`, () =>
        assert.doesNotMatch(md, /freellmapi/i));
    }
  }

  // The two hosts differ ONLY in the frontmatter wrapper. Claude Code skills
  // carry name and description; the Hermes keys address a host that is not
  // there. The bodies must stay byte-identical, or the fork is real again.
  for (const skill of ['gb-run', 'understand-open-source']) {
    const cc = read(`claude-code/skills/${skill}/SKILL.md`);
    const hm = read(`hermes/skills/${skill}/SKILL.md`);
    const front = (md) => md.match(/^---\n([\s\S]*?)\n---\n/)[1];
    const body = (md) => md.slice(md.indexOf('\n---\n', 4) + 5);
    check(`${skill}: Claude Code frontmatter is name and description only`, () => {
      const keys = front(cc).split('\n').filter((l) => /^\S+:/.test(l)).map((l) => l.split(':')[0]);
      assert.deepEqual(keys, ['name', 'description']);
    });
    check(`${skill}: the Hermes frontmatter keeps its host metadata`, () => {
      assert.match(front(hm), /^version:/m);
      assert.match(front(hm), /^metadata:/m);
    });
    check(`${skill}: both hosts carry the same body`, () =>
      assert.equal(body(cc), body(hm)));
  }

  // Every file path the macOS prose names has to exist in the clone. The first
  // build pointed at $HOME/repo-lego/examples/, which is a working-tree
  // directory that distribute did not carry, so a fresh clone did not have it
  // and nothing said so. A rewritten path that resolves to nothing is worse
  // than the Windows path it replaced: it looks right.
  check('every engine path the mac prose names reaches the clone', () => {
    // Existing in the working tree is NOT the test. examples/ exists here and
    // did not ship, which is how the bad path passed review in the first place.
    // Ask distribute what it actually carries.
    const distSrc = fs.readFileSync(path.join(BIN, 'distribute.mjs'), 'utf8');
    const list = (name) => {
      const m = distSrc.match(new RegExp(`const ${name} = (?:new Set\\()?\\[([^\\]]+)\\]`));
      assert.ok(m, `could not read ${name} out of distribute.mjs`);
      return m[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
    };
    const shipped = new Set(list('ENGINE'));
    const skipped = new Set(list('SKIP'));

    const dead = [];
    for (const skill of ['gb-run', 'understand-open-source']) {
      const md = read(`claude-code/skills/${skill}/SKILL.md`);
      for (const m of md.matchAll(/\$HOME\/repo-lego\/([A-Za-z0-9_./-]+)/g)) {
        const rel = m[1];
        // Only real files carry an extension; the rest are directories or
        // placeholders like <OUT_DIR>.
        if (!/\.[a-z]+$/i.test(rel)) continue;
        const segments = rel.split('/');
        if (!fs.existsSync(path.join(ROOT, rel))) dead.push(`${skill}: ${rel} (no such file)`);
        else if (!shipped.has(segments[0])) dead.push(`${skill}: ${rel} (${segments[0]}/ is not distributed)`);
        else if (segments.some((s) => skipped.has(s))) dead.push(`${skill}: ${rel} (skipped by distribute)`);
      }
    }
    assert.deepEqual(dead, [], `paths the macOS bundle names but a clone will not have: ${dead.join(', ')}`);
  });

  // MIGRATION.md is the Mac's entry point and every path in it is one someone
  // will type. A directory called `runs` was silently never committed, because
  // the mirror ignores `Runs/` and git sets core.ignorecase on Windows and on a
  // default macOS volume alike -- so the document shipped pointing at files no
  // clone would contain. Check the paths against what distribute carries AND
  // against git's own ignore rules, which is the part that was missed.
  // MIGRATION.md is a private working note and is absent from public clones.
  if (fs.existsSync(path.join(ROOT, 'MIGRATION.md'))) check('every repo path MIGRATION.md names reaches a clone', () => {
    const md = fs.readFileSync(path.join(ROOT, 'MIGRATION.md'), 'utf8');
    const distSrc = fs.readFileSync(path.join(BIN, 'distribute.mjs'), 'utf8');
    const engine = new Set(distSrc.match(/const ENGINE = \[([\s\S]*?)\]/)[1]
      .split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean));

    // `saas/` is deliberately mirror-only: its source of truth is elsewhere and
    // distribute SKIPs it, so it is resolved against the mirror instead. If the
    // mirror is not present, saas paths are simply not checked rather than
    // reported wrongly.
    const MIRROR = process.env.GB_RUN_MIRROR_DIR || 'A:/hermes-mirror/gb-run';
    const mirrorHere = fs.existsSync(MIRROR);

    const bad = [];
    for (const m of md.matchAll(/~\/repo-lego\/([A-Za-z0-9_./-]+)/g)) {
      const rel = m[1].replace(/[.,)]+$/, '');
      const top = rel.split('/')[0];
      if (top === 'saas') {
        if (mirrorHere && !fs.existsSync(path.join(MIRROR, rel))) bad.push(`${rel} (not in the mirror)`);
        continue;
      }
      if (!engine.has(top)) { bad.push(`${rel} (${top}/ is not distributed)`); continue; }
      if (!fs.existsSync(path.join(ROOT, rel))) bad.push(`${rel} (no such path)`);
    }
    assert.deepEqual(bad, [], `MIGRATION.md names paths a clone will not have: ${bad.join(', ')}`);
  });

  check('no distributed root collides with a mirror ignore rule', () => {
    const distSrc = fs.readFileSync(path.join(BIN, 'distribute.mjs'), 'utf8');
    const roots = distSrc.match(/const ENGINE = \[([\s\S]*?)\]/)[1]
      .split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
    // Case-insensitive on purpose: that is exactly how the collision happened.
    const ignored = ['backups', 'node_modules', 'Runs', 'saas'];
    const clash = roots.filter((r) => ignored.some((i) => i.toLowerCase() === r.toLowerCase()));
    assert.deepEqual(clash, [], `these roots are distributed but gitignored: ${clash.join(', ')}`);
  });

  check('Windows-only files are not packed', () => {
    for (const host of ['hermes', 'claude-code']) for (const gone of [
      'skills/gb-run/references/opensrc-junction.md',
      'skills/gb-run/references/windows-toolchain-quirks.md',
      'skills/understand-open-source/scripts/check-windows-quirks.sh',
      'skills/understand-open-source/scripts/check-deps.sh',
    ]) assert.ok(!fs.existsSync(path.join(MACOS, host, gone)), `${host}/${gone} should not be packed`);
  });
  check('the Mac quirk references survive', () => {
    for (const host of ['hermes', 'claude-code']) for (const kept of [
      'skills/understand-open-source/references/cross-host-quirks.md',
      'skills/understand-open-source/scripts/mac-fetch-and-graph.sh',
    ]) assert.ok(fs.existsSync(path.join(MACOS, host, kept)), `${host}/${kept} should be packed`);
  });
  check('each host ships an installer pointed at its own directory', () => {
    const cc = fs.readFileSync(path.join(MACOS, 'claude-code', 'install.sh'), 'utf8');
    const hm = fs.readFileSync(path.join(MACOS, 'hermes', 'install.sh'), 'utf8');
    assert.match(cc, /\.claude\/skills/);
    assert.doesNotMatch(cc, /hermes/i);
    assert.match(hm, /\.hermes\}?\/profiles|HERMES_HOME/);
  });

  // Prose is forked; the engine is not. A bin/ or templates/ copy here would
  // reintroduce exactly the drift this replaces.
  check('the bundle forks prose only, never the engine', () => {
    assert.ok(!fs.existsSync(path.join(MACOS, 'bin')));
    assert.ok(!fs.existsSync(path.join(MACOS, 'templates')));
  });
  check('the bundle ships an installer per host and one setup guide', () => {
    assert.ok(fs.existsSync(path.join(MACOS, 'claude-code', 'install.sh')));
    assert.ok(fs.existsSync(path.join(MACOS, 'hermes', 'install.sh')));
    assert.ok(fs.existsSync(path.join(MACOS, 'README.md')));
  });

  const packSrc = fs.readFileSync(path.join(BIN, 'pack-macos.mjs'), 'utf8');
  check('a rewrite that stops matching is fatal, not silent', () => {
    assert.match(packSrc, /matched nothing/);
    assert.match(packSrc, /process\.exit\(3\)/);
  });
  check('skills/ is the source and never a target', () =>
    assert.doesNotMatch(packSrc, /writeFileSync\([^)]*['"]skills['"]/));

  // repo-recon's output root: the Windows path is load-bearing and unchanged,
  // macOS gets the convention section 7 already established, and REPO_LEGO_RUNS
  // overrides both. Configuration rather than a deletion of the A: guard.
  const reconSrc = fs.readFileSync(path.join(BIN, 'repo-recon.mjs'), 'utf8');
  check('the runs root is configurable and still defaults to A: on Windows', () => {
    assert.match(reconSrc, /process\.env\.REPO_LEGO_RUNS/);
    assert.match(reconSrc, /win32'\s*\n?\s*\?\s*'A:\/untangle-runs/);
    assert.match(reconSrc, /repo-lego-runs/);
  });
  check('the opensrc cache blocker is still Windows-gated and still exits 4', () => {
    assert.match(reconSrc, /if \(onWindows && !junctioned && !allowC\)/);
    assert.match(reconSrc, /process\.exit\(4\)/);
  });
}

// ── SaaS demo artifact freshness ───────────────────────────────────────────
// The landing page embeds a real rendered map. Its own build only sees the
// vendored JSON and the already-rendered HTML, so it cannot tell when a newer
// engine template has made that HTML stale. Keep the cross-project seam here,
// where both the renderer and the SaaS snapshot are available.
// saas/ is the private hosted-product tree; public clones skip this block.
if (fs.existsSync(path.resolve(HERE, '..', 'saas'))) {
  const root = path.resolve(HERE, '..');
  const saas = path.join(root, 'saas');
  const input = path.join(saas, 'vendor', 'aiq-architecture.json');
  const committed = path.join(saas, 'web', 'artifact', 'example-map.html');
  const rendered = path.join(tmp, 'saas-example-map.html');

  const result = run('render-lego.mjs', input, '-o', rendered);
  check('the vendored SaaS example renders with the current engine', () =>
    assert.equal(result.status, 0, result.stderr));
  check('the SaaS example artifact is current with the renderer', () =>
    assert.equal(fs.readFileSync(committed, 'utf8'), fs.readFileSync(rendered, 'utf8')));

  const landing = spawnSync(process.execPath, ['build.mjs', '--check'], {
    cwd: saas,
    encoding: 'utf8',
  });
  check('the SaaS landing page and generated map are current', () =>
    assert.equal(landing.status, 0, landing.stderr));

  const staleSaas = path.join(tmp, 'stale-saas');
  fs.cpSync(saas, staleSaas, { recursive: true });
  const staleMap = path.join(staleSaas, 'web', 'assets', 'map.svg');
  const staleBytes = '<svg xmlns="http://www.w3.org/2000/svg"></svg>\n';
  fs.writeFileSync(staleMap, staleBytes);
  const staleCheck = spawnSync(process.execPath, ['build.mjs', '--check'], {
    cwd: staleSaas,
    encoding: 'utf8',
  });
  check('build --check rejects a stale generated map', () => {
    assert.notEqual(staleCheck.status, 0);
    assert.match(staleCheck.stderr, /map\.svg is out of date/);
  });
  check('build --check never repairs a stale map', () =>
    assert.equal(fs.readFileSync(staleMap, 'utf8'), staleBytes));

  const standalone = spawnSync(process.execPath, ['build-standalone.mjs', '--check'], {
    cwd: saas,
    encoding: 'utf8',
  });
  check('the standalone SaaS bundle contains the current web artifacts', () =>
    assert.equal(standalone.status, 0, standalone.stderr));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`pipeline tools: ${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log(`  FAIL  ${f}`);
process.exit(failures.length ? 1 : 0);
